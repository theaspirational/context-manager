/**
 * audit-topology, and repair-topology's check after --apply, on messages no
 * chunk record owns: they find what the agent's next start would (issue
 * #385), and keep main's answer on what the stored records and L1s own.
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

/** A store of `count` messages of about 100 tokens, with the summaries given and a compressed record per L1. Returns the message ids. */
async function seed(path: string, count: number, nodes: readonly Node[], how: { presented?: boolean; records?: boolean; metadata?: (i: number) => Record<string, unknown> | undefined } = {}): Promise<string[]> {
  const strategy = new AutobiographicalStrategy({ ...CONFIG, auditOnly: true });
  const manager = await ContextManager.open({ path, namespace: NS, strategy, membrane: MEMBRANE });
  const m = span(0, count - 1).map((i) => manager.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: `message ${i} ` + 'w '.repeat(200) }], how.metadata?.(i)));
  if (how.presented) manager.presentRows([]);
  manager.close();
  const leaves = (n: Node): number[] => n.of.flatMap((x) => (typeof x === 'number' ? [x] : leaves(nodes.find((y) => y.id === x)!)));
  const store = JsStore.open({ path });
  store.setStateJson(SUMMARIES, nodes.map((n) => ({
    id: n.id, level: n.level, content: `s ${n.id}`, tokens: 50, created: 1, sourceLevel: n.level - 1,
    sourceIds: n.of.map((x) => (typeof x === 'number' ? m[x]! : x)),
    sourceRange: { first: m[Math.min(...leaves(n))]!, last: m[Math.max(...leaves(n))]! },
    ...(n.parent ? { mergedInto: n.parent } : {}),
  } as SummaryEntry)));
  if (how.records !== false) store.setStateJson(CHUNKS, nodes.filter((n) => n.level === 1).map((n) => (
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
const stateIn = <T>(path: string, id: string): T[] => {
  const store = JsStore.open({ path });
  try { return store.getStateJson(id) as T[]; } finally { store.close(); }
};
const append = (path: string, id: string, item: unknown): void => {
  const store = JsStore.open({ path });
  store.appendToStateJson(id, item);
  store.close();
};

// The metadata agent-framework's resident view hides a message by, for an agent named `agent`.
const STAMPS: Array<Record<string, unknown>> = [
  { tuneOut: { epochId: 'e1' } },
  { suppressed: { rule: 'quiet' } },
  { contextInjection: { agent: 'other', namespace: 'n', contentHash: 'h', part: 0, parts: 1 }, kind: 'context-injection', system: true },
  { kind: 'reasoning-loss', system: true },
];
const hide = (from: number, to: number) => (i: number) => (i >= from && i <= to ? STAMPS[i % STAMPS.length] : undefined);
const inHole = hide(10, 14);

/** What a start of a copy refuses, by summary id and hole; none when it opens. `hidden` is what the agent's viewFilter leaves out, by position. */
async function startRefuses(path: string, config: Partial<AutobiographicalConfig>, hidden: (i: number) => unknown = () => undefined): Promise<string[]> {
  try {
    const manager = await ContextManager.open({
      path: copyOf(path), namespace: NS, strategy: new AutobiographicalStrategy({ ...CONFIG, ...config }), membrane: MEMBRANE,
      viewFilter: (m) => !hidden(Number(/message (\d+)/.exec((m.content[0] as { text: string }).text)![1])),
    });
    manager.close();
    return [];
  } catch (error) {
    assert.ok(error instanceof StoreTopologyError, String(error));
    return error.violations.map((v) => `${v.id}: ${v.holeSample.join(',')}`);
  }
}

const SETTINGS = { headWindowTokens: 0, recentWindowTokens: 0, targetChunkTokens: 1000 };
const flagsOf = (s: typeof SETTINGS): string[] =>
  ['--head-window-tokens', `${s.headWindowTokens}`, '--recent-window-tokens', `${s.recentWindowTokens}`, `--target-chunk-tokens=${s.targetChunkTokens}`];
const script = (name: string, path: string, ...flags: string[]) =>
  spawnSync(process.execPath, [join(process.cwd(), `dist/scripts/${name}.js`), path, '--namespace', NS, ...flags], { encoding: 'utf8' });
interface Audit { violations: Array<{ id: string; holes: number; holeSample: string[]; onlyAtStart?: boolean }>; hiddenMessages: number; chunking: unknown; debt: { state: string; topologyViolations: number } }
const audit = (path: string, settings = SETTINGS): { status: number | null; out: Audit } => {
  const run = script('audit-topology', path, ...flagsOf(settings), '--json');
  return { status: run.status, out: JSON.parse(run.stdout) as Audit };
};

describe('audit-topology on messages no record owns', () => {
  it('fails on the hole a start refuses the store for, and records no chunk for it', async () => {
    const path = join(dir, 'holed');
    const m = await seed(path, 60, HOLED);
    assert.deepEqual(await startRefuses(path, SETTINGS), [`L2-x: ${m.slice(10, 15).join(',')}`], 'premise: a start refuses it');
    const before = stateIn(path, CHUNKS);
    const text = script('audit-topology', path, ...flagsOf(SETTINGS));
    assert.equal(text.status, 2, text.stderr);
    assert.match(text.stdout, /, 2 chunks \(2 linked to an L1\), 1 topology violation\(s\), compression debt critical/);
    assert.match(text.stdout, /headWindowTokens 0, recentWindowTokens 0, targetChunkTokens 1000 /);
    assert.match(text.stdout, /\n {2}L2 L2-x: 10 leaves .*, 5 hole\(s\) .*only as the next start would chunk/);
    const { out } = audit(path);
    assert.deepEqual(out.violations.map((v) => [v.id, v.holeSample, v.onlyAtStart]), [['L2-x', m.slice(10, 15), true]]);
    assert.deepEqual([out.debt.state, out.debt.topologyViolations], ['critical', 1]);
    assert.deepEqual(stateIn(path, CHUNKS), before, 'no chunk record is written');
  });

  it('finds the hole with no flags in a store from before chunk records, as in the issue, and passes the one without it', async () => {
    const path = join(dir, 'legacy');
    await seed(path, 400, HOLED, { records: false });
    assert.equal((await startRefuses(path, {})).length, 1, 'premise: a start refuses it');
    assert.equal(script('audit-topology', path).status, 2);
    const whole = join(dir, 'legacy-whole');
    await seed(whole, 400, HOLED.map((n) => (n.id === 'L1-b' ? { ...n, of: span(10, 14) } : n)), { records: false });
    const text = script('audit-topology', whole);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /0 topology violation\(s\), compression debt healthy/);
  });

  it('names what a start under the same windows and chunk size names, and nothing more', async () => {
    const path = join(dir, 'windows');
    const m = await seed(path, 24, HOLED);
    const hole = [`L2-x: ${m.slice(10, 15).join(',')}`];
    const cases: Array<[string, typeof SETTINGS, string[]]> = [
      ['the chunker reaches the hole', SETTINGS, hole],
      ['the head window holds it', { ...SETTINGS, headWindowTokens: 1700 }, []],
      ['the recent window holds it', { ...SETTINGS, recentWindowTokens: 5000 }, []],
      // The recent window holds every unowned message after the hole, so the hole is the last run cut: it closes on size alone.
      ['the last run is smaller than a chunk', { ...SETTINGS, recentWindowTokens: 700, targetChunkTokens: 3000 }, []],
      ['the last run fills a chunk with four of the five', { ...SETTINGS, recentWindowTokens: 700, targetChunkTokens: 300 }, [`L2-x: ${m.slice(10, 14).join(',')}`]],
    ];
    for (const [name, settings, expected] of cases) {
      assert.deepEqual(await startRefuses(path, settings), expected, `premise, ${name}: what a start refuses`);
      const { status, out } = audit(path, settings);
      assert.deepEqual(out.violations.map((v) => `${v.id}: ${v.holeSample.join(',')}`), expected, name);
      assert.equal(status, expected.length > 0 ? 2 : 0, name);
      assert.deepEqual(out.chunking, settings);
    }
    const bad = script('audit-topology', path, '--head-window-tokens', 'big');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--head-window-tokens must be a whole number, got big/);
  });
});

describe('the topology scripts on messages agent-framework hides from the agent', () => {
  it('audit-topology passes a healthy store with hidden messages no live record or L1 owns, and counts those in the window', async () => {
    const path = join(dir, 'hidden');
    const m = await seed(path, 60, HOLED, { metadata: inHole });
    assert.deepEqual(await startRefuses(path, SETTINGS, inHole), [], 'premise: the agent\'s start opens it');
    const text = script('audit-topology', path, ...flagsOf(SETTINGS));
    assert.equal(text.status, 0, text.stdout + text.stderr);
    assert.match(text.stdout, /60 messages, .* 0 topology violation\(s\), compression debt healthy/);
    assert.match(text.stdout, /left out 5 message\(s\) whose metadata says agent-framework hides them from this agent, so an open that sees them .* wasn't checked/);

    // A superseded L1 that the store keeps and no chunk links to owns nothing.
    append(path, SUMMARIES, { ...stateIn<SummaryEntry>(path, SUMMARIES)[0]!, id: 'L1-old', mergedInto: undefined, sourceIds: m.slice(10, 15), sourceRange: { first: m[10]!, last: m[14]! } });
    assert.deepEqual(await startRefuses(path, SETTINGS, inHole), [], 'premise: the agent\'s start opens it still');
    assert.equal(audit(path).status, 0);
    assert.ok(stateIn<SummaryEntry>(path, SUMMARIES).some((s) => s.id === 'L1-old'), 'premise: the load keeps it');

    // One more hidden message, stored and not presented, isn't in the agent's window.
    const manager = await ContextManager.open({ path, namespace: NS, strategy: new AutobiographicalStrategy({ ...CONFIG, auditOnly: true }), membrane: MEMBRANE });
    manager.presentRows([]);
    manager.addMessage('user', [{ type: 'text', text: 'message 60' }], STAMPS[0]);
    manager.close();
    assert.equal(audit(path).out.hiddenMessages, 5);
  });

  it('audit-topology and the repair\'s check give hidden messages a chunk owns no room in the recent window', async () => {
    // 10–14 are unowned and the agent sees them; a waiting chunk owns the hidden 20–23.
    const settings = { headWindowTokens: 0, recentWindowTokens: 1000, targetChunkTokens: 300 };
    const atEnd = hide(20, 23);
    const make = async (path: string, more: Node[]): Promise<void> => {
      const m = await seed(path, 24, [...HOLED, ...more], { metadata: atEnd });
      append(path, CHUNKS, { id: 'c-waiting', sourceIds: m.slice(20, 24), compressed: false });
    };
    const path = join(dir, 'hidden-recent');
    await make(path, []);
    assert.deepEqual(await startRefuses(path, settings, atEnd), [], 'premise: the agent\'s start opens it');
    assert.notDeepEqual(await startRefuses(path, settings), [], 'premise: a start that sees 20–23 refuses it');
    const { status, out } = audit(path, settings);
    assert.deepEqual([status, out.violations, out.hiddenMessages], [0, [], 4]);

    // With a crossed L1 before it, which the repair splits.
    const crossed = join(dir, 'hidden-recent-repair');
    await make(crossed, [{ id: 'L1-e', level: 1, of: [0, 1, 4] }, { id: 'L1-f', level: 1, of: [2, 3] }]);
    const applied = script('repair-topology', crossed, '--apply', ...flagsOf(settings));
    assert.match(applied.stdout, /split L1 L1-e: keep 2/, 'premise: there was something to repair');
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stderr, /left out 4 message\(s\) .*\nVERIFIED: /);
    assert.deepEqual(await startRefuses(crossed, settings, atEnd), [], 'the agent\'s start opens what was repaired');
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
    ], { metadata: inHole });
    const { status, out } = audit(path);
    assert.equal(status, 2);
    assert.deepEqual(out.violations.map((v) => [v.id, v.holeSample, v.onlyAtStart]), [
      ['L1-e', m.slice(48, 50), undefined],
      ['L2-y', m.slice(30, 35), true],
    ]);
  });

  it('audit-topology still reports a hole of hidden messages that a chunk or a live L1 owns, as the repair\'s plan does', async () => {
    const path = join(dir, 'hidden-owned');
    const m = await seed(path, 60, HOLED, { metadata: inHole });
    append(path, CHUNKS, { id: 'c-waiting', sourceIds: m.slice(10, 15), compressed: false });
    const owned = audit(path);
    assert.deepEqual([owned.status, owned.out.violations.map((v) => [v.id, v.holes, v.onlyAtStart])], [2, [['L2-x', 5, undefined]]]);
    assert.match(script('repair-topology', path).stdout, /1 crossed\n {2}crossed L2 L2-x: .*5 hole\(s\)/, 'the plan agrees');

    // An L1 with no chunk record (a store from before records) owns what it covers too.
    const legacy = join(dir, 'hidden-owned-l1');
    await seed(legacy, 60, [...HOLED, { id: 'L1-c', level: 1, of: span(10, 14) }], { metadata: inHole, records: false });
    assert.equal(audit(legacy).status, 2);
  });

  it('the scripts say that the next start wasn\'t checked where it would halt compression', async () => {
    // From before chunk records: the scripts' first open records the three hidden L1s too, which the agent's start skips.
    const hidden = hide(30, 38);
    const nodes: Node[] = [...HOLED, ...[30, 33, 36].map((at) => ({ id: `L1-${at}`, level: 1, of: span(at, at + 2) }))];
    const path = join(dir, 'halted');
    await seed(path, 60, nodes, { metadata: hidden, records: false });
    assert.equal((await startRefuses(path, SETTINGS, hidden)).length, 1, 'premise: the agent\'s start refuses it');
    const text = script('audit-topology', path, ...flagsOf(SETTINGS));
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /what the next start would chunk: not checked: most chunk records hold no message the agent sees/);
    assert.match((audit(path).out as { startCheckError?: string }).startCheckError ?? '', /most chunk records/);

    const crossed = join(dir, 'halted-repair');
    await seed(crossed, 60, [...nodes, { id: 'L1-e', level: 1, of: [0, 1, 4] }, { id: 'L1-f', level: 1, of: [2, 3] }, { id: 'L1-39', level: 1, of: span(39, 41) }, { id: 'L1-42', level: 1, of: span(42, 44) }], { metadata: hide(30, 44), records: false });
    const applied = script('repair-topology', crossed, '--apply', ...flagsOf(SETTINGS));
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stderr, /not checked: most chunk records .*\nVERIFIED: .*only what the line above says was checked/);
  });

  it('audit-topology counts this agent\'s own injection, and a mark that isn\'t whole, as messages the agent sees', async () => {
    const path = join(dir, 'hidden-shown');
    await seed(path, 60, HOLED, { metadata: (i) => (i === 10 ? { contextInjection: { ...STAMPS[2]!.contextInjection as object, agent: 'agent' } } : i === 11 ? { contextInjection: { agent: 'other' } } : undefined) });
    const { out } = audit(path);
    assert.deepEqual([out.hiddenMessages, out.violations.map((v) => v.holes)], [0, [5]]);
  });
});

