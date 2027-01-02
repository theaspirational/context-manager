/**
 * `readOnlyAudit` (issue #329): the load makes its repair in memory, reports
 * it, and neither the open nor the strategy writes anything to the store, then
 * or later. Each test compares every state the store holds, and its sequence, before and after.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';

import { AutobiographicalStrategy, ContextManager, KnowledgeStrategy, MessageStore, StoreTopologyError } from '../src/index.js';
import type { AutobiographicalOptions, LoadRepairReport } from '../src/index.js';

const NS = 'agents/agent';
const state = (name: string): string => `${NS}/autobio:${name}`;
const LEDGER = state('compression-refusal-quarantine-events');
const MEMBRANE = { complete: async () => { throw new Error('no model call here'); } } as never;
const CONFIG: AutobiographicalOptions = {
  adaptiveResolution: true, hierarchical: true, headWindowTokens: 0, recentWindowTokens: 500, targetChunkTokens: 300,
  quarantineAlarmIntervalMs: 0, topologyPolicy: 'report',
};
const dir = mkdtempSync(join(tmpdir(), 'read-only-audit-'));
after(() => rmSync(dir, { recursive: true, force: true }));

let copies = 0;
const copyOf = (path: string): string => { const to = join(dir, `copy-${copies++}`); cpSync(path, to, { recursive: true }); return to; };

/** Everything a store holds: its sequence and blobs, and each registered state with its value. */
function held(path: string): { sequence: number; blobs: number; states: Record<string, unknown> } {
  const store = JsStore.open({ path });
  try {
    return {
      sequence: store.currentSequence(),
      blobs: store.stats().blobCount,
      states: Object.fromEntries(store.listStates().map((info) => [info.id, { info, value: store.getStateJson(info.id) }])),
    };
  } finally { store.close(); }
}

const changed = (before: ReturnType<typeof held>, now: ReturnType<typeof held>): string[] =>
  [...new Set([...Object.keys(before.states), ...Object.keys(now.states)])]
    .filter((id) => JSON.stringify(before.states[id]) !== JSON.stringify(now.states[id])).sort();

async function open(path: string, config: AutobiographicalOptions, Strategy: typeof AutobiographicalStrategy | typeof KnowledgeStrategy = AutobiographicalStrategy) {
  const strategy = new Strategy({ ...CONFIG, ...config });
  const reports: LoadRepairReport[] = [];
  strategy.setLoadRepairHandler((report) => { reports.push(report); });
  return { strategy, reports, manager: await ContextManager.open({ path, namespace: NS, strategy, membrane: MEMBRANE }) };
}

/** A store of 24 messages of about 100 tokens, then what `write` puts in it. */
async function seed(name: string, write: (store: JsStore, m: string[]) => void, presented = false): Promise<{ path: string; m: string[] }> {
  const path = join(dir, name);
  const { manager } = await open(path, { auditOnly: true });
  const m = Array.from({ length: 24 }, (_, i) => manager.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: `message ${i} ` + 'w '.repeat(200) }]));
  if (presented) {
    manager.presentRows([]);
    manager.retractRows([m[1]!]);
  }
  manager.close();
  const store = JsStore.open({ path });
  write(store, m);
  store.close();
  return { path, m };
}

const l1 = (id: string, sourceIds: string[], more: object = {}) => ({
  id, level: 1, content: `text of ${id}`, tokens: 50, created: 1, sourceLevel: 0, sourceIds,
  sourceRange: { first: sourceIds[0], last: sourceIds.at(-1) }, ...more,
});

