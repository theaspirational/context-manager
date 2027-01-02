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

import { AutobiographicalStrategy, ContextManager, KnowledgeStrategy, StoreTopologyError } from '../src/index.js';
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

/** Writes the summaries given on the store's current branch, and a compressed record per L1. */
function writeNodes(store: JsStore, m: readonly string[], nodes: readonly Node[], records = true): void {
  const leaves = (n: Node): number[] => n.of.flatMap((x) => (typeof x === 'number' ? [x] : leaves(nodes.find((y) => y.id === x)!)));
  store.setStateJson(SUMMARIES, nodes.map((n) => ({
    id: n.id, level: n.level, content: `s ${n.id}`, tokens: 50, created: 1, sourceLevel: n.level - 1,
    sourceIds: n.of.map((x) => (typeof x === 'number' ? m[x]! : x)),
    sourceRange: { first: m[Math.min(...leaves(n))]!, last: m[Math.max(...leaves(n))]! },
    ...(n.parent ? { mergedInto: n.parent } : {}),
  } as SummaryEntry)));
  if (records) store.setStateJson(CHUNKS, nodes.filter((n) => n.level === 1).map((n) => (
    { id: `c-${n.id}`, sourceIds: n.of.map((x) => m[x as number]!), compressed: true, summaryId: n.id })));
}

/** A store of `count` messages of about 100 tokens, with writeNodes' summaries and records. Returns the message ids. */
async function seed(path: string, count: number, nodes: readonly Node[], how: { presented?: boolean; records?: boolean; metadata?: (i: number) => Record<string, unknown> | undefined } = {}): Promise<string[]> {
  const strategy = new AutobiographicalStrategy({ ...CONFIG, auditOnly: true });
  const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane: MEMBRANE });
  const m = span(0, count - 1).map((i) => manager.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: `message ${i} ` + 'w '.repeat(200) }], how.metadata?.(i)));
  if (how.presented) manager.presentRows([]);
  manager.close();
  const store = JsStore.open({ path });
  writeNodes(store, m, nodes, how.records);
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

