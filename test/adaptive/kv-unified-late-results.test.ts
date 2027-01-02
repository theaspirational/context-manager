/**
 * A cut that folds or unfolds a message with a late tool result changes the
 * request at the result's call, under unchanged unit keys, so no marker past
 * the call is served (#295). The reference names those messages
 * (`lateResults`), and every engine prices them by the cut it is scoring: a
 * cut that leaves the message as the reference has it keeps its credit.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ParetoKvUnifiedPolicySolver } from '../../src/adaptive/kv-unified-pareto.js';
import { ExactKvUnifiedPolicySolver, type AcceptedPresentationReference, type LateResult, type ProviderCacheReference } from '../../src/adaptive/kv-unified-policy.js';
import type { KvUnifiedReuse } from '../../src/adaptive/kv-unified-reuse.js';
import { CanonicalSummaryForest } from '../../src/adaptive/kv-unified.js';
import type { PickerInputs } from '../../src/adaptive/picker.js';
import { renderLayout, type RenderLayout } from '../../src/adaptive/render-offsets.js';
import { SummaryTree } from '../../src/adaptive/summary-tree.js';
import { evaluateCacheHit } from '../../src/adaptive/kv-cache-sim.js';
import { MockChronicle, seededPolicyFixture } from './harness.js';

const ungridded = { tokenBucketSize: 0, continuityBucketSize: 0, fidelityBucketSize: 0, adoptEpsilon: 0, currentImmutablePrefixHash: 'same' };
const offsets = (layout: RenderLayout) => layout.units.map((_, i) => ({ unitIndex: i + 1, offset: layout.units[i + 1]?.offset ?? layout.totalTokens }));

/** A seeded forest with every unit of the receipt marked, and one or two of
 *  its messages holding a late result. */
function mixed(seed: number) {
  const { inputs, forest, options, prior, random } = seededPolicyFixture(seed);
  const { layout } = options.cache;
  const lateResults = new Map<string, LateResult>();
  for (let n = 1 + Math.floor(random() * 2); n > 0; n--) {
    const { id } = inputs.chunks[1 + Math.floor(random() * (inputs.chunks.length - 1))]!;
    const summary = forest.leaf(id)!.summaryIds.find((sid) => forest.summary(sid)!.level === prior.frontier.get(id));
    const at = layout.units.findIndex((unit) => unit.key === (summary ?? id));
    lateResults.set(id, { raw: summary === undefined, servedUnits: Math.floor(random() * (at + 1)) });
  }
  const cache: ProviderCacheReference = { ...options.cache, markers: offsets(layout), lateResults };
  return { inputs, forest, options: { ...options, ...ungridded, cache } };
}

/** Messages that all cost the same, in pairs each with a summary, two pairs
 *  under one of the next level, every message raw in the receipt. Cuts that
 *  fold as many pairs cost the same tokens, so they compete all the way
 *  through an engine, and one that moves a late result must not stand in for
 *  one that reaches the same marker without moving it. */
function even(seed: number) {
  const { random } = seededPolicyFixture(seed);
  const chronicle = new MockChronicle({ recallPairTokens: 30 });
  const ids = Array.from({ length: 10 }, (_, i) => `c${i}`);
  for (const id of ids) chronicle.addChunk({ id, rawTokens: 60 });
  const l1s = [0, 2, 4, 6, 8].map((i) => chronicle.produceL1(ids.slice(i, i + 2)));
  chronicle.produceUpper(2, [l1s[2]!.id, l1s[3]!.id]);
  for (const chunk of chronicle.chunks) chunk.salience = 0.2 + 0.8 * random();
  const inputs: PickerInputs = { chunks: chronicle.chunks, summaries: chronicle.summaries, recallPairTokens: chronicle.recallPairTokens,
    headTokens: 0, tailTokens: 0, headChunkIds: new Set(), tailChunkIds: new Set() };
  const forest = new CanonicalSummaryForest(inputs, { preserveGapBearingSummaries: true });
  const layout = renderLayout(inputs, new SummaryTree(inputs), new Map());
  const marked = [1 + Math.floor(random() * 3), 5, 10];
  const lateResults = new Map<string, LateResult>();
  for (const at of [3 + Math.floor(random() * 7), 3 + Math.floor(random() * 7)]) {
    lateResults.set(ids[at]!, { raw: true, servedUnits: random() < 0.7 ? 0 : marked[0]! });
  }
  const cache: ProviderCacheReference = { immutablePrefixHash: 'same', layout, lateResults,
    markers: offsets(layout).filter((marker) => marked.includes(marker.unitIndex)) };
  return { inputs, forest, options: { ...ungridded, cache, presentation: undefined as AcceptedPresentationReference | undefined,
    maxTokens: 600 - 90 * (1 + Math.floor(random() * 3)), policy: { cacheLambda: 200, cacheScale: 100 } } };
}
const fixture = (seed: number) => (seed % 2 ? mixed(seed) : even(seed));

