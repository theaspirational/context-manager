// On a forest with gap-bearing summaries or protected holes, a label whose
// cache prefix is intact buffers its emissions. The label's key holds what the
// buffer can still change, not the whole buffer (#131).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { PickerInputs } from '../../src/adaptive/picker.js';
import { CanonicalSummaryForest } from '../../src/adaptive/kv-unified.js';
import { ParetoKvUnifiedPolicySolver, type ParetoSolveOptions } from '../../src/adaptive/kv-unified-pareto.js';
import { PendingReceipt } from '../../src/adaptive/kv-unified-pending.js';
import { ExactKvUnifiedPolicySolver } from '../../src/adaptive/kv-unified-policy.js';
import { SummaryTree } from '../../src/adaptive/summary-tree.js';
import { renderLayout } from '../../src/adaptive/render-offsets.js';
import { MockChronicle } from './harness.js';

const ENGINES: ReadonlyArray<[string, Partial<ParetoSolveOptions>]> = [
  ['subtree', { engine: 'subtree' }], ['packed', { engine: 'dag' }], ['objects', { storage: 'objects' }],
];
const FOREST_OPTIONS = { preserveGapBearingSummaries: true };

const inputsOf = (chronicle: MockChronicle, extra: Partial<PickerInputs> = {}): PickerInputs => ({
  chunks: chronicle.chunks, summaries: chronicle.summaries, recallPairTokens: chronicle.recallPairTokens,
  headTokens: 0, tailTokens: 0, headChunkIds: new Set(), tailChunkIds: new Set(), ...extra,
});

/** The receipt and presentation left by showing `frontier`, with a marker at each of `at(units)`. */
function shown(inputs: PickerInputs, forest: CanonicalSummaryForest, frontier: ReadonlyMap<string, number>, at: (units: number) => number[]) {
  const layout = renderLayout(inputs, new SummaryTree(inputs), frontier);
  const leaves = new Map(inputs.chunks.map((chunk) => {
    const level = frontier.get(chunk.id) ?? 0;
    const id = forest.leaf(chunk.id)!.summaryIds.find((sid) => forest.summary(sid)!.level === level);
    return [chunk.id, { level, repHash: level === 0 ? `raw:${chunk.id}` : `summary:${id}`, lastChangedSeq: 1 }];
  }));
  const markers = at(layout.units.length).map((unitIndex) => ({ unitIndex, offset: layout.units[unitIndex]?.offset ?? layout.totalTokens }));
  return { layout, leaves, cache: { immutablePrefixHash: 'p', layout, markers }, currentImmutablePrefixHash: 'p' };
}

/** `pairs` L2s, each over an L1 in the first half of the store and one in the
 * second, so what an L2's far half shows waits for every near half after it.
 * `wide` adds an L1 over the first and the last chunk under its own L2, the
 * last chunk capped at L1: that L1 can be shown at either end of the store. */
function farHalves(pairs: number, pinned: boolean, wide: boolean) {
  const chronicle = new MockChronicle({ recallPairTokens: 30 });
  const id = (half: string, i: number, k: number) => `${half}${i}-${k}`;
  if (wide) chronicle.addChunk({ id: 'first', rawTokens: 70 });
  for (const half of ['near', 'far']) for (let i = 0; i < pairs; i++) for (let k = 0; k < 2; k++) {
    chronicle.addChunk({ id: id(half, i, k), rawTokens: 60 + (i * 37 + k * 13 + (half === 'far' ? 7 : 0)) % 50,
      pinned: pinned && half === 'far' && k === 1 && i % 2 === 0 });
  }
  for (let i = 0; i < pairs; i++) {
    const [near, far] = ['near', 'far'].map((half) => chronicle.produceL1([id(half, i, 0), id(half, i, 1)]));
    chronicle.produceUpper(2, [near.id, far.id]);
  }
  if (wide) {
    chronicle.addChunk({ id: 'last', rawTokens: 70 });
    chronicle.chunks[chronicle.chunks.length - 1].pinMaxLevel = 1;
    chronicle.produceUpper(2, [chronicle.produceL1(['first', 'last']).id]);
  }
  const inputs = inputsOf(chronicle);
  const forest = new CanonicalSummaryForest(inputs, FOREST_OPTIONS);
  const accepted = new Map(inputs.chunks.map((chunk) => [chunk.id, chunk.pinned ? 0 : 1]));
  const { layout, leaves, ...receipt } = shown(inputs, forest, accepted, (n) => [n >> 2, n >> 1, (3 * n) >> 2, n]);
  const options: ParetoSolveOptions = {
    ...receipt, maxTokens: layout.totalTokens + 300, presentation: { currentSeq: 3, leaves },
    tokenBucketSize: 200, continuityBucketSize: 200, fidelityBucketSize: 200,
    policy: { continuityLambda: 100, cacheLambda: 100, continuityScale: 1000, cacheScale: 1000 },
  };
  return { inputs, forest, options };
}