/** Damage for each of the load's repairs, and a quarantine alert that was never sent. */
function damage(store: JsStore, m: string[]): void {
  const good = l1('L1-7', m.slice(0, 4), { parentId: 'L2-9' });
  store.setStateJson(state('summaries'), [
    good, good,
    l1('L1-8', m.slice(4, 8), { parentId: 'L2-9' }),
    l1('L1-10', m.slice(8, 12), { content: ' ' }),
    { ...l1('L2-9', ['L1-7', 'L1-missing']), level: 2, sourceLevel: 1, sourceRange: { first: m[0], last: m[7] } },
  ]);
  store.setStateJson(state('chunks'), [
    { id: 'c-0', sourceIds: m.slice(0, 4), compressed: true, summaryId: 'L1-7' },
    { id: 'c-1', sourceIds: m.slice(4, 8), compressed: true, summaryId: 'L1-8' },
    { id: 'c-2', sourceIds: m.slice(8, 12), compressed: true, summaryId: 'L1-10' },
  ]);
  store.setStateJson(state('counter'), 3);
  store.setStateJson(state('mergeQueue'), [{ level: 2, sourceIds: ['L1-8', 'L1-gone'] }, { level: 2, sourceIds: ['L1-7', 'L1-8'], refusedRun: 'k' }]);
  store.setStateJson(state('merge-quarantine'), [{ key: 7 }, { key: 'k', level: 2, sourceIds: ['L1-7', 'L1-8'], attempts: 4, lastOutcome: 'refusal', quarantinedAt: 1 }]);
  store.setStateJson(state('pins'), { pins: [{ id: 'pin-0', firstMessageId: m[0], lastMessageId: m[1], kind: 'pin', created: 1, level: 1.5 }], counter: 1 });
  store.setStateJson(state('resolutions'), { [m[0]!]: 1 });
  store.setStateJson(state('locks'), [m[0]]);
  const key = 'a'.repeat(64);
  const exhausted = store.appendToStateJsonWithIdentity(LEDGER, {
    kind: 'exhausted', key, outcomes: [], created: 1,
    record: { key, familyKey: 'b'.repeat(64), chunkSourceHash: 'c'.repeat(64), sourceIds: m.slice(8, 12), model: 'm', normalizedConfig: {}, created: 1 },
  }, 'eventId', 'sequence');
  store.setStateJson(state('compression-family-progress'), [{ familyKey: 'b'.repeat(64), chunkSourceHash: 'c'.repeat(64), outcomes: [], updated: 1 }]);
  store.appendToStateJsonWithIdentity(LEDGER, { kind: 'alert_pending', key, targetClaimId: exhausted.id, alertKey: key, created: 1 }, 'eventId', 'sequence');
}

type Mirrors = {
  summaries: unknown[]; chunkRecords: unknown[]; mergeQueue: unknown[]; summaryIdCounter: number; pins: unknown[];
  locked: Set<string>; resolutions: Map<string, number>; nextSummaryIdCounter(): number;
};
const answers = (strategy: AutobiographicalStrategy): unknown => {
  const { summaries, chunkRecords, mergeQueue, summaryIdCounter, pins, locked, resolutions } = strategy as unknown as Mirrors;
  return structuredClone({
    summaries, chunkRecords, mergeQueue, summaryIdCounter, pins, locked, resolutions,
    quarantine: strategy.getMergeQuarantineStatus(), violations: strategy.getTopologyViolations(), debt: strategy.getCompressionDebt(0),
    stranded: strategy.getStrandedSummaries(), carries: strategy.previewCarries(),
  });
};

