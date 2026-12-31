/**
 * A pin over most of an already folded chunk, under the greedy solvers
 * (flat-profile, oldest-first), driven through the strategy: the memory costs
 * more than the few messages it still stands for, and a compile that fits
 * without it is sent rather than refused (#568). What that last try finds is
 * not saved, so later compiles do as if this one had been refused. A compile
 * that another retry of the select saves keeps the memory, and one for a
 * model that binds thinking has no last try.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, OverBudgetError } from '../src/index.js';
import { phaseChannel } from '../src/phase-channel.js';

const dir = mkdtempSync(join(tmpdir(), 'greedy-costly-fold-'));
after(() => rmSync(dir, { recursive: true, force: true }));

type Foldings = 'flat-profile' | 'oldest-first' | 'kv-unified';
type OpenOptions = Pick<Parameters<typeof ContextManager.open>[0], 'viewFilter'>;

const KV_UNIFIED = {
  policy: {
    alpha: 0.7, budgetLowRatio: 0.5, budgetHighRatio: 0.9, budgetUnderLambda: 10, budgetOverLambda: 10,
    cacheLambda: 1, cacheScale: 1000, cacheReadPrice: 0.1, cacheWritePrice: 1.25,
    continuityLambda: 50, continuityScale: 100, continuityRecencyHalfLifeTokens: 1000, continuityRecencyFloor: 0.2,
    continuityStableHalfLife: 10, continuityStableFloor: 0.25,
  },
  tokenBucketSize: 100, continuityBucketSize: 100, fidelityBucketSize: 100, labelCeiling: 10_000, adoptEpsilon: 0,
  treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
};

async function open(name: string, foldingStrategy: Foldings, words: number, recentWindowTokens = 1_000, options: OpenOptions = {}, targetChunkTokens = 1_000, laterWords = words) {
  const strategy = new AutobiographicalStrategy({
    compressionModel: 'any', adaptiveResolution: true, foldingStrategy, headWindowTokens: 0,
    recentWindowTokens, targetChunkTokens, l1HoldbackChunks: 0,
    ...(foldingStrategy === 'kv-unified' ? { kvUnified: KV_UNIFIED } : {}),
  });
  let written = 0;
  const membrane = {
    complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'remember '.repeat(written++ === 0 ? words : laterWords) }] }),
  } as never;
  const manager = await ContextManager.open({ ...options, path: join(dir, name), strategy, membrane });
  return { strategy, manager };
}

/** Messages of about `tokens` each, `M0` onwards, or of just that where they aren't labeled. */
const turns = (tokens: number[], first: 'User' | 'Claude', labeled = true): Array<[string, ContentBlock[]]> =>
  tokens.map((n, i) => [(i % 2 === 0) === (first === 'User') ? 'User' : 'Claude', [{ type: 'text', text: (labeled ? `M${i} ` : '') + 'abc '.repeat(n) }]]);

/** The first word of each message sent. */
const firstWords = (messages: ReadonlyArray<{ content: ContentBlock[] }>): string[] =>
  messages.map((m) => m.content.map((b) => (b.type === 'text' ? b.text.split(' ')[0] : '')).join());

/** The saved level of each message. */
const levels = (strategy: AutobiographicalStrategy, ids: string[]): string =>
  ids.map((id) => (strategy as unknown as { resolutions: Map<string, number> }).resolutions.get(id) ?? 0).join('');

