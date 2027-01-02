/**
 * Where each result of one message's calls is its own message, a compile whose
 * recent window starts on a later one is sent from the calls on, and leaves
 * the store as the refusal it replaces does (#565).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, KnowledgeStrategy, phaseChannel } from '../src/index.js';
import { FOLDING_MODES } from './_harness/folding-modes.js';

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const call = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'read', input: { id } });
const answer = (id: string, words = 100): string => `answer ${id} ` + 'word '.repeat(words);
const result = (id: string, words = 100): ContentBlock => ({ type: 'tool_result', toolUseId: id, content: answer(id, words) });
const IDS = ['a', 'b', 'c', 'd'];
const MEMORY = 'A memory of earlier work. ' + 'remembered '.repeat(12);

class Exposed extends AutobiographicalStrategy {
  recentStart(store: unknown): number { return this.getRecentWindowStart(store as never); }
  estimates(store: unknown): number[] { return this.postStripEstimates(store as never); }
  setWindow(tokens: number): void { this.config.recentWindowTokens = tokens; }
  covered(): string[] { return this.summaries.flatMap((s) => (s.level === 1 ? s.sourceIds : [])); }
  /** The messages a summary stands for. */
  under(id: string): string[] {
    const { level, sourceIds } = this.summaries.find((s) => s.id === id)!;
    return level === 1 ? sourceIds : sourceIds.flatMap((source) => this.under(source));
  }
  queued(): number { return this.compressionQueue.length; }
  rebuild(store: unknown): void { this.rebuildChunks(store as never); }
  /** What a later compile or tick reads: the summaries, the chunks, the queues and the saved levels. */
  kept(): unknown {
    return structuredClone({
      summaries: this.summaries.map(({ created: _, ...s }) => s), records: this.chunkRecords, chunks: this.compressionQueue,
      merges: this.mergeQueue, levels: [...this.resolutions],
    });
  }
}
/** As before #565's fix: the first refusal stands. */
class Refusing extends Exposed {
  protected override selectFromCall(): undefined { return undefined; }
}

interface Opened { manager: ContextManager; strategy: Exposed; store: unknown }
const CONFIG = {
  compressionModel: 'any', autoTickOnNewMessage: false, headWindowTokens: 0, recentWindowTokens: 100_000, targetChunkTokens: 50,
  minChunkCharsForLLM: 0, l1HoldbackChunks: 0,
};

async function openAt(path: string, config: Record<string, unknown>, Strategy: new (config: never) => AutobiographicalStrategy = Exposed): Promise<Opened> {
  const strategy = new Strategy({ ...CONFIG, ...config } as never) as Exposed;
  const membrane = { complete: async () => ({ stopReason: 'end_turn', content: [text(MEMORY)] }) };
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  manager.setToolDefinitions([{ name: 'read', description: 'Reads.', inputSchema: { type: 'object', properties: {} } }] as never);
  return { manager, strategy, store: (manager as unknown as { strategyMessageView(): unknown }).strategyMessageView() };
}