describe('readOnlyAudit', () => {
  it('makes the load\'s repairs in memory, reports them, and leaves every state of the store as it was', async (t) => {
    const { path, m } = await seed('damaged', damage);
    const before = held(path);

    // Premise: an auditOnly open of the same store writes each of them.
    const written = copyOf(path);
    const auditing = await open(written, { auditOnly: true });
    const repaired = answers(auditing.strategy);
    auditing.manager.close();
    assert.deepEqual(changed(before, held(written)), [
      LEDGER, state('chunks'), state('counter'), state('merge-quarantine'), state('mergeQueue'), state('pins'), state('summaries'),
    ].sort(), 'premise: what auditOnly writes');

    const lines: string[] = [];
    for (const level of ['warn', 'error'] as const) t.mock.method(console, level, (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    const { strategy, reports, manager } = await open(path, { readOnlyAudit: true });
    try {
      assert.deepEqual(answers(strategy), repaired, 'memory holds, and the reports say, what they do once the repair is written');
      assert.equal(reports.length, 1);
      assert.deepEqual(reports[0]!.dropped.map(({ id, reason, sourceRange }) => [id, reason, sourceRange?.first, sourceRange?.last]),
        [['L2-9', 'names-missing', m[0], m[7]]]);
      // The sequence is its own: auditOnly has written the counter by then.
      assert.deepEqual(reports, auditing.reports.map((report) => ({ ...report, sequenceBefore: before.sequence, readOnly: true })), 'the report auditOnly makes, marked');
      assert.equal(auditing.reports[0]!.readOnly, undefined);
      assert.equal(strategy.getLatestLoadRepairReport(), reports[0]);
    } finally { manager.close(); }
    assert.deepEqual(held(path), before);
    assert.equal(lines.filter((line) => /readOnlyAudit: in memory only, nothing was written: /.test(line)).length, 6, 'a line for each repair says so');
    assert.ok(!lines.some((line) => /quarantine-alert/.test(line)), 'the pending alert is left for the resident');

    const ordinary = await open(path, { autoTickOnNewMessage: false });
    ordinary.manager.close();
    assert.equal(ordinary.reports.length, 1, 'the next ordinary open makes the repair');
    assert.ok(changed(before, held(path)).includes(state('summaries')));
  });

  it('writes nothing after the load: what would change the strategy\'s state throws, a dry compile works, and tick does nothing', async () => {
    const { path, m } = await seed('after-load', damage);
    const before = held(path);
    const { strategy, manager } = await open(path, { readOnlyAudit: true });
    try {
      const loaded = answers(strategy);
      const budget = { maxTokens: 100_000, reserveForResponse: 5 };
      await manager.compile(budget, undefined, { dryRun: true });
      await manager.tick();
      const item = { level: 2, sourceLevel: 1, sourceIds: ['L1-7', 'L1-8'], sourceRange: { first: m[0]!, last: m[7]! }, requestHash: 'x' };
      const calls: Array<[string, () => unknown]> = [
        ['compile', () => manager.compile(budget)],
        ['pinRange', () => strategy.pinRange(m[0]!, m[1]!)],
        ['markDocument', () => strategy.markDocument(m[0]!)],
        ['unpin', () => strategy.unpin('pin-0')],
        ['lockChunk', () => strategy.lockChunk(m[1]!)],
        ['unlockChunk', () => strategy.unlockChunk(m[0]!)],
        ['clearMergeQuarantine', () => strategy.clearMergeQuarantine()],
        ['clearCompressionRefusalQuarantine', () => strategy.clearCompressionRefusalQuarantine()],
        ['releaseCompressionRefusalQuarantine', () => strategy.releaseCompressionRefusalQuarantine({} as never)],
        ['discardRenderingFrontier', () => strategy.discardRenderingFrontier()],
        ['editSummaryText', () => strategy.editSummaryText('L1-7', 'new', { by: 'op' }, { apply: true })],
        ['importExternalMemory', () => manager.importExternalMemory(item as never, 'new', { by: 'op' }, { apply: true })],
        ['a write of a subclass\'s own', () => (strategy as unknown as Mirrors).nextSummaryIdCounter()],
      ];
      for (const [name, call] of calls) await assert.rejects(async () => call(), /refused: readOnlyAudit opens the store to inspect it/, name);
      assert.deepEqual(answers(strategy), loaded, 'a refused call leaves memory as the load made it');
      assert.equal(strategy.editSummaryText('L1-7', 'new', { by: 'op' }).applied, false, 'a dry edit still answers');
    } finally { manager.close(); }
    assert.deepEqual(held(path), before);
  });

  it('keeps its summaries where the host takes a row out of the window after the load', async (t) => {
    const { path, m } = await seed('retracted-later', damage, true);
    const before = held(path);
    const { strategy, reports, manager } = await open(path, { readOnlyAudit: true });
    const memory = (): unknown => { const { summaries, chunkRecords, mergeQueue } = strategy as unknown as Mirrors; return structuredClone({ summaries, chunkRecords, mergeQueue }); };
    const loaded = memory();
    const errors = t.mock.method(console, 'error');
    manager.retractRows([m[2]!]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(memory(), loaded);
    assert.equal(reports.length, 1, 'the repair is reported once');
    assert.equal(errors.mock.callCount(), 0, 'and nothing is logged as failed');
    manager.close();
    assert.ok(changed(before, held(path)).every((id) => !id.startsWith(state(''))), 'only the window, which is the manager\'s, is written');
  });

  it('exports the same memory requests as an auditOnly open, from the repaired memory', async () => {
    const { path } = await seed('exported', damage);
    const before = held(path);
    const requests = async (at: string, config: AutobiographicalOptions) => {
      const { strategy, reports, manager } = await open(at, { ...config, compressionModel: 'm', mergeThreshold: 2 });
      try {
        const loaded = answers(strategy);
        const exported = [await manager.exportMemoryRequest({ level: 2 }), await manager.exportMemoryRequest({ chunkRecordId: 'c-2' })];
        assert.equal((await manager.importExternalMemory(exported[1]!.item, 'new', { by: 'op' })).applied, false);
        assert.deepEqual(answers(strategy), loaded);
        assert.equal(reports.length, 1);
        return exported;
      } finally { manager.close(); }
    };
    const written = await requests(copyOf(path), { auditOnly: true });
    assert.deepEqual(await requests(path, { readOnlyAudit: true }), written);
    assert.deepEqual(held(path), before);
  });

  it('makes a store\'s first chunk records in memory, and registers no slot of the strategy\'s', async (t) => {
    const { path } = await seed('no-records', (store, m) => store.setStateJson(state('summaries'), [l1('L1-0', m.slice(0, 4))]));
    const before = held(path);
    const warnings = t.mock.method(console, 'warn');
    const { strategy, manager } = await open(path, { readOnlyAudit: true });
    assert.equal((strategy as unknown as Mirrors).chunkRecords.length, 1);
    assert.ok(warnings.mock.calls.some(({ arguments: [line] }) => /chunk-persistence migration: .*nothing was written/.test(String(line))));
    manager.close();
    assert.deepEqual(held(path), before);

    const bare = join(dir, 'bare');
    (await ContextManager.open({ path: bare, namespace: NS })).close();
    const unregistered = held(bare);
    assert.ok(!(state('summaries') in unregistered.states), 'premise: the strategy has no slots');
    (await open(bare, { readOnlyAudit: true })).manager.close();
    assert.deepEqual(held(bare), unregistered);
  });

  it('writes none of the manager\'s own setup, and makes no store where there is none', async (t) => {
    const path = join(dir, 'messages-only');
    const store = JsStore.openOrCreate({ path });
    MessageStore.register(store);
    new MessageStore(store).append('user', [{ type: 'text', text: 'hello' }]);
    store.close();
    const before = held(path);
    assert.deepEqual(Object.keys(before.states), ['messages'], 'premise: the other slots are missing');
    const setup = (['registerState', 'updateStateStrategy', 'registerStateFieldIndex'] as const).map((name) => t.mock.method(JsStore.prototype, name));
    const calls = (): number[] => setup.map((method) => method.mock.callCount());

    // The shared slot, then a mistyped namespace's own, with another agent's beside it.
    for (const [isolate, messages] of [[false, 1], [true, 0]] as const) {
      const strategy = new AutobiographicalStrategy({ ...CONFIG, readOnlyAudit: true });
      const manager = await ContextManager.open({ path, namespace: 'agents/typo', isolate, auxiliaryMessageViews: [{ namespace: 'agents/other' }], strategy, membrane: MEMBRANE });
      assert.equal(manager.getMessageCount(), messages);
      await manager.compile(undefined, undefined, { dryRun: true });
      manager.close();
    }
    assert.deepEqual(calls(), [0, 0, 0]);
    assert.deepEqual(held(path), before);

    (await ContextManager.open({ path, namespace: 'agents/typo', strategy: new AutobiographicalStrategy({ ...CONFIG, auditOnly: true }), membrane: MEMBRANE })).close();
    assert.ok(calls().every((count) => count > 0), 'an auditOnly open makes each of them');

    const none = join(dir, 'no-store');
    await assert.rejects(open(none, { readOnlyAudit: true }));
    assert.ok(!existsSync(none));
  });

  it('lets settings held only in memory change, and writes none of them', async () => {
    const { path, m } = await seed('settings', damage);
    const before = held(path);
    const { strategy, manager } = await open(path, { readOnlyAudit: true });
    assert.equal(manager.updateHotContextSettings({ tailTokens: 1 }).tailTokens, 1);
    strategy.resetHeadWindow(m[20]!);
    const frontier = strategy.exportRenderingFrontier();
    strategy.prepareFromRenderingFrontier({ ...frontier, recentWindowTokens: 9 });
    strategy.adoptRenderingFrontier({ ...frontier, recentWindowTokens: 11 });
    await manager.compile(undefined, undefined, { dryRun: true });
    manager.close();
    assert.deepEqual(held(path), before);
  });

  it('keeps what a start lets go of in a presented window, whatever auditOnly says, and so does KnowledgeStrategy', async () => {
    const { path } = await seed('presented', damage, true);
    const before = held(path);
    for (const Strategy of [AutobiographicalStrategy, KnowledgeStrategy]) {
      const { manager } = await open(path, { readOnlyAudit: true, auditOnly: false, topologyPolicy: 'reject' }, Strategy);
      manager.close();
      assert.deepEqual(held(path), before, Strategy.name);
    }
  });

  it('writes nothing where the topology policy refuses the store', async () => {
    const { path } = await seed('crossed', (store, m) => {
      const ids = [...m.slice(0, 4), ...m.slice(8, 12)];
      store.setStateJson(state('summaries'), [l1('L1-5', ids), l1('L1-6', m.slice(4, 8))]);
    });
    const before = held(path);
    await assert.rejects(open(path, { readOnlyAudit: true, topologyPolicy: 'reject' }), StoreTopologyError);
    assert.deepEqual(held(path), before);
  });

  it('audit-topology lists the repair and writes nothing', async () => {
    const { path } = await seed('script', damage);
    const before = held(path);
    const script = (...flags: string[]) =>
      spawnSync(process.execPath, [join(process.cwd(), 'dist/scripts/audit-topology.js'), path, '--namespace', NS, '--recent-window-tokens', '500', ...flags], { encoding: 'utf8' });
    const text = script();
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /\n {2}load repair, not written: the next ordinary start drops 1 summary holding text \(50 tokens\)\n {4}L2 L2-9: names-missing, /);
    const json = JSON.parse(script('--json').stdout) as { loadRepair: LoadRepairReport; summaries: number };
    assert.deepEqual(json.loadRepair.dropped.map((d) => d.id), ['L2-9']);
    assert.equal(json.loadRepair.readOnly, true);
    assert.equal(json.summaries, 2);
    assert.deepEqual(held(path), before);
    const typo = spawnSync(process.execPath, [join(process.cwd(), 'dist/scripts/audit-topology.js'), path, '--namespace', 'agents/typo', '--json'], { encoding: 'utf8' });
    assert.equal(typo.status, 0, typo.stderr);
    assert.match(typo.stderr, /check the namespace/);
    assert.deepEqual(held(path), before, 'a mistyped namespace gets no slots');
  });
});