test('labels that will price the cache alike merge, whatever they buffer', () => {
  for (const [pinned, wide] of [[false, false], [true, false], [false, true], [true, true]]) {
    const { inputs, forest, options } = farHalves(24, pinned, wide);
    assert.ok(forest.gapBearingSummaryIds.length >= 24);
    assert.equal(forest.hasInternalProtectedHoles(), pinned || wide);
    const scores = ENGINES.map(([name, engine]) => {
      // Keyed on the whole buffer, a state holds 16,789 labels without the pins and over 100,000 with them.
      const result = new ParetoKvUnifiedPolicySolver(inputs, forest).solve({ ...options, ...engine, labelCeiling: 3_000 });
      assert.ok(result.feasible, name);
      return result.selected.score;
    });
    assert.ok(scores.every((score) => score === scores[0]), `the engines agree: ${scores}`);
  }
});

function generator(seed: number) {
  let state = Math.imul(seed + 1, 0x9e3779b1);
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (n: number) => Math.floor(random() * n);
  return { random, int, pick: <T>(from: readonly T[]) => from[int(from.length)] };
}

/** A small store whose L1s own scattered leaves, merged up to L4, under random
 * pins, level pins, level caps and locks, with a receipt shown under those
 * constraints or under earlier ones. */
function randomStore(seed: number) {
  const { random, int, pick } = generator(seed);
  const chronicle = new MockChronicle({ recallPairTokens: 30 });
  const n = 5 + int(7);
  // Layouts of one size compete without a grid, so most stores have coarse sizes.
  const even = random() < 0.7;
  for (let i = 0; i < n; i++) chronicle.addChunk({ id: `c${i}`, rawTokens: even ? 50 * (1 + int(2)) : 10 + int(150) });
  for (const chunk of chronicle.chunks) chunk.salience = even ? pick([0.5, 1]) : random();
  const groups: string[][] = Array.from({ length: 2 + int(4) }, () => []);
  for (const { id } of chronicle.chunks) if (random() < 0.95) pick(groups).push(id);
  let sources = groups.filter((group) => group.length > 0).map((group) => chronicle.produceL1(group));
  for (let level = 2; level <= 4 && sources.length > 1; level++) {
    const next = [];
    for (let i = 0; i < sources.length;) {
      const taken = sources.slice(i, i += 1 + int(3));
      if (random() < 0.9) next.push(chronicle.produceUpper(level, taken.map((summary) => summary.id)));
    }
    sources = next;
  }
  for (const [id] of chronicle.recallPairTokens) chronicle.recallPairTokens.set(id, even ? 50 : 5 + int(60));
  const tail = random() < 0.3 ? chronicle.chunks.slice(n - 1 - int(3)) : [];
  const constrained = (): PickerInputs => {
    const share = pick([0, 0.2, 0.4, 0.7]);
    const chunks = chronicle.chunks.map((chunk) => {
      if (random() >= share) return { ...chunk };
      return { ...chunk, ...pick([{ pinned: true }, { pinLevel: 1 + int(2) }, { pinMaxLevel: 1 }, { pinMaxLevel: 1 }, { lockedByAgent: true, currentResolution: int(3) }]) };
    });
    return inputsOf(chronicle, { chunks, headTokens: 7, tailTokens: tail.reduce((sum, chunk) => sum + chunk.rawTokens, 0),
      tailChunkIds: new Set(tail.map((chunk) => chunk.id)) });
  };
  const inputs = constrained();
  const before = random() < 0.5 ? inputs : constrained();
  const forest = new CanonicalSummaryForest(inputs, FOREST_OPTIONS), earlier = new CanonicalSummaryForest(before, FOREST_OPTIONS);
  const floor = forest.minimumTokens();
  if (!floor.feasible || !earlier.minimumTokens().feasible) return null;
  if (forest.gapBearingSummaryIds.length === 0 && !forest.hasInternalProtectedHoles()) return null;
  const density = pick([0.15, 0.4, 1]);
  const { leaves, layout: _layout, ...receipt } = shown(before, earlier, pick(earlier.enumerateExactCuts().candidates).frontier,
    (units) => Array.from({ length: units }, (_, i) => i + 1).filter(() => random() < density));
  const options: ParetoSolveOptions = {
    ...receipt, maxTokens: floor.floorTokens + int(pick([60, 400, 2000])), adoptEpsilon: 0,
    ...(random() < 0.5 ? { presentation: { currentSeq: 5, leaves: new Map([...leaves].filter(() => random() < 0.8)) } } : {}),
    policy: { continuityLambda: pick([0, 100, 500]), cacheLambda: pick([100, 500]), continuityScale: 100, cacheScale: 100 },
  };
  return { inputs, forest, options };
}