async function inDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-result-edge-'));
  try { await body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const open = (config: Record<string, unknown>, body: (opened: Opened) => Promise<void>, Strategy?: new (config: never) => AutobiographicalStrategy): Promise<void> =>
  inDir(async (dir) => {
    const opened = await openAt(join(dir, 'store'), config, Strategy);
    try { await body(opened); } finally { opened.manager.close(); }
  });

const compile = (manager: ContextManager, maxTokens = 500_000) => manager.compile({ maxTokens, reserveForResponse: 0 });

/** What one compile sends: the calls, and each result's text by its call's id. */
async function sent(manager: ContextManager, maxTokens?: number) {
  const blocks = (await compile(manager, maxTokens)).messages.flatMap((m) => m.content);
  const answers = blocks.flatMap((b) => (b.type === 'tool_result' ? [[b.toolUseId, b.content] as const] : []));
  assert.equal(new Set(answers.map(([id]) => id)).size, answers.length, 'one result per call');
  return { calls: blocks.flatMap((b) => (b.type === 'tool_use' ? [b.id] : [])), results: Object.fromEntries(answers) };
}
const whole = (ids: string[]) => ({ calls: ids, results: Object.fromEntries(ids.map((id) => [id, answer(id)])) });
const sum = (tokens: number[]): number => tokens.reduce((a, b) => a + b, 0);
const addRound = (manager: ContextManager): string[] => {
  manager.addMessage('Claude', IDS.map(call));
  return IDS.map((id) => manager.addMessage('User', [result(id)]));
};
const refused = (adaptive: unknown) => ({ name: adaptive ? 'OverBudgetError' : 'UncoveredDropError' });
const SENDING = FOLDING_MODES.filter(([mode]) => mode !== 'kv-unified');

for (const [mode, config] of SENDING) {
  describe(`results stored one to a message (${mode})`, () => {
    it('a compile whose window starts on any of them sends every result', async () => {
      await open(config, async ({ manager, strategy, store }) => {
        manager.addMessage('User', [text('read these files')]);
        addRound(manager);
        const tokens = strategy.estimates(store);
        for (const [i, id] of IDS.entries()) {
          strategy.setWindow(sum(tokens.slice(2 + i)));
          assert.deepEqual(await sent(manager), whole(IDS), `window starts on the result of ${id}`);
        }
      });
    });

    it('so does one whose window a hold on the last result starts', async () => {
      await open({ ...config, recentWindowTokens: 0 }, async ({ manager, strategy, store }) => {
        for (let i = 0; i < 6; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text('word '.repeat(30))]);
        const results = addRound(manager);
        for (let i = 0; i < 4; i++) manager.addMessage(i % 2 ? 'User' : 'Claude', [text('word '.repeat(30))]);
        manager.holdCompression([results.at(-1)!]);
        assert.equal(strategy.recentStart(store), 9, 'premise: the window starts on the third result');
        assert.deepEqual(await sent(manager), whole(IDS));
      });
    });

    it('a chunk that closed among them goes out raw, without its summary', async () => {
      await open(config, async ({ manager, strategy, store }) => {
        for (let i = 0; i < 2; i++) manager.addMessage('User', [text('read these files')]);
        const results = addRound(manager);
        strategy.setWindow(sum(strategy.estimates(store).slice(5)));
        await compile(manager);
        while (strategy.queued() > 0) await manager.tick();
        assert.deepEqual(strategy.covered().slice(-1), [results[0]], 'premise: a summary covers the calls and the first result');
        const { messages } = await compile(manager);
        assert.ok(!JSON.stringify(messages).includes(MEMORY));
        assert.deepEqual(await sent(manager), whole(IDS));
      });
    });

    it('calls stored one to a message are refused as before, not sent with stubs', async () => {
      await open(config, async ({ manager, strategy, store }) => {
        for (const id of IDS) manager.addMessage('Claude', [call(id)]);
        for (const id of IDS) manager.addMessage('User', [result(id)]);
        strategy.setWindow(sum(strategy.estimates(store).slice(6)));
        await assert.rejects(compile(manager), refused(config.adaptiveResolution));
      });
    });
  });
}

/** Every message from the calls the window's first result answers on is sent whole, and is in no summary sent. */
function assertWindowRaw({ strategy, store }: Opened, { provenance }: Awaited<ReturnType<typeof compile>>): void {
  const messages = (store as { getAll(): { id: string; content: ContentBlock[] }[] }).getAll();
  const has = (at: number, type: string): boolean => messages[at].content.some((b) => b.type === type);
  let start = strategy.recentStart(store);
  assert.ok(has(start, 'tool_result'), 'premise: the window starts on a result');
  while (!has(start, 'tool_use')) start--;
  // A newest call still without results is left out of every compile.
  const end = has(messages.length - 1, 'tool_use') ? -1 : undefined;
  const sources = provenance!.messages;
  const raw = new Set(sources.flatMap((s) => (s.kind === 'raw' ? s.bodies.filter((b) => b.complete).map((b) => b.messageId) : [])));
  const folded = new Set(sources.flatMap((s) => (s.kind === 'summary' ? s.summaries.flatMap(({ id }) => strategy.under(id)) : [])));
  const window = messages.slice(start, end).map((m) => m.id);
  assert.deepEqual(window.filter((id) => !raw.has(id)), [], 'sent whole');
  assert.deepEqual(window.filter((id) => folded.has(id)), [], 'in no summary sent');
}