describe('a pin over most of a folded chunk, under the greedy solvers', () => {
  for (const foldingStrategy of ['flat-profile', 'oldest-first'] as const) {
    it(`${foldingStrategy}: the compile sends the messages the memory stood for, and keeps doing so`, async () => {
      const { strategy, manager } = await open(`sent-${foldingStrategy}`, foldingStrategy, 200);
      try {
        const send = (maxTokens = 4_100) => manager.compile({ maxTokens, reserveForResponse: 0 });
        const compile = async (maxTokens?: number) => firstWords((await send(maxTokens)).messages);
        const ids = turns([100, 300, 300, 300, 600, 600, 600], 'User').map(([who, content]) => manager.addMessage(who, content));
        for (let i = 0; i < 20; i++) await manager.tick(); // one memory over messages 0 to 3

        const folded = await compile();
        assert.ok(folded.includes('remember') && !folded.includes('M0'), `premise: the memory is sent (${folded})`);
        manager.pinRange(ids[1]!, ids[3]!);
        // With room for the memory beside the pinned messages, it stays.
        assert.ok((await compile(5_000)).includes('remember'), 'premise: the pin alone does not undo the fold');

        const preview = manager.previewContext({ maxTokens: 4_100, reserveForResponse: 0 })!;
        assert.equal(preview.fits, true, 'a preview says what the compile does');
        const all = ['M0', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6'];
        const sent = await send();
        assert.deepEqual(firstWords(sent.messages), all);
        assert.equal(manager.getRenderStats(), sent.renderStats, 'the render stats are the sent request\'s');
        assert.equal(sent.renderStats?.planVsActual?.dryRun, undefined);
        assert.equal(sent.provenance?.layout?.cause, 'budget-fit');
        assert.equal(levels(strategy, ids), '1000000', 'the last try saves nothing');
        assert.deepEqual((await send()).messages, sent.messages, 'the next compile sends the same, cache markers included');
        manager.addMessage('Claude', [{ type: 'text', text: 'M7 abc' }]);
        assert.deepEqual(await compile(), [...all, 'M7']);
        assert.ok((await compile(5_000)).includes('remember'), 'with room again, the memory is sent');
        await assert.rejects(compile(3_000), OverBudgetError, 'what fits no way is still refused');
        assert.equal(manager.previewContext({ maxTokens: 3_000, reserveForResponse: 0 })!.fits, false);
      } finally {
        await manager.close();
      }
    });

    // The last try sends messages 0 to 3 raw and folds 4 to 7, a tool call and
    // its results among them. Were those levels saved, the pin over 4 to 6
    // would leave the call raw without its results, and the stubs for them
    // over the request limit.
    it(`${foldingStrategy}: a compile sent without a costly fold does not cost a later one its room for tool results`, async () => {
      const reopen = async () => {
        const opened = await open(`later-${foldingStrategy}`, foldingStrategy, 24, 100, {}, 140);
        opened.manager.setToolDefinitions([{ name: 'look', description: 'look', inputSchema: { type: 'object', properties: {} } }]);
        return opened;
      };
      let { strategy, manager } = await reopen();
      try {
        const messages = turns([45, 40, 40, 40, 40, 40, 40, 10, 40, 40, 40], 'Claude', false);
        const calls = ['xx', 'yy'];
        messages[6]![1].push(...calls.map((id) => ({ type: 'tool_use' as const, id, name: 'look', input: {} })));
        messages[7]![1] = calls.map((id) => ({ type: 'tool_result' as const, toolUseId: id, content: 'abc '.repeat(10) }));
        const ids = messages.map(([who, content]) => manager.addMessage(who, content));
        for (let i = 0; i < 20; i++) await manager.tick();
        await manager.compile({ maxTokens: 610, reserveForResponse: 0 });
        assert.equal(levels(strategy, ids), '11110000000', 'premise: the first memory is sent');
        manager.pinRange(ids[1]!, ids[3]!);
        assert.equal((await manager.compile({ maxTokens: 490, reserveForResponse: 0 })).renderStats?.total.tokens, 486);
        assert.equal(levels(strategy, ids), '11110000000');
        manager.pinRange(ids[4]!, ids[6]!);
        await manager.close();

        ({ strategy, manager } = await reopen());
        const budget = { maxTokens: 9_000, reserveForResponse: 0 };
        const limit = { requestOverhead: {}, requestLimitTokens: 1_350 };
        assert.equal(manager.previewContext(budget, undefined, limit)!.fits, true);
        for (let i = 0; i < 2; i++) {
          assert.equal((await manager.compile(budget, undefined, limit)).renderStats?.total.tokens, 669);
        }
      } finally {
        await manager.close();
      }
    });

    // The other way round: the view leaves out the result of the call in
    // message 0, so raw it needs a stub, and under the memory it doesn't.
    it(`${foldingStrategy}: a compile sent without a costly fold does not cost a later one the memory over a tool call`, async () => {
      const options: OpenOptions = { viewFilter: (m) => !m.content.some((b) => b.type === 'tool_result') };
      let { strategy, manager } = await open(`call-${foldingStrategy}`, foldingStrategy, 24, 100, options, 140);
      try {
        const [opening, ...rest] = turns([30, 40, 40, 40, 40, 40, 40], 'Claude', false);
        const ids = [manager.addMessage(opening![0], [...opening![1], { type: 'tool_use', id: 'xx', name: 'look', input: {} }])];
        manager.addMessage('User', [{ type: 'tool_result', toolUseId: 'xx', content: 'ok' }]);
        ids.push(...rest.map(([who, content]) => manager.addMessage(who, content)));
        for (let i = 0; i < 20; i++) await manager.tick();
        await manager.compile({ maxTokens: 300, reserveForResponse: 0 });
        manager.pinRange(ids[1]!, ids[3]!);
        assert.equal((await manager.compile({ maxTokens: 395, reserveForResponse: 0 })).renderStats?.total.tokens, 399);
        assert.equal(levels(strategy, ids), '1111000');
        await manager.close();

        ({ strategy, manager } = await open(`call-${foldingStrategy}`, foldingStrategy, 24, 100, options, 140));
        const budget = { maxTokens: 9_000, reserveForResponse: 0 };
        const limit = { requestOverhead: {}, requestLimitTokens: 804 };
        assert.equal(manager.previewContext(budget, undefined, limit)!.fits, true);
        for (let i = 0; i < 2; i++) {
          assert.equal((await manager.compile(budget, undefined, limit)).renderStats?.total.tokens, 423);
        }
      } finally {
        await manager.close();
      }
    });

    // The plan before the last try is over the budget itself, so the last
    // try's own first plan is the first the stubs refuse. It then folds one
    // more memory to make room for them, as any select does.
    it(`${foldingStrategy}: the last try makes room for the stubs its own plan needs`, async () => {
      const options: OpenOptions = { viewFilter: (m) => !m.content.some((b) => b.type === 'tool_result') };
      const { manager } = await open(`stubs-${foldingStrategy}`, foldingStrategy, 900, 1_000, options, 1_000, 40);
      try {
        const messages = turns([100, 300, 300, 300, 300, 300, 300, 300, 300, 300, 300, 300, 600, 600, 600], 'User');
        const calls = Array.from({ length: 12 }, (_, i) => `x${i}`);
        messages[13]![1].push(...calls.map((id) => ({ type: 'tool_use' as const, id, name: 'look', input: {} })));
        messages.splice(14, 0, ['User', calls.map((id) => ({ type: 'tool_result' as const, toolUseId: id, content: 'ok' }))]);
        const ids = messages.map(([who, content]) => manager.addMessage(who, content));
        for (let i = 0; i < 20; i++) await manager.tick();
        manager.pinRange(ids[1]!, ids[3]!);
        const send = (limit: number) => manager.compile({ maxTokens: 30_000, reserveForResponse: 0 }, undefined, { requestOverhead: {}, requestLimitTokens: limit });
        const memories = async (limit: number) => firstWords((await send(limit)).messages).filter((w) => w === 'remember').length;
        assert.deepEqual([await memories(11_960), await memories(11_960)], [2, 2]);
      } finally {
        await manager.close();
      }
    });

    // The store was last sent under kv-unified, and its receipt is what a
    // switch back measures continuity against. A request a greedy solver sends
    // ends it, a last try's like any other; a dry or refused one leaves it.
    it(`${foldingStrategy}: a compile the last try sends supersedes a kv-unified receipt, once`, async (t) => {
      const name = `receipt-${foldingStrategy}`;
      const superseded: string[] = [];
      const warn = console.warn;
      t.mock.method(console, 'warn', (...args: unknown[]) => {
        const line = args.map(String).join(' ');
        if (line.includes('superseded a persisted kv-unified presentation receipt')) superseded.push(line);
        else warn(...args);
      });
      const budget = (maxTokens: number) => ({ maxTokens, reserveForResponse: 0 });
      const receiptHead = async () => {
        const { strategy, manager } = await open(name, 'kv-unified', 200);
        try {
          return (strategy as unknown as { kvUnifiedReceipts: { head: { sequence: number } | null } }).kvUnifiedReceipts.head?.sequence ?? null;
        } finally {
          await manager.close();
        }
      };

      const unified = await open(name, 'kv-unified', 200);
      const ids = turns([100, 300, 300, 300, 600, 600, 600], 'User').map(([who, content]) => unified.manager.addMessage(who, content));
      for (let i = 0; i < 20; i++) await unified.manager.tick();
      await unified.manager.compile(budget(3_400), undefined, { kvUnifiedImmutablePrefixHash: 'imm' });
      assert.equal(levels(unified.strategy, ids), '1111000', 'premise: the memory is sent');
      unified.strategy.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire1', layoutHash: 'layout1' });
      unified.strategy.reportKvUnifiedAccepted({ submissionId: 's1' });
      unified.manager.pinRange(ids[1]!, ids[3]!);
      await unified.manager.close();

      const unsent = await open(name, foldingStrategy, 200);
      try {
        assert.equal((await unsent.manager.compile(budget(4_100), undefined, { dryRun: true })).messages.length, 7);
        assert.equal(unsent.manager.previewContext(budget(4_100))!.fits, true);
        await assert.rejects(unsent.manager.compile(budget(3_000)), OverBudgetError);
      } finally {
        await unsent.manager.close();
      }
      assert.deepEqual([superseded.length, await receiptHead()], [0, 1], 'nothing was sent, so the receipt stands');

      const { strategy, manager } = await open(name, foldingStrategy, 200);
      try {
        const { store } = strategy as unknown as { store: { setStateJson(id: string, value: unknown): void } };
        const write = t.mock.method(store, 'setStateJson', () => { throw new Error('injected write failure'); });
        await assert.rejects(manager.compile(budget(4_100)), /injected write failure/);
        write.mock.restore();
        for (let i = 0; i < 2; i++) assert.equal((await manager.compile(budget(4_100))).messages.length, 7);
        assert.equal(superseded.length, 1);
        assert.equal(levels(strategy, ids), '1111000', 'the levels are still not saved');
      } finally {
        await manager.close();
      }
      assert.equal(await receiptHead(), null, 'a switch back starts from no receipt');
    });

    // The manager records what a binding compile sent, and a later one sends
    // thinking only where it matches that. So there is no last try for one.
    it(`${foldingStrategy}: a compile for a model that binds thinking is refused, as without the last try`, async () => {
      const { manager } = await open(`binding-${foldingStrategy}`, foldingStrategy, 200);
      try {
        const ids = turns([100, 300, 300, 300, 600, 600, 600], 'User').map(([who, content]) => manager.addMessage(who, content));
        for (let i = 0; i < 20; i++) await manager.tick();
        const budget = { maxTokens: 4_100, reserveForResponse: 0 };
        await manager.compile(budget);
        manager.pinRange(ids[1]!, ids[3]!);
        const identity = { system: 'z', tools: 'z', model: 'z', request: 'z' };
        const bind = (binds: boolean) => ({ thinkingBinding: { binds, participant: 'Claude' }, identity });
        for (const dryRun of [true, false]) {
          await assert.rejects(manager.compile(budget, undefined, { ...bind(true), dryRun }), OverBudgetError);
        }
        assert.equal(manager.previewContext(budget, undefined, { thinkingBinding: bind(true).thinkingBinding })!.fits, false);
        assert.equal((await manager.compile(budget, undefined, bind(false))).messages.length, 7);
      } finally {
        await manager.close();
      }
    });

    // Eight unanswered calls: their stubs refuse the last try too.
    it(`${foldingStrategy}: where the last try fails too, the refusal, the frontier size and a kv-unified receipt are as before it`, async () => {
      const { manager, strategy } = await open(`both-${foldingStrategy}`, foldingStrategy, 80, 100, {}, 140);
      try {
        const messages = turns([30, 40, 40, 40, 40, 40, 40], 'Claude', false);
        for (let i = 0; i < 8; i++) messages[0]![1].push({ type: 'tool_use', id: `xx${i}`, name: 'look', input: {} });
        const ids = messages.map(([who, content]) => manager.addMessage(who, content));
        for (let i = 0; i < 20; i++) await manager.tick();
        await manager.compile({ maxTokens: 460, reserveForResponse: 0 });
        manager.pinRange(ids[1]!, ids[3]!);
        const budget = { maxTokens: 9_000, reserveForResponse: 0 };
        const limit = { requestOverhead: {}, requestLimitTokens: 990 };
        const internals = strategy as unknown as { kvUnifiedReceiptSupersedePending: boolean };
        internals.kvUnifiedReceiptSupersedePending = true; // as where the store holds a receipt
        await assert.rejects(manager.compile(budget, undefined, limit), (err: unknown) => err instanceof OverBudgetError && err.actual === 597);
        assert.equal(internals.kvUnifiedReceiptSupersedePending, true, 'nothing was sent');
        const preview = manager.previewContext(budget, undefined, limit)!;
        assert.deepEqual([preview.fits, preview.finalTokens, preview.resolutions[ids[0]!]], [false, 597, 1]);
        assert.equal(manager.getHotContextSettings()?.currentFrontierTokens, 597);
      } finally {
        await manager.close();
      }
    });

    // Priced by the multiplier of 1.5 an older version left, the memory is
    // over the budget. Undoing it there would fit the plan but not the stub
    // the repair adds for the call whose result the view leaves out, and that
    // refusal, the request limit's, would stand. The retry at 1 comes first.
    it(`${foldingStrategy}: a compile the retry without a provisional calibration saves keeps the memory`, async () => {
      const options: OpenOptions = { viewFilter: (m) => !m.content.some((b) => b.type === 'tool_result') };
      const first = await open(`calibration-${foldingStrategy}`, foldingStrategy, 54, 1_000, options);
      const [opening, ...rest] = turns([100, 300, 300, 300, 600, 600, 600], 'Claude');
      first.manager.addMessage(opening![0], [...opening![1], { type: 'tool_use', id: 'xx', name: 'look', input: {} }]);
      first.manager.addMessage('User', [{ type: 'tool_result', toolUseId: 'xx', content: 'ok' }]);
      const ids = rest.map(([who, content]) => first.manager.addMessage(who, content));
      for (let i = 0; i < 20; i++) await first.manager.tick();
      await first.manager.compile({ maxTokens: 3_500, reserveForResponse: 0 });
      first.manager.pinRange(ids[0]!, ids[2]!);
      const internals = first.strategy as unknown as { calibrationStateId: string; store: { setStateJson(id: string, value: unknown): void } };
      internals.store.setStateJson(internals.calibrationStateId, { multiplier: 1.5, at: 1 });
      await first.manager.close();

      const { manager } = await open(`calibration-${foldingStrategy}`, foldingStrategy, 54, 1_000, options);
      try {
        const budget = { maxTokens: 5_736, reserveForResponse: 0 };
        const limit = { requestOverhead: {}, requestLimitTokens: 7_044 };
        const dry = await manager.compile(budget, undefined, { ...limit, dryRun: true });
        assert.ok(firstWords(dry.messages).includes('remember'));
        for (let i = 0; i < 2; i++) {
          const { messages, renderStats } = await manager.compile(budget, undefined, limit);
          assert.ok(firstWords(messages).includes('remember'), `${firstWords(messages)}`);
          assert.equal(renderStats?.calibration?.multiplier, 1);
        }
      } finally {
        await manager.close();
      }
    });

    // The recent window has grown into the second memory's messages. A select
    // first leaves out such a memory, and where that doesn't fit, sends it.
    it(`${foldingStrategy}: a compile that memories over the recent window's edge save keeps the memories`, async () => {
      const { manager } = await open(`window-${foldingStrategy}`, foldingStrategy, 200, 210);
      try {
        const ids = turns([100, 300, 300, 300, 300, 300, 300, 300, 140, 140], 'Claude').map(([who, content]) => manager.addMessage(who, content));
        for (let i = 0; i < 20; i++) await manager.tick();
        await manager.compile({ maxTokens: 2_200, reserveForResponse: 0 });
        manager.pinRange(ids[1]!, ids[3]!);
        await manager.updateHotContextSettings({ tailTokens: 850 });
        for (let i = 0; i < 2; i++) {
          const sent = firstWords((await manager.compile({ maxTokens: 3_550, reserveForResponse: 0 })).messages);
          assert.equal(sent.filter((w) => w === 'remember').length, 2, `${sent}`);
        }
      } finally {
        await manager.close();
      }
    });
  }

  // The second memory stands for message 7, which the recent window sends raw.
  it('flat-profile: a compile the last try sends with a message twice is reported like any other', async () => {
    const { strategy, manager } = await open('twice', 'flat-profile', 200, 210);
    try {
      const ids = turns([100, 300, 300, 300, 100, 300, 300, 300, 140, 140], 'Claude').map(([who, content]) => manager.addMessage(who, content));
      for (let i = 0; i < 20; i++) await manager.tick();
      manager.pinRange(ids[1]!, ids[3]!);
      await manager.updateHotContextSettings({ tailTokens: 850 });
      const { messages } = await manager.compile({ maxTokens: 2_900, reserveForResponse: 0 });
      assert.deepEqual(firstWords(messages).filter((w) => w !== 'What'), ['M0', 'M1', 'M2', 'M3', 'remember', 'M7', 'M8', 'M9']);
      assert.equal(strategy.getStats().acrossFallbacks, 1);
    } finally {
      await manager.close();
    }
  });

  it('flat-profile: a preview a listener makes in the middle of the last try is still a dry run', async (t) => {
    const { manager } = await open('listener', 'flat-profile', 200);
    try {
      const ids = turns([100, 300, 300, 300, 600, 600, 600], 'User').map(([who, content]) => manager.addMessage(who, content));
      for (let i = 0; i < 20; i++) await manager.tick();
      const budget = { maxTokens: 4_100, reserveForResponse: 0 };
      await manager.compile(budget);
      manager.pinRange(ids[1]!, ids[3]!);
      let reports = 0;
      const previewed: unknown[] = [];
      t.mock.method(phaseChannel, 'report', (label: string) => {
        // The second report is the last try's.
        if (label !== 'context-build' || ++reports !== 2) return;
        previewed.push(manager.previewContext({ maxTokens: 9_000, reserveForResponse: 0 }, undefined, { render: true })!.stats?.planVsActual?.dryRun);
      });
      const { messages, renderStats } = await manager.compile(budget);
      assert.deepEqual([previewed, messages.length, renderStats?.planVsActual?.dryRun], [[true], 7, undefined]);
    } finally {
      await manager.close();
    }
  });

  // The estimate the strategy keeps is the last saved compile's, so what the
  // provider reports for a request the last try made is no sample for it.
  it('oldest-first: the usage of a compile sent without a costly fold does not move the calibration', async () => {
    const { manager, strategy } = await open('usage', 'oldest-first', 200);
    try {
      const ids = turns([100, 300, 300, 300, 600, 600, 600], 'User').map(([who, content]) => manager.addMessage(who, content));
      for (let i = 0; i < 20; i++) await manager.tick();
      await manager.compile({ maxTokens: 4_100, reserveForResponse: 0 }); // its usage is never reported
      manager.pinRange(ids[1]!, ids[3]!);
      const { renderStats } = await manager.compile({ maxTokens: 4_100, reserveForResponse: 0 });
      strategy.reportRealInputTokens(Math.round(renderStats!.total.tokens * 1.4), {});
      await manager.compile({ maxTokens: 6_000, reserveForResponse: 0 });
      assert.equal(manager.getRenderStats()?.calibration?.multiplier, 1);
    } finally {
      await manager.close();
    }
  });

  // The stub of the call whose result the view leaves out refuses a layout
  // both before the last try and in it. Neither is what the markers of the
  // request sent, or of the one after it, are placed by: that is the last
  // request saved.
  it('oldest-first: a compile sent after its stub was refused places its markers by the last request saved', async () => {
    const { manager } = await open('markers', 'oldest-first', 200, 1_000, { viewFilter: (m) => !m.content.some((b) => b.type === 'tool_result') });
    try {
      const ids: string[] = [];
      for (const [i, [who, content]] of turns([300, 300, 300, 300, 100, 300, 300, 300, 100, 300, 300, 300, 600, 600, 600], 'User').entries()) {
        ids.push(manager.addMessage(who, i === 13 ? [...content, { type: 'tool_use', id: 'xx', name: 'look', input: {} }] : content));
        if (i === 13) manager.addMessage('User', [{ type: 'tool_result', toolUseId: 'xx', content: 'ok' }]);
      }
      for (let i = 0; i < 20; i++) await manager.tick();
      manager.pinRange(ids[1]!, ids[3]!);
      const send = async (limit?: number) => (await manager.compile({ maxTokens: 9_000, reserveForResponse: 0 }, undefined,
        limit === undefined ? undefined : { requestOverhead: {}, requestLimitTokens: limit })).messages;
      const marked = (messages: ReadonlyArray<{ cacheBreakpoint?: boolean }>) => messages.flatMap((m, i) => (m.cacheBreakpoint ? [i] : []));
      await send();
      const saved = await send();
      const sent = await send(10_175);
      assert.notDeepEqual(firstWords(sent), firstWords(saved), 'premise: other folds are sent');
      const same = sent.findIndex((m, i) => JSON.stringify(m.content) !== JSON.stringify(saved[i]?.content));
      assert.deepEqual(marked(sent), [same - 1, sent.length - 1], 'where the two part, and the end');
      assert.deepEqual(await send(10_175), sent);
      assert.deepEqual(await send(), saved);
    } finally {
      await manager.close();
    }
  });
});