// Rarer stores: a key without the kept emissions loses a cut of the first, and
// a summary taken to be shown at its first leaf even over holes one of the second.
const SEEDS = [788, 3378];

test('without a grid, no cut of the exhaustive search is lost to a merge', () => {
  let stores = 0;
  for (const seed of [...Array(400).keys(), ...SEEDS]) {
    const store = randomStore(seed);
    if (!store) continue;
    const { inputs, forest, options } = store;
    const oracle = new ExactKvUnifiedPolicySolver(inputs, forest).solve(options);
    if (!oracle.feasible) continue;
    stores++;
    for (const [name, engine] of ENGINES) {
      const result = new ParetoKvUnifiedPolicySolver(inputs, forest).solve({ ...options, ...engine });
      assert.ok(result.feasible, `${name}, seed ${seed}`);
      const e = 1e-6;
      assert.ok(Math.abs(result.selected.score - oracle.selected.score) < e, `${name}, seed ${seed}: the winner's score`);
      // Tokens are kept apart without a grid, so each cut has a kept one of
      // its size that is no worse in every term, the exact cache cost included.
      const lost: unknown[] = oracle.candidates.filter((cut) => !result.candidates.some((kept) =>
        Math.abs(kept.renderedTokens - cut.renderedTokens) < e && kept.fidelityLoss <= cut.fidelityLoss + e &&
        kept.continuityLoss <= cut.continuityLoss + e && kept.cacheChurn <= cut.cacheChurn + e));
      assert.equal(lost.length, 0, `${name}, seed ${seed}: cuts lost`);
    }
  }
  assert.ok(stores > 200, `${stores} stores compared`);
});

test('a buffered emission is kept only while it can still change which marker is reached', () => {
  // X owns c0 and c3 under P, Y owns c1 and c2. Capped at L1, c3 is a hole of
  // P, and X can then be shown over it alone: at c3, after c1 and c2.
  const receiptOver = (capped: boolean) => {
    const chronicle = new MockChronicle();
    for (let i = 0; i < 6; i++) chronicle.addChunk({ id: `c${i}`, rawTokens: 10 });
    const x = chronicle.produceL1(['c0', 'c3']), y = chronicle.produceL1(['c1', 'c2']);
    chronicle.produceUpper(2, [x.id]);
    if (capped) chronicle.chunks[3].pinMaxLevel = 1;
    const inputs = inputsOf(chronicle);
    const units = [{ kind: 'recall', key: x.id }, { kind: 'recall', key: y.id }, { kind: 'raw', key: 'c4' },
      { kind: 'raw', key: 'c5' }, { kind: 'raw', key: 'gone' }, { kind: 'tail', key: 'tail' }];
    const receipt = new PendingReceipt(units, new Map([1, 3, 4, 6].map((unit) => [unit, unit * 10])),
      new CanonicalSummaryForest(inputs, FOREST_OPTIONS), inputs);
    const raw = (i: number) => ({ kind: 'raw' as const, key: `c${i}`, tokens: 10, sequence: i });
    const after = (at: number[], matched = 0) => {
      const { limit, emissions } = at.reduce((window, i) => receipt.admit(window, raw(i), matched), receipt.start);
      return { limit, kept: emissions.map((emission) => emission.key) };
    };
    return { receipt, after };
  };
  const free = receiptOver(false), capped = receiptOver(true);
  assert.equal(free.receipt.start.limit, 4, 'no cut shows the unit past the fourth, so the last marker is out of reach');
  assert.deepEqual(free.after([4, 5]), { limit: 4, kept: ['c4', 'c5'] }, 'units of the receipt are kept');
  assert.deepEqual(free.after([4, 1]), { limit: 1, kept: [] }, 'c1 takes the place of Y: only the marker after X is in reach, and X comes first');
  assert.deepEqual(free.after([3]), { limit: 1, kept: [] }, 'the marker is at or below the break, not the nearest one');
  assert.deepEqual(capped.after([4, 1]), { limit: 1, kept: ['c1'] }, 'X may come after c1, so c1 still decides');
  assert.deepEqual(capped.after([2, 1]), { limit: 1, kept: ['c1'] }, 'and c2 can end the prefix only where c1 has');
  assert.deepEqual(capped.after([4, 2], 1), { limit: 1, kept: [] }, 'X is matched: nothing below the limit is left to come');
  assert.equal(free.receipt.passed(0, 1), true, 'X is shown at c0 or not at all');
  assert.equal(capped.receipt.passed(0, 1), false, 'X may still be shown at c3');
  assert.equal(capped.receipt.passed(0, 4), true);
});