/** Words of text, or a round: the words beside the calls, then each result's; a list of results is stored in one message. */
type Step = number | [words: number, ...results: number[]] | [words: number, results: number[]] | 'reset' | 'pin' | 'hold' | 'release' | 'reopen';
/** After the first reset, one compile has room only with a summary over part of its moved window, so it stays refused. */
const HISTORY: Step[] = [
  [8, 25, 33], [2, 12, 29, 49, 43, 45], 'reset', [3, 20, 22, 24, 21, 23, 20], [11, 30, 47, 31], [1, 42, 27, 11], 'reopen', [12, 21, 43], 'pin', 42, 48, 'pin', 42,
  'reset', [11, [12, 18, 15, 24, 23]], [1, [20, 30, 30, 16, 36]], 31, 49, 26, [4, 60, 35, 50], 'hold', [6, 30, 44, 28], 20, 'release', 'reopen', 60, 35,
];

for (const [mode, config] of FOLDING_MODES) {
  it(`with resets, pins, a hold and reopens, the store is the one the refusals leave, and nothing more is refused (${mode})`, () => inDir(async (dir) => {
    const settings = { headWindowTokens: 150, recentWindowTokens: 300, targetChunkTokens: 200, summaryTargetTokens: 60, mergeThreshold: 2, ...config };
    const reopen = () => Promise.all([openAt(join(dir, 'before'), settings, Refusing), openAt(join(dir, 'now'), settings)]);
    let both = await reopen();
    let id = 0;
    let rescued = 0;
    const words = (n: number): string => Array.from({ length: n }, (_, i) => `m${id}.${i}`).join(' ');
    const turn = async (act: (manager: ContextManager) => unknown): Promise<void> => {
      const outcomes = [];
      const previews: unknown[] = [];
      for (const { manager, strategy } of both) {
        await act(manager);
        const preview = config.adaptiveResolution ? manager.previewContext({ maxTokens: 1_000, reserveForResponse: 0 }) : undefined;
        previews.push(preview);
        outcomes.push(await compile(manager, 1_000).catch(() => undefined));
        if (preview) assert.equal(preview.fits, outcomes.at(-1) !== undefined, 'the preview says whether the compile is sent');
        const stats = manager.getRenderStats();
        assert.equal(stats?.planVsActual?.dryRun, undefined);
      }
      const [before, now] = outcomes;
      if (before) assert.deepEqual(now?.messages, before.messages);
      else if (now) {
        rescued++;
        assertWindowRaw(both[1], now);
      }
      if (before || !now) assert.deepEqual(previews[1], previews[0]);
      for (let ticks = 0; ticks < 2; ticks++) {
        assert.deepEqual(both[1].strategy.kept(), both[0].strategy.kept());
        for (const { manager } of both) await manager.tick();
      }
    };
    try {
      for (const step of HISTORY) {
        const newest = (manager: ContextManager): string => manager.getAllMessages().at(-1)!.id;
        if (step === 'reopen') {
          for (const { manager } of both) manager.close();
          both = await reopen();
        } else if (step === 'reset') await turn((manager) => manager.resetHeadWindow('A new topic.'));
        else if (step === 'pin') await turn((manager) => manager.pinRange(newest(manager), newest(manager)));
        else if (step === 'hold') await turn((manager) => manager.holdCompression([newest(manager)]));
        else if (step === 'release') await turn((manager) => manager.releaseCompression(manager.getCompressionHolds()));
        else if (typeof step === 'number') {
          const said = words(step);
          await turn((manager) => manager.addMessage('User', [text(said)]));
          id++;
        } else {
          const [beside, ...rest] = step;
          const results = rest.flat().map((n) => ({ type: 'tool_result', toolUseId: `r${id++}`, content: words(n) }) as const);
          const calls = [text(words(beside)), ...results.map((r) => call(r.toolUseId))];
          await turn((manager) => manager.addMessage('Claude', calls));
          for (const content of Array.isArray(rest[0]) ? [results] : results.map((r) => [r])) await turn((manager) => manager.addMessage('User', content));
        }
      }
      assert.ok(both[0].strategy.kept() !== undefined && both[0].strategy.covered().length > 0, 'premise: history is summarized');
      if (mode === 'kv-unified') assert.equal(rescued, 0);
      else assert.ok(rescued > 0, 'premise: compiles refused before are sent');
    } finally {
      for (const { manager } of both) manager.close();
    }
  }));
}

it('a compile that has room only with a summary over results it sends raw stays refused', async () => {
  await open({}, async ({ manager, strategy, store }) => {
    for (let i = 0; i < 2; i++) manager.addMessage('User', [text('word '.repeat(1_000))]);
    addRound(manager);
    strategy.setWindow(sum(strategy.estimates(store).slice(5)));
    await compile(manager).catch(() => undefined);
    strategy.rebuild(store);
    while (strategy.queued() > 0) await manager.tick();
    assert.ok(strategy.covered().length > 0);
    await assert.rejects(compile(manager, 1_200), refused(false));
    assert.deepEqual(await sent(manager), whole(IDS));
  });
});

