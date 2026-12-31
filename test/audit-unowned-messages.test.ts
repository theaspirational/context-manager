/**
 * The topology audit of an audit-only open, over messages no chunk record
 * owns: it finds the holes a start under the same settings finds, and writes
 * and queues nothing for them (issue #385).
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';

import { AutobiographicalStrategy, ContextManager, StoreTopologyError } from '../src/index.js';
import type { AutobiographicalConfig, SummaryEntry } from '../src/types/strategy.js';

const NS = 'agents/agent';
const SUMMARIES = `${NS}/autobio:summaries`;
const CHUNKS = `${NS}/autobio:chunks`;
const MEMBRANE = { complete: async () => { throw new Error('no model call here'); } } as never;
const CONFIG = { adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false };
const dir = mkdtempSync(join(tmpdir(), 'audit-unowned-'));
after(() => rmSync(dir, { recursive: true, force: true }));

interface Node { id: string; level: number; of: Array<number | string>; parent?: string }
const span = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A store of `count` messages of about 100 tokens, the summaries given, and a compressed record per L1. Returns the message ids. */
async function seed(path: string, count: number, nodes: readonly Node[]): Promise<string[]> {
  const strategy = new AutobiographicalStrategy({ ...CONFIG, auditOnly: true });
  const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane: MEMBRANE });
  const m = span(0, count - 1).map((i) => manager.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: `message ${i} ` + 'w '.repeat(200) }]));
  manager.close();
  const store = JsStore.open({ path });
  const leaves = (n: Node): number[] => n.of.flatMap((x) => (typeof x === 'number' ? [x] : leaves(nodes.find((y) => y.id === x)!)));
  store.setStateJson(SUMMARIES, nodes.map((n) => ({
    id: n.id, level: n.level, content: `s ${n.id}`, tokens: 50, created: 1, sourceLevel: n.level - 1,
    sourceIds: n.of.map((x) => (typeof x === 'number' ? m[x]! : x)),
    sourceRange: { first: m[Math.min(...leaves(n))]!, last: m[Math.max(...leaves(n))]! },
    ...(n.parent ? { mergedInto: n.parent } : {}),
  } as SummaryEntry)));
  store.setStateJson(CHUNKS, nodes.filter((n) => n.level === 1).map((n) => (
    { id: `c-${n.id}`, sourceIds: n.of.map((x) => m[x as number]!), compressed: true, summaryId: n.id })));
  store.close();
  return m;
}

/** Messages 10–14 stand inside L2-x, and no record or summary owns them. */
const HOLED: Node[] = [
  { id: 'L1-a', level: 1, of: span(5, 9), parent: 'L2-x' },
  { id: 'L1-b', level: 1, of: span(15, 19), parent: 'L2-x' },
  { id: 'L2-x', level: 2, of: ['L1-a', 'L1-b'] },
];

let copies = 0;
const copyOf = (path: string): string => { const to = join(dir, `copy-${copies++}`); cpSync(path, to, { recursive: true }); return to; };
const recordsIn = (path: string): Array<{ sourceIds: string[] }> => {
  const store = JsStore.open({ path });
  try { return store.getStateJson(CHUNKS) as Array<{ sourceIds: string[] }>; } finally { store.close(); }
};

/** What a start of a copy refuses, by summary id; none when it opens. */
async function startRefuses(path: string, config: Partial<AutobiographicalConfig>): Promise<string[]> {
  try {
    const manager = await ContextManager.open({ path: copyOf(path), namespace: NS, strategy: new AutobiographicalStrategy({ ...CONFIG, ...config }), membrane: MEMBRANE });
    manager.close();
    return [];
  } catch (error) {
    assert.ok(error instanceof StoreTopologyError, String(error));
    return error.violations.map((v) => `${v.id}: ${v.holeSample.join(',')}`);
  }
}

async function auditNames(path: string, config: Partial<AutobiographicalConfig>): Promise<string[]> {
  const strategy = new AutobiographicalStrategy({ ...CONFIG, ...config, auditOnly: true, topologyPolicy: 'report' });
  const manager = await ContextManager.open({ path: copyOf(path), namespace: NS, strategy, membrane: MEMBRANE });
  try { return strategy.getTopologyViolations().map((v) => `${v.id}: ${v.holeSample.join(',')}`); } finally { manager.close(); }
}