describe('repair-topology on messages no record owns', () => {
  for (const presented of [false, true]) {
    it(`fails its check where the messages it released leave a summary with a hole, and says how to go on (${presented ? 'rows presented' : 'none presented'})`, async () => {
      const path = join(dir, `repair-${presented}`);
      // L1-a is crossed: the repair keeps 5–9 and releases 15–17, which stand inside L2-x.
      await seed(path, 60, [
        { id: 'L1-a', level: 1, of: [...span(5, 9), ...span(15, 17)], parent: 'L2-x' },
        { id: 'L1-b', level: 1, of: span(10, 14), parent: 'L2-x' },
        { id: 'L1-c', level: 1, of: span(18, 22), parent: 'L2-x' },
        { id: 'L2-x', level: 2, of: ['L1-a', 'L1-b', 'L1-c'] },
      ], { presented });
      const inHead = script('repair-topology', copyOf(path), '--apply', ...flagsOf({ ...SETTINGS, headWindowTokens: 2500 }));
      assert.equal(inHead.status, 0, inHead.stderr);
      assert.match(inHead.stderr, /VERIFIED/);

      const applied = script('repair-topology', path, '--apply', ...flagsOf(SETTINGS));
      assert.match(applied.stdout, /split L1 L1-a: keep 5, release /, 'premise: the repair released messages');
      assert.equal(applied.status, 2, applied.stderr);
      assert.match(applied.stderr, /VERIFICATION FAILED: .*next start would chunk messages no record owns yet, inside 1 summary:\n {2}L2 L2-x: /);
      assert.doesNotMatch(applied.stderr, /VERIFIED/);
      assert.match(applied.stderr, /keep it stopped: a start would refuse the store or, once a host presents rows, drop these summaries, and a drain won't start/);
      const kept = (at: string): string[] => stateIn<SummaryEntry>(at, SUMMARIES).map((s) => s.id);
      const started = copyOf(path);
      const start = ContextManager.open({ path: started, namespace: NS, strategy: new AutobiographicalStrategy({ ...CONFIG, ...SETTINGS }), membrane: MEMBRANE });
      if (presented) {
        (await start).close();
        assert.ok(!kept(started).includes('L2-x'), 'a start drops the summary');
      } else await assert.rejects(start, StoreTopologyError);

      const again = script('repair-topology', path, '--apply', ...flagsOf(SETTINGS));
      assert.equal(again.status, 0);
      assert.match(again.stderr, /nothing to do\n.*not checked: messages no chunk owns yet.*audit-topology checks them/);

      // The way on that the script's header gives: a report open records the messages, and the repair then sees them.
      const recording = await ContextManager.open({ path, namespace: NS, strategy: new AutobiographicalStrategy({ ...CONFIG, ...SETTINGS, topologyPolicy: 'report' }), membrane: MEMBRANE });
      recording.close();
      const repaired = script('repair-topology', path, '--apply', ...flagsOf(SETTINGS));
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.match(repaired.stderr, /VERIFIED/);
      assert.deepEqual(await startRefuses(path, SETTINGS), [], 'a start opens the store');
      assert.ok(kept(path).includes('L2-x'), 'and the summary is kept');
    });
  }
});