it('a preview says what the compile does, and the stats and the calibration are the request\'s own', async () => {
  await open({ adaptiveResolution: true }, async ({ manager, strategy, store }) => {
    manager.addMessage('User', [text('read these files')]);
    const first = (await compile(manager)).renderStats!.total.tokens;
    addRound(manager);
    strategy.setWindow(sum(strategy.estimates(store).slice(4)));
    assert.equal(manager.previewContext({ maxTokens: 500_000, reserveForResponse: 0 })!.fits, true);
    const { renderStats } = await compile(manager);
    assert.equal(renderStats!.tail.messages, 5);
    assert.deepEqual(manager.getRenderStats(), renderStats);
    const before = (store as { getTokenCalibration(): number }).getTokenCalibration();
    // A sample against the estimate the first compile left would take this.
    strategy.reportRealInputTokens(Math.ceil(first * 1.3));
    assert.equal((store as { getTokenCalibration(): number }).getTokenCalibration(), before);
  });
});

it('where a listener previews in the middle of the select made again, the compile stays refused', async () => {
  await open({ adaptiveResolution: true }, async ({ manager, strategy, store }) => {
    manager.addMessage('User', [text('read these files')]);
    addRound(manager);
    strategy.setWindow(sum(strategy.estimates(store).slice(4)));
    const report = phaseChannel.report;
    const compileWith = async (at: number): Promise<unknown> => {
      let builds = 0;
      phaseChannel.report = (phase) => {
        if (phase === 'context-build' && ++builds === at) manager.previewContext({ maxTokens: 500_000, reserveForResponse: 0 });
      };
      try { return await sent(manager); } finally { phaseChannel.report = report; }
    };
    assert.deepEqual(await compileWith(1), whole(IDS), 'a preview in the first select changes nothing');
    await assert.rejects(compileWith(2), refused(true));
    assert.deepEqual(await sent(manager), whole(IDS));
  });
});

it('a call message stored in parts goes out whole with its results', async () => {
  await open({ adaptiveResolution: true }, async ({ manager, strategy, store }) => {
    manager.addMessage('Claude', [...IDS.map(call), text('A sentence of the note, in plain words. '.repeat(35))]);
    const parts = manager.getAllMessages().length;
    assert.ok(parts > 1, 'premise: the calls are stored in parts');
    for (const id of IDS) manager.addMessage('User', [result(id)]);
    strategy.setWindow(sum(strategy.estimates(store).slice(parts + 2)));
    assert.deepEqual(await sent(manager), whole(IDS));
  });
});

it('a preview right after a reopen sees the window at the learned multiplier, as the compile does', () => inDir(async (dir) => {
  const path = join(dir, 'store');
  let { manager, strategy, store } = await openAt(path, { adaptiveResolution: true });
  manager.addMessage('User', [text('read these files')]);
  addRound(manager);
  manager.addMessage('Claude', [text('word '.repeat(100))]);
  strategy.reportRealInputTokens(Math.ceil((await compile(manager)).renderStats!.total.tokens * 1.5));
  await compile(manager);
  const tokens = strategy.estimates(store);
  let rescued = 0;
  for (let window = tokens.at(-1)!; window < sum(tokens); window += 20) {
    manager.close();
    ({ manager, strategy, store } = await openAt(path, { adaptiveResolution: true, recentWindowTokens: window }));
    const { fits } = manager.previewContext({ maxTokens: 500_000, reserveForResponse: 0 })!;
    assert.ok(await compile(manager).then(() => true, () => false));
    assert.ok(fits, `window ${window}`);
    if (strategy.recentStart(store) > 2) rescued++;
  }
  assert.ok(rescued > 0);
  manager.close();
}));

it('under kv-unified and in KnowledgeStrategy the compile is refused as before', async () => {
  const kvUnified = FOLDING_MODES.find(([mode]) => mode === 'kv-unified')![1];
  for (const [config, Strategy] of [[kvUnified, Exposed], [{}, KnowledgeStrategy]] as const) {
    await open({ ...config, recentWindowTokens: 250 }, async ({ manager }) => {
      manager.addMessage('User', [text('read these files')]);
      addRound(manager);
      await assert.rejects(compile(manager), refused(config === kvUnified));
    }, Strategy);
  }
});