const ENGINES = {
  leaf: { engine: 'leaf' }, objects: { storage: 'objects' }, packed: { engine: 'dag' }, subtree: { engine: 'subtree' },
} as const;

test('every engine selects a cut that scores as the best of an exhaustive search, and prices it by the markers it leaves served', () => {
  let changed = 0, kept = 0, decided = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const { inputs, forest, options } = fixture(seed);
    const oracle = new ExactKvUnifiedPolicySolver(inputs, forest).solve(options);
    assert.ok(oracle.feasible);
    for (const candidate of oracle.candidates) {
      const raw = (id: string) => candidate.layout.units.some((unit) => unit.kind === 'raw' && unit.key === id);
      const served = Math.min(...[...options.cache.lateResults!].map(([id, late]) => (raw(id) === late.raw ? Infinity : late.servedUnits)));
      const plain = evaluateCacheHit(options.cache.layout, options.cache.markers, candidate.layout).cachedTokens;
      const hit = evaluateCacheHit(options.cache.layout, options.cache.markers.filter((m) => m.unitIndex <= served), candidate.layout);
      if (hit.cachedTokens < plain) changed++;
      else if (served === Infinity && plain > 0) kept++;
      const extension = candidate.layout.units.reduce((sum, unit) => {
        const ids = unit.kind === 'raw' ? [unit.key] : unit.kind === 'recall' ? forest.summary(unit.key)!.leafIds : [];
        return ids.length > 0 && options.presentation && ids.every((id) => !options.presentation!.leaves.has(id)) ? sum + unit.tokens : sum;
      }, 0);
      assert.ok(Math.abs(candidate.cacheChurn - Math.max(0, hit.recomputedTokens - extension) * 1.15) < 1e-6, `seed ${seed}: churn`);
    }
    const { lateResults: _, ...unaware } = options.cache;
    const before = new ExactKvUnifiedPolicySolver(inputs, forest).solve({ ...options, cache: unaware });
    assert.ok(before.feasible);
    if (JSON.stringify([...before.selected.frontier].sort()) !== JSON.stringify([...oracle.selected.frontier].sort())) decided++;
    for (const [name, engine] of Object.entries(ENGINES)) for (const terminalEvaluation of ['full', 'selective'] as const) {
      const solved = new ParetoKvUnifiedPolicySolver(inputs, forest).solve({ ...options, ...engine, terminalEvaluation, reuse: {} });
      assert.ok(solved.feasible);
      assert.ok(Math.abs(solved.selected.score - oracle.selected.score) < 1e-6, `seed ${seed}, ${name}, ${terminalEvaluation}: ${solved.selected.score} against ${oracle.selected.score}`);
      assert.ok(Math.abs(solved.selected.cacheChurn - oracle.selected.cacheChurn) < 1e-6, `seed ${seed}, ${name}, ${terminalEvaluation}: churn`);
    }
  }
  assert.ok(changed > 100 && kept > 100, `premise: cuts that lose markers (${changed}) and cuts that keep them (${kept})`);
  assert.ok(decided > 5, `premise: seeds where the late results change the selected cut (${decided})`);
});

test('a subtree solve reuses no set solved under other late results', () => {
  let differs = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const { inputs, forest, options } = fixture(seed);
    const { lateResults: _, ...unaware } = options.cache;
    const reuse: KvUnifiedReuse = {};
    const solve = (cache: ProviderCacheReference, held: KvUnifiedReuse) => {
      const solved = new ParetoKvUnifiedPolicySolver(inputs, forest).solve({ ...options, cache, engine: 'subtree', reuse: held });
      assert.ok(solved.feasible);
      return solved.selected;
    };
    const first = solve(unaware, reuse);
    const warm = solve(options.cache, reuse);
    const cold = solve(options.cache, {});
    if (first.score !== cold.score) differs++;
    assert.equal(warm.score, cold.score, `seed ${seed}`);
    assert.deepEqual(warm.frontier, cold.frontier, `seed ${seed}`);
  }
  assert.ok(differs > 10, 'premise: the late results change what a solve selects');
});