describe('an audit-only open of a store whose summary spans messages no record owns', () => {
  const windows = { headWindowTokens: 0, recentWindowTokens: 0, targetChunkTokens: 1000 };

  it('names the hole a start refuses the store for, and writes and queues nothing for it', async () => {
    const path = join(dir, 'holed');
    const m = await seed(path, 60, HOLED);
    assert.deepEqual(await startRefuses(path, windows), [`L2-x: ${m.slice(10, 15).join(',')}`], 'premise: a start refuses it');

    const before = recordsIn(path);
    const strategy = new AutobiographicalStrategy({ ...CONFIG, ...windows, auditOnly: true, topologyPolicy: 'report' });
    const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane: MEMBRANE });
    try {
      const [violation, ...rest] = strategy.getTopologyViolations();
      assert.deepEqual(rest, []);
      assert.equal(violation?.id, 'L2-x');
      assert.deepEqual(violation.holeSample, m.slice(10, 15));
      assert.deepEqual(violation.holeOwners, []);
      const lane = strategy as unknown as { chunks: unknown[]; compressionQueue: unknown[]; mergeQueue: unknown[] };
      assert.equal(lane.chunks.length, 2, 'only the recorded chunks');
      assert.deepEqual(lane.compressionQueue, []);
      assert.deepEqual(lane.mergeQueue, []);
      assert.equal(strategy.getCompressionDebt().pendingChunks, 0);
    } finally { manager.close(); }
    assert.deepEqual(recordsIn(path), before, 'no chunk record is written');
  });

  it('names what a start under the same windows and chunk size names, and nothing more', async () => {
    const path = join(dir, 'windows');
    const m = await seed(path, 24, HOLED);
    const hole = [`L2-x: ${m.slice(10, 15).join(',')}`];
    const cases: Array<[string, Partial<AutobiographicalConfig>, string[]]> = [
      ['the chunker reaches the hole', windows, hole],
      ['the head window holds it', { ...windows, headWindowTokens: 1700 }, []],
      ['the recent window holds it', { ...windows, recentWindowTokens: 5000 }, []],
      // The recent window holds every unowned message after the hole, so the hole is the last run cut: it closes on size alone.
      ['the last run is smaller than a chunk', { ...windows, recentWindowTokens: 700, targetChunkTokens: 3000 }, []],
      ['the last run fills a chunk with four of the five', { ...windows, recentWindowTokens: 700, targetChunkTokens: 300 }, [`L2-x: ${m.slice(10, 14).join(',')}`]],
    ];
    for (const [name, config, expected] of cases) {
      assert.deepEqual(await startRefuses(path, config), expected, `premise, ${name}: what a start refuses`);
      assert.deepEqual(await auditNames(path, config), expected, name);
    }
  });
});

describe('the topology scripts on messages no record owns', () => {
  const script = (name: string, path: string, ...flags: string[]) =>
    spawnSync(process.execPath, [join(process.cwd(), `dist/scripts/${name}.js`), path, '--namespace', NS, ...flags], { encoding: 'utf8' });
  const windows = ['--recent-window-tokens', '0', '--target-chunk-tokens=1000'];

  it('audit-topology fails on the hole, and reads the chunking settings it is given', async () => {
    const path = join(dir, 'script');
    await seed(path, 60, HOLED);
    const holed = script('audit-topology', path, ...windows);
    assert.equal(holed.status, 2, holed.stderr);
    assert.match(holed.stdout, /, 2 chunks \(2 linked to an L1\), 1 topology violation\(s\)/);
    assert.match(holed.stdout, /headWindowTokens 0, recentWindowTokens 0, targetChunkTokens 1000 /);
    assert.match(holed.stdout, /\n {2}L2 L2-x: 10 leaves .*, 5 hole\(s\)/);

    const inHead = script('audit-topology', path, ...windows, '--head-window-tokens', '1700', '--json');
    assert.equal(inHead.status, 0, inHead.stderr);
    const out = JSON.parse(inHead.stdout) as { chunking: unknown; violations: unknown[] };
    assert.deepEqual(out.chunking, { headWindowTokens: 1700, recentWindowTokens: 0, targetChunkTokens: 1000 });
    assert.deepEqual(out.violations, []);

    const bad = script('audit-topology', path, '--head-window-tokens', 'big');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--head-window-tokens must be a whole number, got big/);
  });

  it('repair-topology fails its check where the messages it released leave a summary with a hole', async () => {
    const path = join(dir, 'repair');
    // L1-a is crossed: the repair keeps 5–9 and releases 15–17, which stand inside L2-x.
    await seed(path, 60, [
      { id: 'L1-a', level: 1, of: [...span(5, 9), ...span(15, 17)], parent: 'L2-x' },
      { id: 'L1-b', level: 1, of: span(10, 14), parent: 'L2-x' },
      { id: 'L1-c', level: 1, of: span(18, 22), parent: 'L2-x' },
      { id: 'L2-x', level: 2, of: ['L1-a', 'L1-b', 'L1-c'] },
    ]);
    const inHead = script('repair-topology', copyOf(path), '--apply', ...windows, '--head-window-tokens', '2500');
    assert.equal(inHead.status, 0, inHead.stderr);
    assert.match(inHead.stderr, /VERIFIED/);

    const applied = script('repair-topology', path, '--apply', ...windows);
    assert.match(applied.stdout, /split L1 L1-a: keep 5, release /, 'premise: the repair released messages');
    assert.equal((await startRefuses(path, { recentWindowTokens: 0, targetChunkTokens: 1000 })).length, 1, 'premise: a start refuses what it wrote');
    assert.equal(applied.status, 2, applied.stderr);
    assert.match(applied.stderr, /VERIFICATION FAILED: store topology rejected: .*L2 L2-x /);
    assert.doesNotMatch(applied.stderr, /VERIFIED/);

    // What the failure tells the operator to do: a refused start records the messages, and the repair then sees them.
    assert.match(applied.stderr, /Start the resident once .* then run this repair again/);
    await assert.rejects(ContextManager.open({ path, namespace: NS, strategy: new AutobiographicalStrategy({ ...CONFIG, recentWindowTokens: 0, targetChunkTokens: 1000 }), membrane: MEMBRANE }), StoreTopologyError);
    const again = script('repair-topology', path, '--apply', ...windows);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stderr, /VERIFIED/);
    assert.deepEqual(await startRefuses(path, { recentWindowTokens: 0, targetChunkTokens: 1000 }), [], 'and a start opens the store');
  });
});