describe('an audit-only manager that switches branches', () => {
  const windows = { headWindowTokens: 0, recentWindowTokens: 1900, targetChunkTokens: 300 };
  const pair = (second: number[], merged: boolean): Node[] => [
    { id: 'L1-a', level: 1, of: span(5, 9), ...(merged ? { parent: 'L2-x' } : {}) },
    { id: 'L1-b', level: 1, of: second, ...(merged ? { parent: 'L2-x' } : {}) },
    ...(merged ? [{ id: 'L2-x', level: 2, of: ['L1-a', 'L1-b'] }] : []),
  ];

  /** The two ways to open one store's `main` audit-only: afresh, or on branch `other` and then switched. */
  async function openBothWays(main: Node[], other: Node[], multiplier?: number) {
    const switchedPath = join(dir, `switched-${copies++}`);
    const m = await seed(switchedPath, 24, main);
    const freshPath = copyOf(switchedPath);
    const store = JsStore.open({ path: switchedPath });
    const mainBranch = store.currentBranch().name;
    store.createBranch('other');
    store.switchBranch('other');
    writeNodes(store, m, other);
    if (multiplier !== undefined) store.setStateJson(`${NS}/autobio:calibration`, { multiplier, pricing: AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH });
    store.close();
    const open = (path: string) => ContextManager.open({ path, namespace: NS, strategy: new AutobiographicalStrategy({ ...CONFIG, ...windows, auditOnly: true }), membrane: MEMBRANE });
    const switched = await open(switchedPath);
    await switched.compile({ maxTokens: 100_000, reserveForResponse: 5 });
    return { fresh: await open(freshPath), switched, toMain: () => switched.switchBranch(mainBranch) };
  }

  const cases: Array<[string, Node[], Node[], number?]> = [
    ['compiles as a fresh open does, not by what the last branch owned', pair(span(10, 14), false), pair(span(15, 19), false)],
    ['finds no hole that the last branch\'s ownership would make', pair(span(15, 19), true), pair(span(10, 14), true)],
    ['finds no hole that the last branch\'s token multiplier would make', pair(span(15, 19), true), [], 1.8],
  ];
  for (const [name, main, other, multiplier] of cases) {
    it(name, async () => {
      const { fresh, switched, toMain } = await openBothWays(main, other, multiplier);
      try {
        await toMain(); // throws under the default 'reject' where the audit names a summary
        if (multiplier !== undefined) {
          const { messageStore } = switched as unknown as { messageStore: { getTokenCalibration(): number } };
          assert.equal(messageStore.getTokenCalibration(), multiplier, 'the audit leaves the multiplier as it found it');
          return;
        }
        // Room for main's own recent window, not for the one the other branch's chunks would give it.
        const budget = { maxTokens: main.length === 2 ? 2400 : 100_000, reserveForResponse: 5 };
        // The content alone: cache markers follow what a manager sent before.
        const sent = async (manager: ContextManager) => (await manager.compile(budget)).messages.map((x) => [x.participant, x.content]);
        assert.deepEqual(await sent(switched), await sent(fresh));
      } finally { fresh.close(); switched.close(); }
    });
  }

  it('finds with KnowledgeStrategy, which places its windows by the chunks it had, the hole a start finds', async () => {
    const config = { ...CONFIG, headWindowTokens: 0, recentWindowTokens: 900, targetChunkTokens: 300, topologyPolicy: 'report' as const };
    const open = async (at: string, auditOnly: boolean) => {
      const strategy = new KnowledgeStrategy({ ...config, auditOnly });
      return { strategy, manager: await ContextManager.open({ path: at, namespace: NS, strategy, membrane: MEMBRANE }) };
    };
    const path = join(dir, 'knowledge');
    await seed(path, 24, HOLED);
    const start = await open(copyOf(path), false);
    const holes = start.strategy.getTopologyViolations().map((v) => `${v.id}: ${v.holes}`);
    start.manager.close();
    assert.deepEqual(holes, ['L2-x: 5'], 'premise: what a start finds');

    const store = JsStore.open({ path });
    const main = store.currentBranch().name;
    store.createBranch('other');
    store.switchBranch('other');
    store.setStateJson(`${NS}/autobio:calibration`, { multiplier: 1.6, pricing: AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH });
    store.close();
    const { strategy, manager } = await open(path, true);
    try {
      await manager.compile({ maxTokens: 100_000, reserveForResponse: 5 });
      await manager.switchBranch(main);
      assert.deepEqual(strategy.getTopologyViolations().map((v) => `${v.id}: ${v.holes}`), holes);
    } finally { manager.close(); }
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

  it('audit-topology reads the recent window and chunk size, and by default finds the hole in a store from before chunk records', async () => {
    const path = join(dir, 'script-settings');
    await seed(path, 24, HOLED);
    assert.equal(script('audit-topology', path, '--recent-window-tokens', '700', '--target-chunk-tokens', '300').status, 2);
    assert.equal(script('audit-topology', path, '--recent-window-tokens', '700', '--target-chunk-tokens', '3000').status, 0);
    assert.equal(script('audit-topology', path, '--recent-window-tokens', '5000', '--target-chunk-tokens', '300').status, 0);

    // As in the issue: no chunk records, and no flags.
    const legacy = join(dir, 'script-legacy');
    await seed(legacy, 400, HOLED, { records: false });
    assert.equal((await startRefuses(legacy, {})).length, 1, 'premise: a start refuses it');
    const audit = script('audit-topology', legacy);
    assert.equal(audit.status, 2, audit.stderr);
    assert.match(audit.stdout, /\n {2}L2 L2-x: 10 leaves .*, 5 hole\(s\)/);
  });

  // The metadata agent-framework's resident view hides a message by, for an agent named `agent`.
  const STAMPS: Array<Record<string, unknown>> = [
    { tuneOut: { epochId: 'e1' } },
    { suppressed: { rule: 'quiet' } },
    { contextInjection: { agent: 'other', namespace: 'n', contentHash: 'h', part: 0, parts: 1 }, kind: 'context-injection', system: true },
    { kind: 'reasoning-loss', system: true },
  ];
  const hiddenHole = (i: number) => (i >= 10 && i <= 14 ? STAMPS[i % STAMPS.length] : undefined);

  it('audit-topology passes a healthy store whose agent hides messages, and says how many it left out', async () => {
    const path = join(dir, 'hidden');
    await seed(path, 60, HOLED, { metadata: hiddenHole });
    const start = await ContextManager.open({
      path: copyOf(path), namespace: NS, membrane: MEMBRANE, viewFilter: (m) => !hiddenHole(Number(/message (\d+)/.exec((m.content[0] as { text: string }).text)![1])),
      strategy: new AutobiographicalStrategy({ ...CONFIG, recentWindowTokens: 0, targetChunkTokens: 1000 }),
    });
    start.close(); // premise: a start through such a view opens it
    const text = script('audit-topology', path, ...windows);
    assert.equal(text.status, 0, text.stdout + text.stderr);
    assert.match(text.stdout, /60 messages, .* 0 topology violation\(s\), compression debt healthy/);
    assert.match(text.stdout, /left out 5 message\(s\) no chunk owns whose metadata says agent-framework hides them from this agent\. Not checked: /);
    const json = JSON.parse(script('audit-topology', path, ...windows, '--json').stdout) as { hiddenMessages: number };
    assert.equal(json.hiddenMessages, 5);

    // An L1 with no text, which the load drops, owns nothing.
    const store = JsStore.open({ path });
    const summaries = store.getStateJson(SUMMARIES) as SummaryEntry[];
    const listed = store.getStateJson('messages') as Array<{ id: string }>;
    store.setStateJson(SUMMARIES, [...summaries, { ...summaries[0]!, id: 'L1-empty', content: '', mergedInto: undefined, sourceIds: listed.slice(10, 15).map((m) => m.id) }]);
    store.close();
    assert.equal(script('audit-topology', path, ...windows).status, 0);
  });

  it('audit-topology fails a damaged store that also has hidden messages, and names only the damage', async () => {
    const path = join(dir, 'hidden-damaged');
    // Beside the hidden 10–14: 30–34 are plain messages no record owns, inside L2-y; L1-f stands inside L1-e.
    const m = await seed(path, 80, [
      ...HOLED,
      { id: 'L1-c', level: 1, of: span(25, 29), parent: 'L2-y' },
      { id: 'L1-d', level: 1, of: span(35, 39), parent: 'L2-y' },
      { id: 'L2-y', level: 2, of: ['L1-c', 'L1-d'] },
      { id: 'L1-e', level: 1, of: [...span(45, 47), ...span(50, 52)] },
      { id: 'L1-f', level: 1, of: span(48, 49) },
    ], { metadata: hiddenHole });
    const audit = script('audit-topology', path, ...windows, '--json');
    assert.equal(audit.status, 2, audit.stderr);
    const { violations } = JSON.parse(audit.stdout) as { violations: Array<{ id: string; holeSample: string[] }> };
    assert.deepEqual(violations.map((v) => [v.id, v.holeSample]), [
      ['L2-y', m.slice(30, 35)],
      ['L1-e', m.slice(48, 50)],
    ]);
  });

  it('audit-topology counts marked messages a chunk owns, and the unowned ones agent-framework shows', async () => {
    // A waiting chunk owns 10–14: the repair's plan, a drain and any open with no viewFilter count them.
    const path = join(dir, 'hidden-owned');
    const m = await seed(path, 60, HOLED, { metadata: hiddenHole });
    const store = JsStore.open({ path });
    store.appendToStateJson(CHUNKS, { id: 'c-waiting', sourceIds: m.slice(10, 15), compressed: false });
    store.close();
    assert.equal((await startRefuses(path, {})).length, 1, 'premise: a start with no viewFilter refuses it');
    const owned = script('audit-topology', path, ...windows);
    assert.equal(owned.status, 2, owned.stderr);
    assert.match(owned.stdout, /\n {2}L2 L2-x: .*5 hole\(s\)/);
    assert.doesNotMatch(owned.stdout, /left out/);
    assert.match(script('repair-topology', path, ...windows).stdout, /1 crossed\n {2}crossed L2 L2-x: .*5 hole\(s\)/, 'the plan agrees');

    // An L1 with no chunk record (a store from before records) owns what it covers too.
    const legacy = join(dir, 'hidden-owned-l1');
    await seed(legacy, 60, [...HOLED, { id: 'L1-c', level: 1, of: span(10, 14) }], { metadata: hiddenHole, records: false });
    assert.equal(script('audit-topology', legacy, ...windows).status, 2);

    // This agent's own injection, and a mark that isn't whole.
    const shown = join(dir, 'hidden-shown');
    await seed(shown, 60, HOLED, { metadata: (i) => (i === 10 ? { contextInjection: { ...STAMPS[2]!.contextInjection as object, agent: 'agent' } } : i === 11 ? { contextInjection: { agent: 'other' } } : undefined) });
    const audit = JSON.parse(script('audit-topology', shown, ...windows, '--json').stdout) as { hiddenMessages: number; violations: Array<{ holes: number }> };
    assert.deepEqual([audit.hiddenMessages, audit.violations.map((v) => v.holes)], [0, [5]]);
  });

  it('repair-topology verifies a repaired store whose agent hides messages', async () => {
    const path = join(dir, 'hidden-repair');
    // L1-e is crossed, and the repair splits it; the hidden 10–14 stand inside L2-x.
    await seed(path, 60, [...HOLED,
      { id: 'L1-e', level: 1, of: [...span(25, 29), ...span(32, 33)] },
      { id: 'L1-f', level: 1, of: span(30, 31) },
    ], { metadata: hiddenHole });
    const applied = script('repair-topology', path, '--apply', ...windows);
    assert.match(applied.stdout, /split L1 L1-e: keep 5/, 'premise: there was something to repair');
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stderr, /VERIFIED: .*\n {2}The check left out 5 message\(s\) no chunk owns .* Not checked: whether an open that sees them /);
    assert.equal(script('audit-topology', path, ...windows).status, 0);
  });

  for (const presented of [false, true]) {
    it(`repair-topology fails its check where the messages it released leave a summary with a hole, and says how to go on (${presented ? 'rows presented' : 'none presented'})`, async () => {
      const path = join(dir, `repair-${presented}`);
      const settings = { recentWindowTokens: 0, targetChunkTokens: 1000 };
      // L1-a is crossed: the repair keeps 5–9 and releases 15–17, which stand inside L2-x.
      await seed(path, 60, [
        { id: 'L1-a', level: 1, of: [...span(5, 9), ...span(15, 17)], parent: 'L2-x' },
        { id: 'L1-b', level: 1, of: span(10, 14), parent: 'L2-x' },
        { id: 'L1-c', level: 1, of: span(18, 22), parent: 'L2-x' },
        { id: 'L2-x', level: 2, of: ['L1-a', 'L1-b', 'L1-c'] },
      ], { presented });
      const inHead = script('repair-topology', copyOf(path), '--apply', ...windows, '--head-window-tokens', '2500');
      assert.equal(inHead.status, 0, inHead.stderr);
      assert.match(inHead.stderr, /VERIFIED/);

      const applied = script('repair-topology', path, '--apply', ...windows);
      assert.match(applied.stdout, /split L1 L1-a: keep 5, release /, 'premise: the repair released messages');
      assert.equal(applied.status, 2, applied.stderr);
      assert.match(applied.stderr, /VERIFICATION FAILED: store topology rejected: .*L2 L2-x /);
      assert.doesNotMatch(applied.stderr, /VERIFIED/);
      assert.match(applied.stderr, /Keep the resident stopped, and run no drain yet: its start, or a drain, would refuse the store or, once a host presents rows, drop the summaries named here/);
      const kept = (at: string): string[] => { const store = JsStore.open({ path: at }); try { return (store.getStateJson(SUMMARIES) as SummaryEntry[]).map((s) => s.id); } finally { store.close(); } };
      const started = copyOf(path);
      const start = ContextManager.open({ path: started, namespace: NS, strategy: new AutobiographicalStrategy({ ...CONFIG, ...settings }), membrane: MEMBRANE });
      if (presented) {
        (await start).close();
        assert.ok(!kept(started).includes('L2-x'), 'a start drops the summary');
      } else await assert.rejects(start, StoreTopologyError);

      const again = script('repair-topology', path, '--apply', ...windows);
      assert.equal(again.status, 0);
      assert.match(again.stderr, /nothing to do\n.*messages no chunk owns yet aren't checked here; audit-topology checks them/);

      // The way on that the script's header gives: a report open records the messages, and the repair then sees them.
      const recording = await ContextManager.open({ path, namespace: NS, strategy: new AutobiographicalStrategy({ ...CONFIG, ...settings, topologyPolicy: 'report' }), membrane: MEMBRANE });
      recording.close();
      const repaired = script('repair-topology', path, '--apply', ...windows);
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.match(repaired.stderr, /VERIFIED/);
      assert.deepEqual(await startRefuses(path, settings), [], 'a start opens the store');
      assert.ok(kept(path).includes('L2-x'), 'and the summary is kept');
    });
  }
});
