import { describe, it } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager, AutobiographicalStrategy, KnowledgeStrategy } from '../src/index.js';
import type { StoredMessage, SummaryEntry } from '../src/types/index.js';
import type { StrategyContext } from '../src/types/strategy.js';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';
import { FOLDING_MODES } from './_harness/folding-modes.js';

const ROOT = './test-removed-messages';
let counter = 0;
const freshPath = (): string => `${ROOT}-${process.pid}-${counter++}`;
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const body = (marker: string): string => `${marker} ${'word '.repeat(18)}`.slice(0, 110);
const context = (manager: ContextManager): StrategyContext =>
  (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();
const MARKER = 'You will soon form a new memory';

class Probe extends AutobiographicalStrategy {
  headStart(ctx: StrategyContext): number {
    return this.getHeadWindowStartIndex(ctx.messageStore);
  }
  all(): SummaryEntry[] {
    return this.summaries;
  }
  labelOrder(ctx: StrategyContext): SummaryEntry[] {
    return this.sortSummariesChronologically(this.summaries, ctx.messageStore.getAll());
  }
  mergeAt(threshold: number): void {
    (this.config as { mergeThreshold: number }).mergeThreshold = threshold;
    this.checkMergeThreshold();
  }
  write(entry: SummaryEntry): void {
    this.pushSummary(entry);
  }
  onPrepare: ((request: NormalizedRequest) => void) | undefined;
  protected override prepareCompressionRequest(request: NormalizedRequest) {
    this.onPrepare?.(request);
    return super.prepareCompressionRequest(request);
  }
}

async function chunked(
  count: number,
  onCall: (call: number, ids: string[], manager: ContextManager, request: string) =>
    string | Error | { stopReason: string; content: ContentBlock[] } | void,
  extra: Record<string, unknown> = {},
  config: Record<string, unknown> = {},
): Promise<{ manager: ContextManager; strategy: Probe; ids: string[]; requests: string[]; path: string }> {
  const ids: string[] = [];
  const requests: string[] = [];
  let manager!: ContextManager;
  const membrane = {
    complete: async (req: unknown) => {
      requests.push(JSON.stringify(req));
      const answer = onCall(requests.length, ids, manager, requests[requests.length - 1]!);
      if (answer instanceof Error) throw answer;
      if (answer && typeof answer === 'object') return answer;
      return { stopReason: 'end_turn', content: [{ type: 'text', text: answer ?? `MEM[${requests.length}]` }] };
    },
  };
  const strategy = new Probe({
    compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, ...config,
  } as never);
  const path = freshPath();
  manager = await ContextManager.open({ path, strategy, membrane: membrane as never, ...extra } as never);
  for (let i = 0; i < count; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
  return { manager, strategy, ids, requests, path };
}

function summarized(request: string): string[] {
  const at = request.indexOf(MARKER);
  return [...(at >= 0 ? request.slice(at) : '').matchAll(/\bM(\d+)\b/g)].map((m) => `M${m[1]}`);
}
const named = (ids: string[], sourceIds: readonly string[]): string[] => sourceIds.map((id) => `M${ids.indexOf(id)}`);
const carries = (request: string, name: string): boolean => new RegExp(`\\b${name}\\b`).test(request);

async function tickUntil(manager: ContextManager, done: () => boolean): Promise<void> {
  for (let i = 0; i < 30 && !done(); i++) await manager.tick();
}

async function logged(run: () => Promise<void>): Promise<{ warnings: string[]; errors: string[] }> {
  const warnings: string[] = [];
  const errors: string[] = [];
  const { warn, error } = console;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    await run();
  } finally {
    console.warn = warn;
    console.error = error;
  }
  return { warnings, errors };
}

describe('removed messages (#321)', () => {
  it('a message removed while its chunk waits is not in its request, nor a source of its summary', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
      if (call === 1) manager.removeMessage(ids[4]! as never);
    });
    try {
      await tickUntil(manager, () => requests.length >= 2);
      assert.deepStrictEqual(summarized(requests[0]!), ['M0', 'M1', 'M2', 'M3']);
      assert.ok(!carries(requests[1]!, 'M4'), 'the second request carries M4');
      assert.strictEqual(summarized(requests[1]!)[0], 'M5');
      const second = strategy.all()[1]!;
      assert.deepStrictEqual(named(ids, second.sourceIds), ['M5', 'M6', 'M7']);
      assert.deepStrictEqual(named(ids, [second.sourceRange.first, second.sourceRange.last]), ['M5', 'M7']);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('the answer to a request sent before a message was removed is kept, as a summary written before the removal is', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
      if (call === 1) manager.removeMessage(ids[1]! as never);
    });
    try {
      await tickUntil(manager, () => requests.length >= 2);
      assert.deepStrictEqual(summarized(requests[0]!), ['M0', 'M1', 'M2', 'M3']);
      const first = strategy.all().filter((s) => s.sourceIds.includes(ids[0]!));
      assert.strictEqual(first.length, 1, `${first.length} summaries name M0`);
      assert.strictEqual(first[0]!.content, 'MEM[1]');
      assert.deepStrictEqual(named(ids, first[0]!.sourceIds), ['M0', 'M1', 'M2', 'M3']);
      assert.ok(!summarized(requests[1]!).includes('M0'), `the second request summarizes ${summarized(requests[1]!)}`);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a chunk left too thin for a model call by a removal gets a summary written without one', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, () => undefined, {}, { minChunkCharsForLLM: 300 });
    try {
      manager.removeMessage(ids[1]! as never);
      await tickUntil(manager, () => strategy.all().some((s) => s.sourceIds.includes(ids[0]!)));
      assert.strictEqual(requests.length, 0, 'the thin chunk was sent');
      const first = strategy.all().find((s) => s.sourceIds.includes(ids[0]!))!;
      assert.deepStrictEqual(named(ids, first.sourceIds), ['M0', 'M2', 'M3']);
      assert.ok(first.content.includes('3 messages'), first.content);
      await tickUntil(manager, () => requests.length > 0);
      assert.deepStrictEqual(summarized(requests[0]!), ['M4', 'M5', 'M6', 'M7'], 'premise: a whole chunk is not too thin');
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a message removed during one of its chunk\'s requests is in none of the chunk\'s later requests', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
      if (call === 1) {
        manager.removeMessage(ids[1]! as never);
        return '';
      }
    });
    try {
      await tickUntil(manager, () => strategy.all().some((s) => s.sourceIds.includes(ids[0]!)));
      assert.deepStrictEqual(summarized(requests[0]!), ['M0', 'M1', 'M2', 'M3']);
      for (const [i, request] of requests.entries()) {
        if (i > 0) assert.ok(!carries(request, 'M1'), `request ${i + 1} carries M1`);
      }
      const first = strategy.all().find((s) => s.sourceIds.includes(ids[0]!))!;
      assert.deepStrictEqual(named(ids, first.sourceIds), ['M0', 'M2', 'M3']);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  const attempts = (logPath: string): string[] => existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { event?: string }).event ?? '')
    : [];

  for (const left of ['a system change in the head', 'a message of thinking alone in the chunk', 'a message of empty text in the chunk'] as const) {
    it(`a message its request left out, ${left}, removed during one of the chunk\'s requests discards nothing`, async () => {
      const logPath = `${freshPath()}-calls.jsonl`;
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
      const at = left === 'a system change in the head' ? 0 : 2;
      const emptied: [string, ContentBlock[]] = left === 'a system change in the head'
        ? ['Harness', [{ type: 'system_change', addSystem: ['Use metric units.'] } as unknown as ContentBlock]]
        : left === 'a message of thinking alone in the chunk'
          ? ['assistant', [{ type: 'thinking', thinking: 'a thought', signature: 'signature' } as unknown as ContentBlock]]
          : ['assistant', text(' ')];
      const { manager, strategy, ids, requests, path } = await chunked(0, (call, ids, manager) => {
        if (call === 1) {
          manager.removeMessage(ids[at]! as never);
          return '';
        }
      });
      try {
        for (let i = 0; i < 12; i++) ids.push(i === at ? manager.addMessage(...emptied) : manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
        const first = ids[at === 0 ? 1 : 0]!;
        await manager.tick();
        assert.ok(requests.length >= 2 && summarized(requests[0]!).join(',') === summarized(requests[1]!).join(','),
          'the empty answer sent the chunk\'s next rung in the same tick');
        assert.strictEqual(strategy.all().find((s) => s.sourceIds.includes(first))?.content, 'MEM[2]', 'the next rung\'s answer was written');
        const events = attempts(logPath);
        assert.ok(events.filter((event) => event === 'compression:attempt').length >= 2, `premise: both attempts logged; logged: ${events.join(', ')}`);
        assert.ok(!events.includes('compression:removed-message-discarded'), `logged: ${events.join(', ')}`);
      } finally {
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
        await manager.close();
        rmSync(path, { recursive: true, force: true });
        rmSync(logPath, { force: true });
      }
    });
  }

  for (const rung of ['source-only-final', 'a split piece'] as const) {
    it(`a message of thinking alone in the chunk, removed during the chunk's first request, leaves ${rung} to go out and be kept`, async () => {
      const logPath = `${freshPath()}-calls.jsonl`;
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
      const refused = { stopReason: 'refusal', content: [] as ContentBlock[] };
      const { manager, strategy, ids, requests, path } = await chunked(0, (call, ids, manager, request) => {
        if (call === 1) {
          manager.removeMessage(ids[2]! as never);
          return refused;
        }
        if (rung === 'a split piece' && summarized(request).length > 1) return refused;
        return `KEPT[${call}]`;
      }, {}, {
        headWindowTokens: 60, compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true,
        compressionSplitFallback: rung === 'a split piece',
      });
      try {
        for (let i = 0; i < 12; i++) {
          ids.push(i === 2
            ? manager.addMessage('assistant', [{ type: 'thinking', thinking: 'a thought', signature: 'signature' } as unknown as ContentBlock])
            : manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
        }
        await manager.tick();
        assert.ok(['M1', 'M3'].every((name) => summarized(requests[0]!).includes(name)), `premise: the first chunk holds M1 to M3, M2 entering it empty: ${summarized(requests[0]!)}`);
        const written = strategy.all().find((s) => s.sourceIds.includes(ids[1]!));
        const calls = [...(written?.content ?? '').matchAll(/KEPT\[(\d+)\]/g)].map((match) => Number(match[1]));
        assert.ok(calls.length > 0, `written from ${written?.content}; requests: ${requests.length}`);
        for (const call of calls) {
          const request = requests[call - 1]!;
          if (rung === 'source-only-final') {
            assert.ok(carries(requests[0]!, 'M0') && !carries(request, 'M0') && summarized(request).join(',') === summarized(requests[0]!).join(','),
              `request ${call} is source-only-final: the chunk without the head`);
          } else {
            assert.ok(summarized(request).length <= 1 && summarized(request).length < summarized(requests[0]!).length, `request ${call} is a split piece`);
          }
        }
        const events = attempts(logPath);
        assert.ok(!events.includes('compression:removed-message-discarded'), `logged: ${events.join(', ')}`);
      } finally {
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
        await manager.close();
        rmSync(path, { recursive: true, force: true });
        rmSync(logPath, { force: true });
      }
    });
  }

  it('a tool result whose call was removed before its chunk formed, removed during the chunk\'s first request, discards nothing', async () => {
    const logPath = `${freshPath()}-calls.jsonl`;
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
    const { manager, strategy, ids, requests, path } = await chunked(0, (call, ids, manager) => {
      if (call === 1) {
        manager.removeMessage(ids[1]! as never);
        return '';
      }
    });
    try {
      manager.setToolDefinitions([{ name: 'get_weather', description: 'Weather.', inputSchema: { type: 'object', properties: { city: { type: 'string' } } } }]);
      ids.push(manager.addMessage('assistant', [{ type: 'tool_use', id: 't1', name: 'get_weather', input: { city: 'Oslo' } } as unknown as ContentBlock]));
      ids.push(manager.addMessage('user', [{ type: 'tool_result', toolUseId: 't1', content: 'Sunny.' } as unknown as ContentBlock]));
      for (let i = 2; i < 12; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
      manager.removeMessage(ids[0]! as never);
      await tickUntil(manager, () => requests.length > 0);
      assert.ok(summarized(requests[0]!).includes('M2') && !requests[0]!.includes('Sunny.') && !requests[0]!.includes('"tool_result"'),
        'premise: the first request was the chunk holding the result, and sent none of it');
      assert.ok(requests.length >= 2 && summarized(requests[0]!).join(',') === summarized(requests[1]!).join(','),
        'the empty answer sent the chunk\'s next rung in the same tick');
      assert.strictEqual(strategy.all().find((s) => s.sourceIds.includes(ids[2]!))?.content, 'MEM[2]', 'the next rung\'s answer was written');
      const events = attempts(logPath);
      assert.ok(events.filter((event) => event === 'compression:attempt').length >= 2, `premise: both attempts logged; logged: ${events.join(', ')}`);
      assert.ok(!events.includes('compression:removed-message-discarded'), `logged: ${events.join(', ')}`);
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
      await manager.close();
      rmSync(path, { recursive: true, force: true });
      rmSync(logPath, { force: true });
    }
  });

  for (const kept of ['a tool result whose call is in its chunk', 'a message of text and a tool result whose call was removed'] as const) {
    it(`${kept}, removed during the chunk's first request, is in no later request`, async () => {
      const logPath = `${freshPath()}-calls.jsonl`;
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
      const { manager, strategy, ids, requests, path } = await chunked(0, (call, ids, manager) => {
        if (call === 1) {
          manager.removeMessage(ids[1]! as never);
          return '';
        }
      });
      try {
        manager.setToolDefinitions([{ name: 'get_weather', description: 'Weather.', inputSchema: { type: 'object', properties: { city: { type: 'string' } } } }]);
        ids.push(manager.addMessage('assistant', [{ type: 'tool_use', id: 't1', name: 'get_weather', input: { city: 'Oslo' } } as unknown as ContentBlock]));
        ids.push(manager.addMessage('user', kept === 'a tool result whose call is in its chunk'
          ? [{ type: 'tool_result', toolUseId: 't1', content: 'Sunny.' } as unknown as ContentBlock]
          : [{ type: 'tool_result', toolUseId: 't1', content: 'Sunny.' } as unknown as ContentBlock, ...text('Sunny, said the result.')]));
        for (let i = 2; i < 12; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
        if (kept !== 'a tool result whose call is in its chunk') manager.removeMessage(ids[0]! as never);
        await tickUntil(manager, () => strategy.all().some((s) => s.sourceIds.includes(ids[2]!)));
        assert.ok(summarized(requests[0]!).includes('M2') && requests[0]!.includes('Sunny'), 'premise: the first request sent the result\'s message');
        for (const [i, request] of requests.entries()) {
          if (i > 0) assert.ok(!request.includes('Sunny'), `request ${i + 1} carries the removed message`);
        }
        assert.ok(attempts(logPath).includes('compression:removed-message-discarded'), 'the discard is logged');
      } finally {
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
        await manager.close();
        rmSync(path, { recursive: true, force: true });
        rmSync(logPath, { force: true });
      }
    });
  }

  it('a message removed while the transport rejects a request\'s reasoning is not in the retry without it', async () => {
    const rejected = Object.assign(new Error('400: thinking blocks cannot be modified'),
      { type: 'invalid_request', retryable: false, httpStatus: 400 });
    const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
      if (call !== 2) return;
      manager.removeMessage(ids[5]! as never);
      return rejected;
    });
    try {
      await tickUntil(manager, () => strategy.all().length >= 1);
      strategy.all()[0]!.responseContent = [
        { type: 'thinking', thinking: 'carried reasoning', signature: 'signature' } as never,
        { type: 'text', text: 'MEM[1]' },
      ];
      await tickUntil(manager, () => strategy.all().some((s) => s.sourceIds.includes(ids[4]!)));
      assert.ok(requests[1]!.includes('carried reasoning'), 'premise: the second chunk\'s request carried reasoning');
      assert.deepStrictEqual(summarized(requests[1]!), ['M4', 'M5', 'M6', 'M7']);
      for (const [i, request] of requests.entries()) {
        if (i > 1) assert.ok(!carries(request, 'M5'), `request ${i + 1} carries M5`);
      }
      const second = strategy.all().find((s) => s.sourceIds.includes(ids[4]!))!;
      assert.deepStrictEqual(named(ids, second.sourceIds), ['M4', 'M6', 'M7']);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a message removed as the retry without the reasoning is announced is not in that retry', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, (call) => {
      if (call === 1) return { stopReason: 'end_turn', content: [{ type: 'thinking', thinking: 'carried reasoning', signature: 'signature' } as never, ...text('MEM[1]')] };
      if (call === 2) return Object.assign(new Error('400: thinking blocks cannot be modified'), { type: 'invalid_request', retryable: false, httpStatus: 400 });
    });
    const { error } = console;
    let removedAt = 0;
    console.error = (...args: unknown[]) => {
      if (removedAt || !args.map(String).join(' ').includes('retrying ONCE')) return;
      removedAt = requests.length;
      manager.removeMessage(ids[5]! as never);
    };
    try {
      await tickUntil(manager, () => strategy.all().length >= 2);
      assert.strictEqual(removedAt, 2, 'premise: removed between the rejection and the retry');
      assert.ok(carries(requests[1]!, 'M5'));
      for (const request of requests.slice(2)) assert.ok(!carries(request, 'M5'), 'a later request carries M5');
      assert.deepStrictEqual(named(ids, strategy.all()[1]!.sourceIds), ['M4', 'M6', 'M7']);
    } finally {
      console.error = error;
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  for (const during of ['request', 'answer'] as const) {
    it(`where most chunks lose every message ${during === 'request' ? 'before the first tick' : 'during a request answered with nothing'}, the intact chunk is still compressed`, async () => {
      const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
        if (during === 'answer' && call === 1) { manager.removeMessages(ids[0]! as never, ids[7]! as never); return ''; }
      });
      try {
        if (during === 'request') manager.removeMessages(ids[0]! as never, ids[7]! as never);
        for (let i = 0; i < 6; i++) await manager.tick();
        assert.deepStrictEqual(strategy.all().map((s) => named(ids, s.sourceIds)), [['M8', 'M9', 'M10', 'M11']]);
        assert.deepStrictEqual(requests.slice(during === 'answer' ? 1 : 0).map(summarized), [['M8', 'M9', 'M10', 'M11']]);
      } finally {
        await manager.close();
        rmSync(path, { recursive: true, force: true });
      }
    });
  }

  it('where most chunks lose every message, a chunk that keeps some is compressed over those', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(20, () => undefined);
    try {
      manager.removeMessages(ids[0]! as never, ids[12]! as never);
      for (let i = 0; i < 8; i++) await manager.tick();
      assert.deepStrictEqual(requests.map(summarized), [['M13', 'M14', 'M15'], ['M16', 'M17', 'M18', 'M19']]);
      assert.deepStrictEqual(strategy.all().map((s) => named(ids, s.sourceIds)), [['M13', 'M14', 'M15'], ['M16', 'M17', 'M18', 'M19']]);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  const KV_UNIFIED = {
    policy: {
      alpha: 0.7, budgetLowRatio: 0.5, budgetHighRatio: 0.9, budgetUnderLambda: 10, budgetOverLambda: 10,
      cacheLambda: 1, cacheScale: 1000, cacheReadPrice: 0.1, cacheWritePrice: 1.25,
      continuityLambda: 1, continuityScale: 1000, continuityRecencyHalfLifeTokens: 1000, continuityRecencyFloor: 0.2,
      continuityStableHalfLife: 10, continuityStableFloor: 0.25,
    },
    tokenBucketSize: 100, continuityBucketSize: 100, fidelityBucketSize: 100, labelCeiling: 10_000,
    adoptEpsilon: 0, treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
  };
  const adaptive = (foldingStrategy: string): Record<string, unknown> =>
    ({ adaptiveResolution: true, speculativeProduction: false, foldingStrategy, ...(foldingStrategy === 'kv-unified' ? { kvUnified: KV_UNIFIED } : {}) });
  for (const [selector, config] of [
    ['hierarchical', {}], ...['flat-profile', 'oldest-first', 'kv-stable', 'kv-unified'].map((f) => [f, adaptive(f)] as const),
  ] as ReadonlyArray<readonly [string, Record<string, unknown>]>) {
    describe(`a chunk that lost messages before its first request (${selector})`, () => {
      const debtLater = (strategy: Probe) => strategy.getCompressionDebt(Date.now() + 2 * 60 * 60 * 1000);
      const parents = (strategy: Probe): string[] => strategy.all().filter((s) => s.level === 2)
        .map((s) => s.sourceIds.map((id) => named(currentIds, strategy.all().find((c) => c.id === id)!.sourceIds)[0]).join(','));
      let currentIds: string[] = [];

      for (const [lost, sources, parent] of [
        [1, [['M0', 'M2', 'M3'], ['M4', 'M5', 'M6', 'M7']], 'M0,M4'],
        [3, [['M0', 'M1', 'M2'], ['M4', 'M5', 'M6', 'M7']], 'M0,M4'],
        [4, [['M0', 'M1', 'M2', 'M3'], ['M5', 'M6', 'M7']], 'M0,M5'],
      ] as const) it(`merges with the chunk beside it with no rebuild between, and the store opens again (M${lost} lost)`, async () => {
        const { manager, strategy, ids, requests, path } = await chunked(8, () => undefined, {}, { ...config, mergeThreshold: 2 });
        currentIds = ids;
        let reopened: ContextManager | undefined;
        try {
          manager.removeMessage(ids[lost]! as never);
          for (let i = 0; i < 4; i++) await manager.tick();
          assert.deepStrictEqual(strategy.all().filter((s) => s.level === 1).map((s) => named(ids, s.sourceIds)), sources);
          assert.deepStrictEqual(parents(strategy), [parent]);
          const debt = debtLater(strategy);
          assert.deepStrictEqual([debt.state, debt.mergeQuarantineCount], ['healthy', 0]);
          for (const request of requests) assert.ok(!carries(request, `M${lost}`), `a request carries M${lost}`);
          await manager.close();
          const again = new Probe({
            compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
            autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 2, topologyPolicy: 'reject', ...config,
          } as never);
          reopened = await ContextManager.open({ path, strategy: again, membrane: { complete: async () => assert.fail('nothing is left to ask') } as never } as never);
          for (let i = 0; i < 4; i++) await reopened.tick();
          assert.strictEqual(again.all().length, 3);
          assert.strictEqual(debtLater(again).state, 'healthy');
        } finally {
          await manager.close();
          await reopened?.close();
          rmSync(path, { recursive: true, force: true });
        }
      });

      it('stays quarantined once refused, and out of the next chunk\'s history', async () => {
        const { manager, strategy, ids, requests, path } = await chunked(12, (call) =>
          call === 1 ? { stopReason: 'refusal', content: [] } : undefined, {}, { ...config, compressionRefusalCurveFallbacks: 0 });
        try {
          manager.removeMessage(ids[1]! as never);
          await tickUntil(manager, () => requests.length >= 2);
          assert.deepStrictEqual(summarized(requests[0]!), ['M0', 'M2', 'M3']);
          for (const name of ['M0', 'M1', 'M2', 'M3']) assert.ok(!carries(requests[1]!, name), `the second request carries ${name}`);
          assert.strictEqual(strategy.getCompressionQuarantineStatus().count, 1);
        } finally {
          await manager.close();
          rmSync(path, { recursive: true, force: true });
        }
      });

      it('is done when it has none left: nothing is pending, and the chunks beside it merge', async () => {
        const { manager, strategy, ids, requests, path } = await chunked(12, () => undefined, {}, { ...config, mergeThreshold: 2 });
        currentIds = ids;
        try {
          manager.removeMessages(ids[4]! as never, ids[7]! as never);
          for (let i = 0; i < 6; i++) await manager.tick();
          const debt = debtLater(strategy);
          assert.deepStrictEqual([debt.state, debt.pendingChunks], ['healthy', 0]);
          assert.deepStrictEqual(requests.slice(0, 2).map(summarized), [['M0', 'M1', 'M2', 'M3'], ['M8', 'M9', 'M10', 'M11']]);
          assert.deepStrictEqual(parents(strategy), ['M0,M8']);
        } finally {
          await manager.close();
          rmSync(path, { recursive: true, force: true });
        }
      });
    });
  }

  for (const lost of ['its first message', 'every message'] as const) {
    it(`a chunk that lost ${lost} and is done doesn't take the holdback's place at the live edge`, async () => {
      const { manager, strategy, ids, path } = await chunked(12, () => undefined, {}, { l1HoldbackChunks: 1 });
      try {
        const debt = () => {
          const { state, pendingChunks } = strategy.getCompressionDebt(Date.now() + 2 * 60 * 60 * 1000);
          return [state, pendingChunks];
        };
        if (lost === 'its first message') manager.removeMessage(ids[4]! as never);
        else manager.removeMessages(ids[4]! as never, ids[7]! as never);
        assert.deepStrictEqual(debt(), ['degraded', 2], 'premise: two chunks wait, and the third is held back');
        for (let i = 0; i < 4; i++) await manager.tick();
        assert.deepStrictEqual(strategy.all().map((s) => named(ids, s.sourceIds)),
          [['M0', 'M1', 'M2', 'M3'], ...(lost === 'its first message' ? [['M5', 'M6', 'M7']] : [])]);
        assert.deepStrictEqual(debt(), ['healthy', 0]);
      } finally {
        await manager.close();
        rmSync(path, { recursive: true, force: true });
      }
    });
  }

  it('a chunk that lost every message leaves the holdback\'s place at the live edge once it is done, where the debt was read before', async () => {
    const { manager, strategy, ids, path } = await chunked(12, () => undefined, {}, { l1HoldbackChunks: 1 });
    try {
      const debt = () => {
        const { state, pendingChunks } = strategy.getCompressionDebt(Date.now() + 2 * 60 * 60 * 1000);
        return [state, pendingChunks];
      };
      manager.removeMessages(ids[3]! as never, ids[7]! as never);
      await manager.tick();
      assert.deepStrictEqual(strategy.all().map((s) => named(ids, s.sourceIds)), [['M0', 'M1', 'M2']]);
      assert.strictEqual(debt()[0], 'degraded', 'premise: the emptied chunk waits');
      for (let i = 0; i < 4; i++) await manager.tick();
      assert.deepStrictEqual(debt(), ['healthy', 0]);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a waiting chunk that lost messages, the rest covered by summaries under other boundaries, is dropped without a request', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(8, () => undefined);
    try {
      manager.removeMessage(ids[0]! as never);
      strategy.write({
        id: 'L1-90', level: 1, content: 'MEM', tokens: 1, sourceLevel: 0, sourceIds: [ids[1]!, ids[2]!, ids[3]!],
        sourceRange: { first: ids[1]!, last: ids[3]! }, created: 1,
      });
      manager.removeMessage(ids[1]! as never);
      for (let i = 0; i < 3; i++) await manager.tick();
      assert.deepStrictEqual(requests.map(summarized), [['M4', 'M5', 'M6', 'M7']]);
      assert.strictEqual(strategy.getCompressionDebt().pendingChunks, 0);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  for (const minChunkCharsForLLM of [0, 100_000]) {
    it(`the ${minChunkCharsForLLM ? 'quiet-stretch note' : 'summary'} of a chunk whose one lived message was removed is stamped witnessed, as its request says`, async () => {
      const { manager, strategy, ids, requests, path } = await chunked(8, () => undefined, {}, {
        minChunkCharsForLLM, witnessedBeforeSequence: 0, identityReminder: 'LIVED', witnessedIdentityReminder: 'INHERITED',
      });
      try {
        (strategy as unknown as { config: { witnessedBeforeSequence: number } }).config.witnessedBeforeSequence = Number(manager.getMessage(ids[3]! as never)!.sequence);
        manager.removeMessage(ids[3]! as never);
        await tickUntil(manager, () => strategy.all().length >= 2);
        assert.deepStrictEqual(strategy.all().map((s) => [named(ids, s.sourceIds).join(','), s.witnessed]),
          [['M0,M1,M2', true], ['M4,M5,M6,M7', undefined]]);
        if (!minChunkCharsForLLM) assert.ok(requests[0]!.includes('INHERITED') && !requests[0]!.includes('LIVED'), 'the first request has the live reminder');
      } finally {
        await manager.close();
        rmSync(path, { recursive: true, force: true });
      }
    });
  }

  it('the work exported for a quarantined chunk that lost a message names what the imported summary covers, and the import pays the quarantine off', async () => {
    const { manager, strategy, ids, path } = await chunked(8, () => ({ stopReason: 'refusal', content: [] }), {}, { compressionRefusalCurveFallbacks: 0 });
    try {
      for (let i = 0; i < 3; i++) await manager.tick();
      assert.strictEqual(strategy.getCompressionQuarantineStatus().count, 2, 'premise: both chunks were refused');
      const [first, second] = (strategy as unknown as { chunks: Array<{ recordId: string }> }).chunks;
      manager.removeMessage(ids[1]! as never);
      const { item, request } = await manager.exportMemoryRequest({ chunkRecordId: first!.recordId });
      assert.deepStrictEqual(named(ids, item.sourceIds), ['M0', 'M2', 'M3']);
      assert.ok(!carries(JSON.stringify(request), 'M1'), 'the exported request carries M1');
      const { summaryId } = await manager.importExternalMemory(item, 'an operator memory', { by: 'operator' }, { apply: true });
      assert.deepStrictEqual(strategy.all().find((s) => s.id === summaryId)?.sourceIds, item.sourceIds);
      assert.strictEqual(strategy.getCompressionQuarantineStatus().count, 1);
      manager.removeMessages(ids[4]! as never, ids[7]! as never);
      await assert.rejects(manager.exportMemoryRequest({ chunkRecordId: second!.recordId }), /no message of chunk/);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('the attempt log lists the chunk\'s messages still in the store as its compression began', async () => {
    const logPath = `${freshPath()}.log`;
    const before = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
    const { manager, ids, requests, path } = await chunked(12, (call, ids, manager) => {
      if (call !== 1) return;
      manager.removeMessage(ids[1]! as never);
      return '';
    });
    try {
      await tickUntil(manager, () => requests.length >= 2);
      const lines = readFileSync(logPath, 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as { event?: string; metadata?: { chunk_message_ids: string[] } });
      assert.deepStrictEqual(lines.filter((line) => line.event === 'compression:attempt').map((line) => named(ids, line.metadata!.chunk_message_ids)),
        requests.map(summarized));
      assert.deepStrictEqual(requests.map(summarized), [['M0', 'M1', 'M2', 'M3'], ['M0', 'M2', 'M3']]);
    } finally {
      if (before === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = before;
      await manager.close();
      rmSync(path, { recursive: true, force: true });
      rmSync(logPath, { force: true });
    }
  });

  it('a message retracted, edited and presented again during its chunk\'s request is in no later request as it was', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(0, (call, ids, manager) => {
      if (call !== 1) return;
      manager.retractRows([ids[1]! as never]);
      manager.editMessage(ids[1]! as never, text(body('EDITED')));
      manager.presentRows([ids[1]! as never]);
      return '';
    });
    try {
      for (let i = 0; i < 12; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
      manager.presentRows(ids as never);
      await tickUntil(manager, () => strategy.all().length >= 3);
      assert.ok(carries(requests[0]!, 'M1') && requests.length > 1);
      for (const request of requests.slice(1)) assert.ok(!carries(request, 'M1'), 'a later request carries M1 as it was');
      assert.deepStrictEqual(named(ids, strategy.all()[0]!.sourceIds), ['M0', 'M2', 'M3']);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  /** Two instances on one store: `a` adds `count` messages, and `b` opens after `before` has run. */
  async function shared<S extends AutobiographicalStrategy>(
    make: (config: never) => S, count: number, before: (a: ContextManager, ids: string[]) => void,
    run: (sides: {
      a: ContextManager; b: ContextManager; first: S; second: S; ids: string[]; requests: string[]; waiting: () => string[][];
    }) => Promise<void>,
    onCall: (call: number) => Promise<object | void> | object | void = () => {},
  ): Promise<void> {
    const path = freshPath();
    const store = JsStore.openOrCreate({ path });
    const requests: string[] = [];
    const membrane = {
      complete: async (request: unknown) => {
        const call = requests.push(JSON.stringify(request));
        return (await onCall(call)) ?? { stopReason: 'end_turn', content: text(`MEM[${call}]`) };
      },
    } as never;
    const strategy = () => make({
      compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
      autoTickOnNewMessage: false, minChunkCharsForLLM: 0,
    } as never);
    const first = strategy();
    const a = await ContextManager.open({ store, strategy: first, membrane });
    let b: ContextManager | undefined;
    try {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) ids.push(a.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
      before(a, ids);
      const second = strategy();
      b = await ContextManager.open({ store, strategy: second, membrane });
      const waiting = () => {
        const { chunks, compressionQueue } = second as unknown as { chunks: Array<{ messages: StoredMessage[] }>; compressionQueue: number[] };
        return compressionQueue.map((index) => chunks[index]!.messages.map((m) => m.id as string));
      };
      await run({ a, b, first, second, ids, requests, waiting });
    } finally {
      b?.close();
      a.close();
      store.close();
      rmSync(path, { recursive: true, force: true });
    }
  }

  /** The sources of each L1 an instance holds that names a message of the first chunk. */
  const overFirst = (strategy: AutobiographicalStrategy, ids: string[]): string[] =>
    (strategy as unknown as { summaries: SummaryEntry[] }).summaries
      .filter((s) => s.level === 1 && s.sourceIds.some((id) => ids.indexOf(id) < 4)).map((s) => named(ids, s.sourceIds).join(','));
  const ordinary = (config: never) => new AutobiographicalStrategy(config);
  /** Two instances whose calls aren't joined, since each asks another model. */
  const apartModels = (made: (config: never) => AutobiographicalStrategy) => {
    let model = 0;
    return (config: never) => made({ ...(config as object), compressionModel: `m${model++}` } as never);
  };
  const knowledge = (config: never) => new KnowledgeStrategy({ ...(config as object), maxSynthesisChunkTokens: 80 });
  /** Runs `work` with every write of the chunk records failing, and returns how many failed. */
  async function chunkWritesFail(manager: ContextManager, work: () => unknown): Promise<number> {
    const store = manager.getStore() as unknown as Record<string, (...args: unknown[]) => unknown>;
    const own = ['setStateJson', 'editStateItem', 'appendToStateJson'].map((method) => [method, store[method]!] as const);
    let failed = 0;
    for (const [method, write] of own) store[method] = (...args) => {
      if (!String(args[0]).includes('chunks')) return write.apply(store, args);
      failed++;
      throw new Error('the write failed');
    };
    await logged(async () => { try { await work(); } catch { /* the failed write's */ } });
    for (const [method, write] of own) store[method] = write;
    return failed;
  }
  const firstChunk = (ids: string[], waiting: string[][]): void =>
    assert.deepStrictEqual(named(ids, waiting[0]!), ['M0', 'M1', 'M2', 'M3'], 'premise: the first chunk that waits');

  for (const marked of [true, false]) it(`a chunk that lost another message since another instance summarized it${marked ? '' : ', but failed to mark its record,'} is not summarized again`, () =>
    shared(ordinary, 12, () => {}, async ({ a, b, second, ids, requests, waiting }) => {
      firstChunk(ids, waiting());
      a.removeMessage(ids[1]! as never);
      if (marked) await a.tick();
      else assert.ok(await chunkWritesFail(a, () => a.tick()) > 0, 'premise: the record was not marked');
      a.removeMessage(ids[2]! as never);
      await b.tick();
      assert.deepStrictEqual(overFirst(second, ids), ['M0,M2,M3']);
      assert.strictEqual(requests.length, 1, 'the chunk was asked for again');
    }));

  it('a chunk that lost another message is not summarized again where the first instance\'s listing failed after the answer, and its record is marked', () => {
    let fail = false;
    return shared((config) => new class extends AutobiographicalStrategy {
      protected override refreshStoreOrder(messages: ReadonlyArray<{ id: string }>): void {
        if (fail) { fail = false; throw new Error('the listing failed'); }
        super.refreshStoreOrder(messages as never);
      }
    }(config), 12, () => {}, async ({ a, b, first, second, ids, requests, waiting }) => {
      firstChunk(ids, waiting());
      a.removeMessage(ids[1]! as never);
      await logged(async () => { await a.tick().catch(() => {}); });
      assert.deepStrictEqual([requests.length, fail], [1, false], 'premise: the listing failed after the answer');
      const { chunkRecords } = first as unknown as { chunkRecords: Array<{ compressed: boolean }> };
      assert.strictEqual(chunkRecords[0]!.compressed, true, 'the chunk\'s record is raw');
      a.removeMessage(ids[2]! as never);
      await b.tick();
      assert.deepStrictEqual(overFirst(second, ids), ['M0,M2,M3']);
      assert.ok(requests.slice(1).every((request) => summarized(request)[0] !== 'M0'), 'the chunk was asked for again');
    }, (call) => { if (call === 1) fail = true; });
  });

  for (const marked of [true, false]) it(`a chunk another instance summarized with a message fewer while this one's request was out${marked ? '' : ', but failed to mark,'} is not summarized twice`, () => {
    let during: (() => Promise<void>) | undefined;
    return shared(apartModels(ordinary), 12, () => {}, async ({ a, b, second, ids, requests, waiting }) => {
      firstChunk(ids, waiting());
      during = async () => {
        a.removeMessage(ids[1]! as never);
        if (marked) await a.tick();
        else assert.ok(await chunkWritesFail(a, () => a.tick()) > 0, 'premise: the record was not marked');
      };
      await b.tick();
      assert.deepStrictEqual(requests.map(summarized), [['M0', 'M1', 'M2', 'M3'], ['M0', 'M2', 'M3']], 'premise: both asked');
      assert.deepStrictEqual(overFirst(second, ids), ['M0,M2,M3']);
    }, async (call) => { if (call === 1) await during!(); });
  });

  /** Ends the pause a failure puts on the strategy's calls, so the next tick makes one. */
  const endPause = (strategy: AutobiographicalStrategy): void => {
    (strategy as unknown as { compressionPause: unknown }).compressionPause = null;
  };
  /** Makes one listing of the messages throw, the first after `when` turns true. */
  const failListingOnce = (manager: ContextManager, when: () => boolean): (() => boolean) => {
    const { messageStore } = manager as unknown as { messageStore: { getAll(): StoredMessage[] } };
    const own = messageStore.getAll;
    let failed = false;
    messageStore.getAll = () => {
      if (!failed && when()) { failed = true; throw new Error('the listing failed'); }
      return own.call(messageStore);
    };
    return () => failed;
  };

  it('a listing that fails once the summary is written leaves its receipt right, and the merge beside it is found', async () => {
    const logPath = `${freshPath()}.log`;
    const before = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
    const { manager, strategy, ids, path } = await chunked(8, () => undefined, {}, { mergeThreshold: 2 });
    try {
      await manager.tick();
      manager.removeMessage(ids[4]! as never);
      const failed = failListingOnce(manager, () => strategy.all().length === 2);
      await logged(async () => { await manager.tick().catch(() => {}); });
      assert.ok(failed(), 'premise: a listing failed after the second summary was written');
      endPause(strategy);
      for (let i = 0; i < 3; i++) await manager.tick();
      assert.deepStrictEqual(strategy.all().map((s) => s.level === 1 ? named(ids, s.sourceIds).join(',') : `L${s.level}`), ['M0,M1,M2,M3', 'M5,M6,M7', 'L2']);
      const attempts = readFileSync(logPath, 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as { event?: string; operation?: string; metadata?: { persisted?: boolean } })
        .filter((line) => line.event === 'compression:attempt' && line.operation === 'compress_l1');
      assert.deepStrictEqual(attempts.map((line) => line.metadata!.persisted), [true, true]);
    } finally {
      if (before === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = before;
      await manager.close();
      rmSync(path, { recursive: true, force: true });
      rmSync(logPath, { force: true });
    }
  });

  it('a listing that fails once a refused chunk is summarized under a new prompt leaves no quarantine behind', () => {
    let refuse = true;
    return shared(ordinary, 12, () => {}, async ({ a, b, first, second, ids, waiting }) => {
      firstChunk(ids, waiting());
      const all = () => (first as unknown as { summaries: SummaryEntry[] }).summaries;
      await logged(async () => { await a.tick(); });
      assert.strictEqual(first.getCompressionQuarantineStatus().count, 1, 'premise: the chunk was refused');
      refuse = false;
      await a.compile();
      a.setSystemPrompt('another prompt');
      a.removeMessage(ids[1]! as never);
      const failed = failListingOnce(a, () => all().some((s) => s.sourceIds.includes(ids[0]!)));
      await logged(async () => { for (let i = 0; i < 12 && !failed(); i++) await a.tick().catch(() => {}); });
      assert.ok(failed(), 'premise: a listing failed after the summary was written');
      assert.deepStrictEqual(overFirst(first, ids), ['M0,M2,M3']);
      assert.strictEqual(second.getCompressionQuarantineStatus().count, 0, 'the store still holds the quarantine');
      await b.compile();
    }, () => (refuse ? { stopReason: 'refusal', content: [] } : undefined));
  });

  describe('a queued merge whose source loses a message at its end', () => {
    /** Three summaries, their merge queued, and `lose` run before it or during its call; ten more chunks follow. */
    async function queued(make: (config: never) => AutobiographicalStrategy, lose: (manager: ContextManager, ids: string[]) => void, during = false) {
      const path = freshPath();
      const ids: string[] = [];
      let onCall: (() => void) | undefined;
      let calls = 0;
      const membrane = { complete: async () => {
        const run = onCall;
        onCall = undefined;
        run?.();
        return { stopReason: 'end_turn', content: text(`MEM[${++calls}]`) };
      } } as never;
      const strategy = make({
        compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
        autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 3,
      } as never);
      const manager = await ContextManager.open({ path, strategy, membrane });
      const add = (count: number) => { for (; count > 0; count--) ids.push(manager.addMessage(ids.length % 2 ? 'assistant' : 'user', text(body(`M${ids.length}`)))); };
      const all = () => (strategy as unknown as { summaries: SummaryEntry[] }).summaries;
      try {
        add(12);
        for (let i = 0; i < 3; i++) await manager.tick();
        assert.deepStrictEqual([strategy.getCompressionDebt().mergeQueueDepth, calls], [1, 3], 'premise: the merge is queued');
        if (during) onCall = () => lose(manager, ids);
        else lose(manager, ids);
        const { errors } = await logged(async () => { for (let i = 0; i < 4; i++) await manager.tick(); });
        const { state, topologyRefusals, mergeQueueDepth } = strategy.getCompressionDebt();
        const early = all().filter((s) => s.level === 2).length;
        add(24);
        await logged(async () => { for (let i = 0; i < 24; i++) await manager.tick(); });
        return {
          state, topologyRefusals, mergeQueueDepth, early, refused: errors.some((line) => line.includes('[merge-topology]')),
          later: all().filter((s) => s.level === 2).length, end: strategy.getCompressionDebt().state,
        };
      } finally {
        await manager.close();
        rmSync(path, { recursive: true, force: true });
      }
    }
    const fine = { state: 'healthy', topologyRefusals: 0, mergeQueueDepth: 0, early: 0, refused: false, later: 2, end: 'healthy' };
    for (const at of [4, 7]) for (const during of [false, true]) {
      it(`leaves the queue without an alarm when ${at === 4 ? 'the first' : 'the last'} goes ${during ? 'during its call' : 'before it runs'} (#510)`, async () => {
        assert.deepStrictEqual(await queued(ordinary, (manager, ids) => manager.removeMessage(ids[at]! as never), during), fine);
      });
    }
    it('leaves the queue without an alarm when a source loses every message, and the rest merge', async () => {
      const { early, later, ...rest } = await queued(ordinary, (manager, ids) => { for (const id of ids.slice(4, 8)) manager.removeMessage(id as never); });
      assert.deepStrictEqual(rest, { state: 'healthy', topologyRefusals: 0, mergeQueueDepth: 0, refused: false, end: 'healthy' });
      assert.ok(early === 1 && later >= 2, `${early} and ${later} merged`);
    });
    it('is still refused as crossed when a message no source covers also stands between them', async () => {
      const { state, topologyRefusals, refused } = await queued(ordinary, (manager, ids) => {
        // A damaged summary: it no longer names M6, which is still listed inside its span.
        const second = (manager as unknown as { strategy: { summaries: SummaryEntry[] } }).strategy.summaries[1]!;
        second.sourceIds = second.sourceIds.filter((id) => id !== ids[6]);
        manager.removeMessage(ids[4]! as never);
      });
      assert.deepStrictEqual([state, topologyRefusals, refused], ['critical', 1, true]);
    });
    it('raises the alarm in a strategy without chunk records, as before', async () => {
      const { state, topologyRefusals, refused } = await queued(knowledge, (manager, ids) => manager.removeMessage(ids[4]! as never));
      assert.deepStrictEqual([state, topologyRefusals, refused], ['critical', 1, true]);
    });
  });

  /** A KnowledgeStrategy agent's own store, reopened with the same options after `then`. */
  async function reopened(
    config: Record<string, unknown>, fill: (add: (who: string, content: ContentBlock[]) => string) => void, ticks: number,
    then: (manager: ContextManager, ids: string[], l1s: string[]) => void,
    check: (manager: ContextManager, strategy: KnowledgeStrategy, ids: string[]) => Promise<void>,
    make: (config: never) => KnowledgeStrategy = (own) => new KnowledgeStrategy(own),
  ): Promise<void> {
    const path = freshPath();
    const ids: string[] = [];
    let calls = 0;
    const membrane = { complete: async () => ({ stopReason: 'end_turn', content: text(`MEM[${++calls}]`) }) } as never;
    const open = async () => {
      const strategy = make({
        compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
        autoTickOnNewMessage: false, minChunkCharsForLLM: 0, ...config,
      } as never);
      const manager = await ContextManager.open({ path, strategy, membrane });
      manager.setToolDefinitions([{ name: 'mcpl:search', description: 'search', inputSchema: { type: 'object', properties: {} } }]);
      return { strategy, manager };
    };
    const l1s = (strategy: KnowledgeStrategy) => (strategy as unknown as { summaries: SummaryEntry[] }).summaries
      .filter((s) => s.level === 1).map((s) => named(ids, s.sourceIds).join(','));
    let side = await open();
    try {
      fill((who, content) => { ids.push(side.manager.addMessage(who, content)); return ids.at(-1)!; });
      for (let i = 0; i < ticks; i++) await side.manager.tick();
      then(side.manager, ids, l1s(side.strategy));
      await side.manager.close();
      side = await open();
      await side.manager.compile();
      await check(side.manager, side.strategy, ids);
    } finally {
      await side.manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  }
  const says = (add: (who: string, content: ContentBlock[]) => string, from: number, to: number): void => {
    for (let i = from; i < to; i++) add(i % 2 ? 'assistant' : 'user', text(body(`M${i}`)));
  };
  const merged = (strategy: KnowledgeStrategy): number =>
    (strategy as unknown as { summaries: SummaryEntry[] }).summaries.filter((s) => s.level === 2).length;

  /**
   * KnowledgeStrategy keeps no chunk records, so it does as it did before #321
   * (leavesOutRemovedMessages): a removed message is still summarized with its
   * chunk, and the store opens and compiles.
   */
  describe('a strategy without chunk records keeps what it did', () => {
    const strict = FOLDING_MODES.find(([name]) => name === 'kv-unified')![1];
    /** Runs `steps` on a new store and reopens it: the sources of its L1s, and the texts of its requests and of a compile before and after. */
    async function kept(config: Record<string, unknown>, steps: (manager: ContextManager, ids: string[], add: (who: string, content: ContentBlock[]) => void) => Promise<void>) {
      const path = freshPath();
      const ids: string[] = [];
      const requests: string[] = [];
      const membrane = { complete: async (request: unknown) => ({ stopReason: 'end_turn', content: text(`MEM[${requests.push(JSON.stringify(request))}]`) }) } as never;
      const open = async () => {
        const strategy = new KnowledgeStrategy({
          compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
          maxSynthesisChunkTokens: 45, autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 3, ...config,
        } as never);
        const manager = await ContextManager.open({ path, strategy, membrane });
        manager.setToolDefinitions([{ name: 'mcpl:search', description: 'search', inputSchema: { type: 'object', properties: {} } }]);
        return { strategy, manager };
      };
      const compiled = async (manager: ContextManager) => JSON.stringify(await manager.compile({ maxTokens: 1_000_000, reserveForResponse: 0 }));
      let side = await open();
      try {
        await steps(side.manager, ids, (who, content) => { ids.push(side.manager.addMessage(who, content)); });
        const l1s = (side.strategy as unknown as { summaries: SummaryEntry[] }).summaries
          .filter((s) => s.level === 1).map((s) => named(ids, s.sourceIds).join(','));
        const before = await compiled(side.manager);
        await side.manager.close();
        side = await open();
        return { l1s, requests, before, after: await compiled(side.manager) };
      } finally {
        await side.manager.close();
        rmSync(path, { recursive: true, force: true });
      }
    }
    const ticks = async (manager: ContextManager, count: number): Promise<void> => { for (let i = 0; i < count; i++) await manager.tick(); };
    const addTexts = (add: (who: string, content: ContentBlock[]) => void, from: number, to: number): void => {
      for (let i = from; i < to; i++) add(i % 2 ? 'assistant' : 'user', text(body(`M${i}`)));
    };

    it('a message removed while its chunk waits is in its request, and its summary names it', async () => {
      const { l1s, requests } = await kept({}, async (manager, ids, add) => {
        addTexts(add, 0, 6);
        await manager.tick();
        manager.removeMessage(ids[2]! as never);
        await manager.tick();
      });
      assert.ok(carries(requests[1]!, 'M2'));
      assert.strictEqual(l1s[1], 'M2,M3');
    });

    for (const [selector, config] of [['hierarchical', {}], ['kv-unified', strict]] as const) for (const then of ['removed', 'pinned'] as const) {
      it(`a message removed before compression and another ${then} after it leave a store that opens (${selector})`, async () => {
        const { l1s, after } = await kept(config, async (manager, ids, add) => {
          addTexts(add, 0, 6);
          manager.removeMessage(ids[0]! as never);
          await ticks(manager, 6);
          if (then === 'removed') manager.removeMessage(ids[2]! as never);
          else manager.pinRange(ids[2]! as never, ids[2]! as never);
        });
        assert.deepStrictEqual(l1s, ['M0,M1', 'M2,M3', 'M4,M5']);
        assert.ok(carries(after, 'M3'));
      });
    }

    it('a call removed before compression, its results left, leaves a store that opens', async () => {
      const { l1s } = await kept({ maxResearchChunkTokens: 2_000 }, async (manager, ids, add) => {
        const call = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'mcpl:search', input: { q: id } });
        const result = (id: string): ContentBlock[] => [{ type: 'tool_result', toolUseId: id, content: 'found' }];
        addTexts(add, 0, 2);
        add('assistant', [call('c1'), call('c2')]);
        add('user', result('c1'));
        add('user', result('c2'));
        add('assistant', [call('c3')]);
        add('user', result('c3'));
        addTexts(add, 7, 9);
        manager.removeMessage(ids[2]! as never);
        await ticks(manager, 6);
      });
      assert.deepStrictEqual(l1s, ['M0,M1', 'M2,M3,M4,M5,M6', 'M7,M8']);
    });

    it('a pin placed and lifted between the ticks after a removal leaves a store that strict kv-unified compiles', async () => {
      const { l1s, before, after } = await kept({ ...strict, mergeThreshold: 6 }, async (manager, ids, add) => {
        addTexts(add, 0, 4);
        manager.removeMessage(ids[0]! as never);
        await manager.tick();
        const pin = manager.pinRange(ids[3]! as never, ids[3]! as never);
        addTexts(add, 4, 5);
        await manager.tick();
        manager.unpin(pin);
        addTexts(add, 5, 6);
        await ticks(manager, 9);
      });
      assert.deepStrictEqual(l1s, ['M0,M1', 'M2,M3', 'M4,M5']);
      for (const context of [before, after]) assert.ok(['M1', 'M2', 'M3', 'M4', 'M5'].every((name) => carries(context, name)));
    });
  });

  it('a merged summary beside a pin, its first message removed, still opens in a strategy without chunk records', () =>
    reopened({ maxSynthesisChunkTokens: 45, mergeThreshold: 3 }, (add) => says(add, 0, 6), 6, (manager, ids, l1s) => {
      assert.deepStrictEqual(l1s, ['M0,M1', 'M2,M3', 'M4,M5'], 'premise');
      manager.removeMessage(ids[0]! as never);
      manager.pinRange(ids[2]! as never, ids[2]! as never);
    }, async (_manager, strategy) => { assert.strictEqual(merged(strategy), 1, 'premise: the three were merged'); }));

  it('a merged summary whose middle chunk is cut in two after a removal still opens in a strategy without chunk records', () =>
    reopened({ maxSynthesisChunkTokens: 45, maxResearchChunkTokens: 2_000, mergeThreshold: 3 }, (add) => {
      says(add, 0, 3);
      for (const id of ['c1', 'c2']) {
        add('assistant', [{ type: 'tool_use', id, name: 'mcpl:search', input: { q: id } }]);
        add('user', [{ type: 'tool_result', toolUseId: id, content: 'found' }]);
      }
      says(add, 7, 9);
    }, 6, (manager, ids, l1s) => {
      assert.deepStrictEqual(l1s, ['M0,M1', 'M2,M3,M4,M5,M6', 'M7,M8'], 'premise');
      manager.removeMessage(ids[3]! as never);
      manager.removeMessage(ids[0]! as never);
    }, async (_manager, strategy) => { assert.strictEqual(merged(strategy), 1, 'premise: the three were merged'); }));

  it('a subclass that overrides createChunk with six arguments opens its store again', () =>
    reopened({}, (add) => says(add, 0, 8), 1, (_manager, _ids, l1s) => { assert.strictEqual(l1s.length, 1, 'premise'); }, async (_manager, strategy) => {
      const { chunks } = strategy as unknown as { chunks: Array<{ summaryId?: string }> };
      assert.strictEqual(chunks.filter((chunk) => chunk.summaryId).length, 1, 'the summary is not its chunk\'s');
    }, (config) => new class extends KnowledgeStrategy {
      protected override createChunk(...args: Parameters<KnowledgeStrategy['createChunk']>) {
        const [index, start, end, messages, tokens, existing] = args;
        return super.createChunk(index, start, end, messages, tokens, existing);
      }
    }(config)));

  for (const between of [false, true]) {
    it(`a chunk whose messages all left while two instances' requests for it were out gets one summary${between ? ', where one left between the requests' : ''}`, () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      return shared(apartModels(ordinary), 12, () => {}, async ({ a, b, first, ids, requests, waiting }) => {
        firstChunk(ids, waiting());
        const out = a.tick();
        while (requests.length < 1) await new Promise((resolve) => setImmediate(resolve));
        if (between) a.removeMessage(ids[1]! as never);
        await b.tick();
        assert.strictEqual(requests.length, 2, 'premise: both asked');
        for (const id of ids.slice(0, 4)) if (a.getAllMessages().some((m) => m.id === id)) a.removeMessage(id as never);
        release();
        await out;
        const { store, summariesStateId } = first as unknown as { store: JsStore; summariesStateId: string };
        const stored = (store.getStateJson(summariesStateId) as SummaryEntry[]).map((s) => named(ids, s.sourceIds).join(','));
        assert.deepStrictEqual(stored, [between ? 'M0,M2,M3' : 'M0,M1,M2,M3']);
      }, (call) => (call === 1 ? gate : undefined));
    });
  }

  for (const [name, make] of [['autobiographical', ordinary], ['knowledge', knowledge]] as const) {
    it(`an instance that waited on another's request for a chunk whose messages all left has nothing pending (${name})`, () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      return shared(make as (config: never) => AutobiographicalStrategy, 4, () => {}, async ({ a, b, second, ids, requests }) => {
        const out = a.tick();
        while (requests.length < 1) await new Promise((resolve) => setImmediate(resolve));
        const waits = b.tick();
        for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
        for (const id of ids) a.removeMessage(id as never);
        release();
        await Promise.all([out, waits]);
        assert.strictEqual(requests.length, 1, 'premise: the second waited on the first\'s request');
        const { pendingChunks, state } = second.getCompressionDebt(Date.now() + 7_200_000);
        assert.deepStrictEqual([pendingChunks, state], [0, 'healthy']);
      }, () => gate);
    });
  }

  it('after two instances chunked the same messages differently, a later instance still compresses what comes after', async () => {
    const path = freshPath();
    const store = JsStore.openOrCreate({ path });
    let calls = 0;
    const membrane = { complete: async () => ({ stopReason: 'end_turn', content: text(`MEM[${++calls}]`) }) } as never;
    const open = async () => {
      const strategy = new Probe({
        compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
        autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 6,
      } as never);
      return { strategy, manager: await ContextManager.open({ store, strategy, membrane }) };
    };
    const opened: ContextManager[] = [];
    try {
      const a = await open(); opened.push(a.manager);
      const b = await open(); opened.push(b.manager);
      const ids: string[] = [];
      const add = (manager: ContextManager, from: number, to: number) => {
        for (let i = from; i < to; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
      };
      await logged(async () => {
        add(a.manager, 0, 9);
        await a.manager.tick();
        a.manager.removeMessage(ids[1]! as never);
        await b.manager.compile();
        for (let i = 0; i < 3; i++) await b.manager.tick();
        for (const manager of opened.splice(0)) manager.close();
        const c = await open(); opened.push(c.manager);
        add(c.manager, 9, 21);
        for (let i = 0; i < 12; i++) await c.manager.tick();
        const summarizedIds = new Set(c.strategy.all().filter((s) => s.level === 1).flatMap((s) => s.sourceIds));
        assert.deepStrictEqual(named(ids, ids.slice(9, 17).filter((id) => !summarizedIds.has(id))), [], 'later messages have no summary');
      });
    } finally {
      for (const manager of opened) manager.close();
      store.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  for (const by of ['the agent opened again', 'an instance beside it'] as const) {
    it(`where a summary's chunk record failed to be marked, a compile of ${by} that doesn't fit names compression, and fits after a tick without a call`, async () => {
      const path = freshPath();
      const store = JsStore.openOrCreate({ path });
      let calls = 0;
      const membrane = { complete: async () => ({ stopReason: 'end_turn', content: text(`MEM[${++calls}]`) }) } as never;
      const opened: ContextManager[] = [];
      const open = async () => {
        const strategy = new Probe({
          compressionModel: 'm', headWindowTokens: 0, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
          autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
        } as never);
        const manager = await ContextManager.open({ store, strategy, membrane });
        opened.push(manager);
        return { strategy, manager };
      };
      try {
        const first = await open();
        const ids = Array.from({ length: 4 }, (_, i) => first.manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
        const beside = by === 'an instance beside it' ? await open() : undefined;
        first.manager.removeMessage(ids[1]! as never);
        assert.ok(await chunkWritesFail(first.manager, () => first.manager.tick()) > 0, 'premise: the record was not marked');
        assert.deepStrictEqual(overFirst(first.strategy, ids), ['M0,M2,M3'], 'premise: its summary is there');
        if (!beside) first.manager.close();
        const { manager } = beside ?? await open();
        const tight = () => manager.compile({ maxTokens: 80, reserveForResponse: 0 });
        await assert.rejects(tight(), (error: Error & { clearedBy?: readonly string[] }) => {
          assert.deepStrictEqual([error.name, error.clearedBy], ['OverBudgetError', ['compression']]);
          return true;
        });
        await manager.tick();
        const compiled = JSON.stringify(await tight());
        assert.ok(compiled.includes('MEM[1]'), 'the summary is sent');
        assert.ok(['M0', 'M2', 'M3'].every((name) => !carries(compiled, name)), 'its messages are not sent beside it');
        assert.strictEqual(calls, 1);
      } finally {
        for (const manager of opened) manager.close();
        store.close();
        rmSync(path, { recursive: true, force: true });
      }
    });
  }

  it('an instance that waited on another\'s request takes up its summary where the chunk lost a message of thinking alone since', () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
    const thought = [{ type: 'thinking', thinking: 'a thought', signature: 'signature' } as unknown as ContentBlock];
    return shared((config) => new AutobiographicalStrategy(config), 0, (a, ids) => {
      for (let i = 0; i < 12; i++) ids.push(a.addMessage(i % 2 ? 'assistant' : 'user', i === 2 ? thought : text(body(`M${i}`))));
    }, async ({ a, b, second, ids, requests, waiting }) => {
      firstChunk(ids, waiting());
      a.removeMessage(ids[1]! as never);
      const producing = a.tick();
      await settle();
      a.removeMessage(ids[2]! as never);
      const joining = b.tick();
      await settle();
      release();
      await Promise.all([producing, joining]);
      assert.deepStrictEqual(requests.map(summarized), [['M0', 'M3']], 'premise: the second instance joined the request');
      assert.deepStrictEqual(overFirst(second, ids), ['M0,M2,M3']);
      for (let i = 0; i < 6; i++) await b.tick();
      const { state, pendingChunks } = second.getCompressionDebt(Date.now() + 2 * 60 * 60 * 1000);
      assert.deepStrictEqual([state, pendingChunks], ['healthy', 0]);
    }, () => gate);
  });

  for (const written of [true, false]) it(`a message another instance retracted, edited and presented again while its chunk waits is not sent as it was${written ? '' : ', where that instance failed to write the chunk without it'}`, () =>
    shared(ordinary, 12, (a, ids) => a.presentRows(ids as never), async ({ a, b, ids, requests, waiting }) => {
      const row = waiting()[0]!.at(-1)!;
      const name = named(ids, [row])[0]!;
      a.holdCompression(row as never);
      const retract = () => a.retractRows([row as never]);
      if (written) retract();
      else assert.ok(await chunkWritesFail(a, retract) > 0, 'premise: the chunk was not written without the row');
      a.editMessage(row as never, text(body('EDITED')));
      a.presentRows([row as never]);
      a.releaseCompression(row as never);
      assert.strictEqual(waiting()[0]!.at(-1), row, 'premise: the waiting chunk still ends with the row');
      for (let i = 0; i < 30 && waiting().length > 0; i++) await b.tick();
      assert.deepStrictEqual(waiting(), [], 'the queue drains');
      assert.ok(requests.some((request) => summarized(request).includes('M0')), 'premise: the rest of the chunk was sent');
      for (const request of requests) assert.ok(!carries(request, name), `a request carries ${name} as it was`);
    }));

  it('the chunk another instance left when it retracted the others, writing the window down as this one waits, is compressed', () =>
    shared((config) => new AutobiographicalStrategy(config), 24, () => {}, async ({ a, b, ids, requests, waiting }) => {
      assert.strictEqual(waiting().length, 6, 'premise: six chunks wait');
      a.retractRows(ids.slice(0, 20) as never);
      for (let i = 0; i < 16 && requests.length === 0; i++) await b.tick();
      assert.deepStrictEqual(requests.map(summarized), [['M20', 'M21', 'M22', 'M23']]);
      await b.tick();
      assert.deepStrictEqual(waiting(), [], 'the queue drains');
    }));

  it('a head message retracted, edited and presented again while the transport rejects a merge\'s reasoning is not in the retry as it was', async () => {
    let at = 0;
    const { manager, strategy, ids, requests, path } = await chunked(0, (call, ids, manager, request) => {
      if (call === 5) return { stopReason: 'end_turn', content: [{ type: 'thinking', thinking: 'carried reasoning', signature: 'signature' } as never, ...text('MEM[5]')] };
      if (at || call < 6 || !request.includes('carried reasoning')) return;
      at = call;
      assert.ok(carries(request, 'M0'), 'premise: M0 is the head');
      manager.retractRows([ids[0]! as never]);
      manager.editMessage(ids[0]! as never, text(body('EDITED')));
      manager.presentRows([ids[0]! as never]);
      return Object.assign(new Error('400: thinking blocks cannot be modified'), { type: 'invalid_request', retryable: false, httpStatus: 400 });
    }, {}, { hierarchical: true, headWindowTokens: 60 });
    try {
      for (let i = 0; i < 20; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
      manager.presentRows(ids as never);
      await tickUntil(manager, () => strategy.all().length >= 4);
      strategy.mergeAt(2);
      await tickUntil(manager, () => strategy.all().filter((s) => s.level === 2).length >= 2);
      assert.ok(at > 0 && requests.length > at, 'premise: a request after the rejection');
      for (const request of requests.slice(at)) assert.ok(!carries(request, 'M0'), 'a later request carries M0 as it was');
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a head message removed while the transition summary\'s request is prepared is not in it, and the reset goes ahead', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, () => undefined, {}, { headWindowTokens: 90 });
    try {
      strategy.onPrepare = () => { strategy.onPrepare = undefined; manager.removeMessage(ids[0]! as never); };
      await manager.resetHeadWindow();
      assert.strictEqual(requests.length, 1);
      assert.ok(!carries(requests[0]!, 'M0') && carries(requests[0]!, 'M1'));
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a head message removed during a chunk\'s request is in none of the chunk\'s later requests', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
      if (call === 1) {
        manager.removeMessage(ids[0]! as never);
        return '';
      }
    }, {}, { headWindowTokens: 60 });
    try {
      await tickUntil(manager, () => strategy.all().some((s) => s.sourceIds.includes(ids[2]!)));
      assert.ok(carries(requests[0]!, 'M0') && !summarized(requests[0]!).includes('M0'),
        'premise: the first request carried M0 as its head');
      assert.ok(requests.length > 1, 'premise: the empty answer was asked again');
      for (const [i, request] of requests.entries()) {
        if (i > 0) assert.ok(!carries(request, 'M0'), `request ${i + 1} carries M0`);
      }
      assert.ok(strategy.all().some((s) => s.sourceIds.includes(ids[2]!)), 'the chunk was summarized');
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a message a pin opens among the recall pairs, removed during a later chunk\'s request, is in none of that chunk\'s later requests', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
      if (call === 3) {
        manager.removeMessage(ids[6]! as never);
        return '';
      }
    });
    try {
      manager.pinRange(ids[5]! as never, ids[5]! as never, { name: 'opens the second chunk' } as never);
      await tickUntil(manager, () => strategy.all().some((s) => s.sourceIds.includes(ids[8]!)));
      assert.deepStrictEqual(summarized(requests[2]!), ['M8', 'M9', 'M10', 'M11']);
      assert.ok(carries(requests[2]!, 'M6'), 'premise: the third request carried M6, which the pin opened');
      for (const [i, request] of requests.entries()) {
        if (i > 2) assert.ok(!carries(request, 'M6'), `request ${i + 1} carries M6`);
      }
      assert.ok(strategy.all().some((s) => s.sourceIds.includes(ids[8]!)), 'the chunk was summarized');
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a raw message between the head and the chunk, removed during the chunk\'s request, is in none of its later requests', async () => {
    let removedAt = 0;
    const { manager, strategy, ids, requests, path } = await chunked(6, (call, ids, manager, request) => {
      if (summarized(request)[0] === 'M6' && removedAt === 0) {
        removedAt = call;
        manager.removeMessage(ids[5]! as never);
        return '';
      }
    });
    try {
      // A raw pin on M5, made before M6 arrives, keeps M5 out of every chunk, so it sits raw
      // between the head and the chunks after it. A refused chunk's messages wouldn't do: the
      // compression quarantine holds them out of later requests.
      manager.pinRange(ids[5]! as never, ids[5]! as never, { name: 'keeps M5 raw' } as never);
      for (let i = 6; i < 12; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
      await tickUntil(manager, () => strategy.all().some((s) => s.sourceIds.includes(ids[8]!)));
      assert.ok(removedAt > 0, 'premise: the third chunk was asked for');
      const first = requests[removedAt - 1]!;
      assert.ok(carries(first, 'M5') && !summarized(first).includes('M5'),
        'premise: the third chunk\'s request carried M5 raw, the raw pin keeping it out of every chunk');
      for (const [i, request] of requests.entries()) {
        if (i >= removedAt) assert.ok(!carries(request, 'M5'), `request ${i + 1} carries M5`);
      }
      assert.ok(strategy.all().some((s) => s.sourceIds.includes(ids[8]!)), 'the chunk was summarized');
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  for (const rung of ['source-only-final', 'a split piece'] as const) {
    it(`a head message removed during a chunk's request leaves ${rung}, which carries only the chunk, to go out`, async () => {
      const refused = { stopReason: 'refusal', content: [] as ContentBlock[] };
      const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager, request) => {
        if (call === 1) {
          manager.removeMessage(ids[0]! as never);
          return refused;
        }
        if (rung === 'a split piece' && summarized(request).length > 1) return refused;
        return `KEPT[${call}]`;
      }, {}, {
        headWindowTokens: 60, compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true,
        compressionSplitFallback: rung === 'a split piece',
      });
      try {
        await manager.tick();
        assert.ok(carries(requests[0]!, 'M0'), 'premise: the chunk\'s first request carried M0 as its head');
        assert.deepStrictEqual(summarized(requests[0]!), ['M1', 'M2', 'M3', 'M4'], 'premise: the first chunk is M1 to M4');
        const written = strategy.all().find((s) => named(ids, s.sourceIds).join(',') === 'M1,M2,M3,M4');
        assert.ok(written, `nothing written for M1 to M4; requests: ${requests.length}`);
        assert.ok(written.content.includes('KEPT'), `written from ${written.content}`);
        for (const [i, request] of requests.entries()) {
          if (i > 0) assert.ok(!carries(request, 'M0'), `request ${i + 1} carries M0`);
        }
      } finally {
        await manager.close();
        rmSync(path, { recursive: true, force: true });
      }
    });
  }

  for (const work of ['compression', 'merge'] as const) {
    it(`a ${work}'s retry without reasoning that a removal keeps from going out is not logged as sent`, async () => {
      const rejected = Object.assign(new Error('400: thinking blocks cannot be modified'),
        { type: 'invalid_request', retryable: false, httpStatus: 400 });
      const logPath = `${freshPath()}-calls.jsonl`;
      const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
      const errors: string[] = [];
      const consoleError = console.error;
      console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
      const reasoned = { stopReason: 'end_turn', content: [
        { type: 'thinking', thinking: 'carried reasoning', signature: 'signature' } as never, { type: 'text', text: 'MEM' },
      ] as ContentBlock[] };
      const { manager, strategy, ids, requests, path } = await chunked(20, (call, ids, manager) => {
        if (call === (work === 'compression' ? 1 : 5)) return reasoned;
        if (call === (work === 'compression' ? 2 : 6)) {
          manager.removeMessage(ids[0]! as never);
          return rejected;
        }
      }, {}, { hierarchical: true, headWindowTokens: 60 });
      try {
        if (work === 'compression') {
          await tickUntil(manager, () => requests.length >= 2);
        } else {
          await tickUntil(manager, () => strategy.all().length >= 4);
          strategy.mergeAt(2);
          for (let i = 0; i < 30 && requests.length < 6; i++) await manager.tick();
        }
        const rejectedAt = work === 'compression' ? 1 : 5;
        assert.ok(requests[rejectedAt]!.includes('carried reasoning') && carries(requests[rejectedAt]!, 'M0'),
          'premise: the rejected request recalled reasoning and carried M0 as its head');
        assert.strictEqual(requests.length, rejectedAt + 1, 'premise: the retry without reasoning was not sent');
        const entries = existsSync(logPath)
          ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { event?: string; metadata?: { phase?: string; message_id?: string } })
          : [];
        const events = entries.map((entry) => entry.event);
        assert.ok(!events.includes('compression:carrier-transport-fallback'), `logged: ${events.join(', ')}`);
        assert.ok(!errors.some((line) => line.includes('retrying ONCE')), `printed: ${errors.join(' | ')}`);
        if (work === 'compression') {
          const discarded = entries.find((entry) => entry.event === 'compression:removed-message-discarded');
          assert.ok(discarded, `no removed-message-discarded entry; logged: ${events.join(', ')}`);
          assert.strictEqual(discarded.metadata?.message_id, ids[0]);
          assert.ok(discarded.metadata?.phase?.endsWith(':carrier-rejected:before_call'), `phase ${discarded.metadata?.phase}`);
        }
      } finally {
        console.error = consoleError;
        if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
        else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
        await manager.close();
        rmSync(path, { recursive: true, force: true });
        rmSync(logPath, { force: true });
      }
    });
  }

  it('a head message removed while another instance\'s request for the same chunk is out sends the instance that joined it back to the chunk', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const theirs: string[] = [];
    const { manager, strategy, ids, requests, path } = await chunked(12, () => undefined, {}, { headWindowTokens: 60 });
    const producerMembrane = {
      complete: async (req: unknown) => {
        theirs.push(JSON.stringify(req));
        if (theirs.length === 1) {
          await gate;
          return { stopReason: 'end_turn', content: [{ type: 'text', text: '' }] };
        }
        return { stopReason: 'end_turn', content: [{ type: 'text', text: `THEIRS[${theirs.length}]` }] };
      },
    };
    const sibling = new Probe({
      compressionModel: 'm', headWindowTokens: 60, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
      autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
    } as never);
    const other = await ContextManager.open({ store: manager.getStore(), strategy: sibling, membrane: producerMembrane as never } as never);
    try {
      const producing = sibling.tick(context(other));
      for (let i = 0; i < 1000 && theirs.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(theirs.length, 1, 'premise: the other instance asked for the first chunk');
      let joinedSettled = false;
      const joining = strategy.tick(context(manager)).then(() => { joinedSettled = true; });
      const compressing = () => (strategy as unknown as { pendingCompressionWork: { chunk: { messages: Array<{ id: string }> } } | null }).pendingCompressionWork;
      for (let i = 0; i < 1000 && compressing() === null && !joinedSettled; i++) await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(requests.length, 0, 'premise: this instance joined the call rather than asking itself');
      assert.strictEqual(joinedSettled, false, 'premise: this instance\'s tick waits on the other\'s call');
      assert.strictEqual(compressing()?.chunk.messages[0]?.id, ids[1], 'premise: this instance\'s tick is compressing the chunk the other instance asked for');
      manager.removeMessage(ids[0]! as never);
      release();
      await producing;
      await joining;
      assert.strictEqual(theirs.length, 1, 'premise: the other instance sent nothing after M0 left');
      const forChunk = (): string | undefined => requests.find((request) => summarized(request)[0] === 'M1');
      for (let i = 0; i < 10 && forChunk() === undefined; i++) await strategy.tick(context(manager));
      assert.ok(forChunk() !== undefined, 'this instance never went back to the chunk');
      assert.deepStrictEqual(summarized(forChunk()!), ['M1', 'M2', 'M3', 'M4']);
      assert.ok(!carries(forChunk()!, 'M0'), 'its request carries M0');
    } finally {
      await other.close();
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('an instance that waited on another\'s request for a chunk that lost a message takes up the summary it wrote', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const theirs: string[] = [];
    const { manager, strategy, ids, requests, path } = await chunked(8, () => undefined);
    const sibling = new Probe({
      compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
      autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
    } as never);
    const other = await ContextManager.open({ store: manager.getStore(), strategy: sibling, membrane: {
      complete: async (request: unknown) => {
        theirs.push(JSON.stringify(request));
        await gate;
        return { stopReason: 'end_turn', content: text('THEIRS') };
      },
    } as never } as never);
    try {
      manager.removeMessage(ids[1]! as never);
      const producing = sibling.tick(context(other));
      for (let i = 0; i < 1000 && theirs.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
      const joining = strategy.tick(context(manager));
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      const waiting = (strategy as unknown as { pendingCompressionWork: { chunk: { messages: StoredMessage[] } } | null }).pendingCompressionWork;
      assert.deepStrictEqual(named(ids, waiting!.chunk.messages.map((m) => m.id)), ['M0', 'M1', 'M2', 'M3'], 'premise: this instance\'s chunk still holds M1');
      release();
      await producing;
      await joining;
      assert.deepStrictEqual([requests.length, theirs.length], [0, 1], 'premise: one request, the other instance\'s');
      assert.deepStrictEqual(strategy.all().map((s) => [s.content, named(ids, s.sourceIds).join(',')]), [['THEIRS', 'M0,M2,M3']]);
      assert.strictEqual(strategy.getCompressionDebt().pendingChunks, 1, 'the chunk still counts as pending');
    } finally {
      await other.close();
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  for (const mode of ['legacy', 'presented'] as const) for (const route of ['while it stays hidden', 'once an edit shows it again', 'with no filter'] as const) for (const rebuilt of [false, true]) {
    const refused = mode === 'legacy' && route !== 'while it stays hidden';
    it(`with a predicate whose answer an edit changes, which viewFilter's contract forbids, a message hidden while its chunk waits is in neither the request nor the summary's sources, and the store ${refused ? "opens only with topologyPolicy 'report'" : 'opens'} ${route} (${mode}, ${rebuilt ? 'the chunks rebuilt first' : 'no rebuild between'})`, async () => {
      const viewFilter = (m: StoredMessage): boolean =>
        !m.content.some((b) => b.type === 'text' && (b as { text: string }).text.startsWith('HIDE'));
      const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
        if (call !== 1) return;
        manager.editMessage(ids[5]! as never, text(body('HIDE M5')));
        if (!rebuilt) return;
        const added = manager.addMessage('user', text(body('M12')));
        if (mode === 'presented') manager.presentRows([added]);
      }, { viewFilter });
      if (mode === 'presented') manager.presentRows(ids as never);
      let reopened: ContextManager | undefined;
      try {
        assert.strictEqual(manager.windowMode(), mode);
        await tickUntil(manager, () => requests.length >= 2 && strategy.all().length >= 2);
        assert.deepStrictEqual(summarized(requests[1]!), ['M4', 'M6', 'M7']);
        assert.deepStrictEqual(strategy.all().map((s) => named(ids, s.sourceIds).join(',')), ['M0,M1,M2,M3', 'M4,M6,M7']);
        if (route === 'once an edit shows it again') manager.editMessage(ids[5]! as never, text(body('M5')));
        await manager.close();
        const open = (topologyPolicy: 'reject' | 'report') => {
          const again = new Probe({
            compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
            autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, topologyPolicy,
          } as never);
          const membrane = { complete: async () => ({ stopReason: 'end_turn', content: text('MEM') }) };
          return ContextManager.open({
            path, strategy: again, membrane: membrane as never, ...(route === 'with no filter' ? {} : { viewFilter }),
          } as never);
        };
        if (refused) await assert.rejects(open('reject'), { name: 'StoreTopologyError' });
        if (mode === 'presented' && route !== 'while it stays hidden') {
          // 'report' keeps the summary as it is; only 'reject' lets go of it.
          reopened = await open('report');
          const { strategy: kept } = reopened as unknown as { strategy: Probe };
          assert.deepStrictEqual(kept.all().map((s) => named(ids, s.sourceIds).join(',')), ['M0,M1,M2,M3', 'M4,M6,M7']);
          assert.strictEqual(kept.getTopologyViolations().length, 1);
          await reopened.close();
        }
        reopened = await open(refused ? 'report' : 'reject');
        assert.strictEqual(carries(JSON.stringify(await reopened.compile()), 'M5'), route !== 'while it stays hidden');
      } finally {
        await manager.close();
        await reopened?.close();
        rmSync(path, { recursive: true, force: true });
      }
    });
  }

  async function fourSummaries(
    onCall: (call: number, ids: string[], manager: ContextManager) =>
      string | Error | ContentBlock[] | { stopReason: string; content: ContentBlock[] } | void = () => undefined,
    extra: Record<string, unknown> = {},
  ): Promise<{ manager: ContextManager; strategy: Probe; ids: string[]; path: string; requests: string[] }> {
    const requests: string[] = [];
    const ids: string[] = [];
    let manager!: ContextManager;
    const membrane = {
      complete: async (req: unknown) => {
        requests.push(JSON.stringify(req));
        const answer = onCall(requests.length, ids, manager);
        if (answer instanceof Error) throw answer;
        if (answer && typeof answer === 'object' && 'stopReason' in answer) return answer;
        const content = Array.isArray(answer) ? answer : [{ type: 'text', text: answer ?? `MEM[${requests.length}]` }];
        return { stopReason: 'end_turn', content };
      },
    };
    const strategy = new Probe({
      compressionModel: 'm', hierarchical: true, headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0,
      targetChunkTokens: 60, autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
    } as never);
    const path = freshPath();
    manager = await ContextManager.open({ path, strategy, membrane: membrane as never, ...extra } as never);
    for (let i = 0; i < 16; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
    await tickUntil(manager, () => strategy.all().length >= 4);
    assert.deepStrictEqual(strategy.all().map((s) => named(ids, s.sourceIds).join(',')),
      ['M0,M1,M2,M3', 'M4,M5,M6,M7', 'M8,M9,M10,M11', 'M12,M13,M14,M15']);
    return { manager, strategy, ids, path, requests };
  }

  const parentOf = (strategy: Probe, requests: string[], content: string): { request: string } | undefined => {
    const child = strategy.all().find((s) => s.content === content)!;
    const parent = strategy.all().find((s) => s.level === 2 && s.sourceIds.includes(child.id));
    const call = parent ? Number(/^MEM\[(\d+)\]$/.exec(parent.content)?.[1]) : NaN;
    return parent ? { request: requests[call - 1]! } : undefined;
  };

  it('a message removed while a merge\'s request is prepared is in no call, and the merge is built again without it', async () => {
    const { manager, strategy, ids, path, requests } = await fourSummaries();
    try {
      let removedBefore = 0;
      strategy.onPrepare = (request) => {
        if (removedBefore > 0 || !JSON.stringify(request).includes('M9 ')) return;
        removedBefore = requests.length + 1;
        manager.removeMessage(ids[9]! as never);
      };
      strategy.mergeAt(2);
      for (let i = 0; i < 30 && !parentOf(strategy, requests, 'MEM[3]'); i++) await manager.tick();
      assert.strictEqual(removedBefore, 6, 'premise: M9 left while the second merge\'s first request was prepared');
      for (const [i, request] of requests.entries()) {
        if (i + 1 >= removedBefore) assert.ok(!request.includes('M9 '), `request ${i + 1} summarizes M9`);
      }
      const written = parentOf(strategy, requests, 'MEM[3]');
      assert.ok(written, 'MEM[3] merged');
      assert.ok(!written.request.includes('M9 ') && written.request.includes('M8 '), 'the merge that was written summarized the rest');
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a message removed while the transport rejects a merge\'s reasoning is not in the retry without it', async () => {
    const rejected = Object.assign(new Error('400: thinking blocks cannot be modified'),
      { type: 'invalid_request', retryable: false, httpStatus: 400 });
    const { manager, strategy, ids, path, requests } = await fourSummaries((call, ids, manager) => {
      if (call === 5) return [{ type: 'thinking', thinking: 'carried reasoning', signature: 'signature' } as never, { type: 'text', text: 'MEM[5]' }];
      if (call === 6) {
        manager.removeMessage(ids[9]! as never);
        return rejected;
      }
    });
    try {
      strategy.mergeAt(2);
      for (let i = 0; i < 30; i++) await manager.tick();
      assert.ok(requests[5]!.includes('carried reasoning') && requests[5]!.includes('M9 '),
        'premise: the second merge\'s request carried reasoning and summarized M9');
      for (const [i, request] of requests.entries()) {
        if (i > 5) assert.ok(!request.includes('M9 '), `request ${i + 1} summarizes M9`);
      }
      assert.ok(requests.length > 6, 'the merge ran again');
      const written = parentOf(strategy, requests, 'MEM[3]');
      assert.ok(written, 'MEM[3] merged');
      assert.ok(!written.request.includes('M9 ') && written.request.includes('M8 '), 'the merge that was written summarized the rest');
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a head message removed while the transport rejects a merge\'s reasoning is not in the retry without it, and the discard counts nothing', async () => {
    const rejected = Object.assign(new Error('400: thinking blocks cannot be modified'),
      { type: 'invalid_request', retryable: false, httpStatus: 400 });
    const { manager, strategy, ids, requests, path } = await chunked(20, (call, ids, manager) => {
      if (call === 5) {
        return { stopReason: 'end_turn', content: [
          { type: 'thinking', thinking: 'carried reasoning', signature: 'signature' } as never, { type: 'text', text: 'MEM[5]' },
        ] };
      }
      if (call === 6) {
        manager.removeMessage(ids[0]! as never);
        return rejected;
      }
    }, {}, { hierarchical: true, headWindowTokens: 60 });
    try {
      await tickUntil(manager, () => strategy.all().length >= 4);
      assert.deepStrictEqual(strategy.all().map((s) => named(ids, s.sourceIds).join(',')),
        ['M1,M2,M3,M4', 'M5,M6,M7,M8', 'M9,M10,M11,M12', 'M13,M14,M15,M16'], 'premise: M0 is the head');
      strategy.mergeAt(2);
      const queue = (strategy as unknown as { mergeQueue: Array<{ attempts?: number }> }).mergeQueue;
      for (let i = 0; i < 30 && requests.length < 6; i++) await manager.tick();
      assert.ok(requests[5]!.includes('carried reasoning') && carries(requests[5]!, 'M0'),
        'premise: the second merge\'s request recalled reasoning and carried M0 as its head');
      assert.strictEqual(requests.length, 6, 'the retry without reasoning was not sent');
      assert.strictEqual(queue[0]?.attempts ?? 0, 0, 'the discard counted an attempt');
      for (let i = 0; i < 30 && strategy.all().filter((s) => s.level === 2).length < 2; i++) await manager.tick();
      for (const [i, request] of requests.entries()) {
        if (i > 5) assert.ok(!carries(request, 'M0'), `request ${i + 1} carries M0`);
      }
      assert.strictEqual(strategy.all().filter((s) => s.level === 2).length, 2, 'the second merge was written');
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a raw message between the head and a merge\'s range, removed while the transport rejects the merge\'s reasoning, is not in the retry without it', async () => {
    const rejected = Object.assign(new Error('400: thinking blocks cannot be modified'),
      { type: 'invalid_request', retryable: false, httpStatus: 400 });
    let mergeAt = 0;
    const { manager, strategy, ids, requests, path } = await chunked(6, (call, ids, manager, request) => {
      if (mergeAt === 0 && carries(request, 'M9') && carries(request, 'M13')) {
        mergeAt = call;
        manager.removeMessage(ids[5]! as never);
        return rejected;
      }
    }, {}, { hierarchical: true });
    try {
      // A raw pin on M5, made before M6 arrives, keeps M5 out of every chunk, so it sits raw
      // between the head and the merges after it, as the raw-middle test above sets it up.
      manager.pinRange(ids[5]! as never, ids[5]! as never, { name: 'keeps M5 raw' } as never);
      for (let i = 6; i < 16; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
      await tickUntil(manager, () => strategy.all().some((s) => s.sourceIds.includes(ids[13]!)));
      assert.deepStrictEqual(strategy.all().filter((s) => s.level === 1).map((s) => named(ids, s.sourceIds).join(',')),
        ['M0,M1,M2,M3', 'M4', 'M6,M7,M8,M9', 'M10,M11,M12,M13'], 'premise: no chunk holds M5');
      strategy.mergeAt(2);
      for (let i = 0; i < 30 && !strategy.all().some((s) => s.level === 2); i++) await manager.tick();
      const recalled = strategy.all().find((s) => s.level === 2);
      assert.ok(recalled, 'premise: the first merge, of the summaries before M5, was written');
      recalled.responseContent = [
        { type: 'thinking', thinking: 'carried reasoning', signature: 'signature' } as never,
        { type: 'text', text: 'MEM[L2]' },
      ];
      for (let i = 0; i < 30 && mergeAt === 0; i++) await manager.tick();
      assert.ok(mergeAt > 0, 'premise: the merge of the last two summaries was asked for');
      const first = requests[mergeAt - 1]!;
      assert.ok(first.includes('carried reasoning') && carries(first, 'M5'),
        'premise: the merge\'s request recalled reasoning and carried M5 raw');
      const merged = () => strategy.all().filter((s) => s.level === 2).length === 2;
      for (let i = 0; i < 30 && !merged(); i++) await manager.tick();
      for (const [i, request] of requests.entries()) {
        if (i >= mergeAt) assert.ok(!carries(request, 'M5'), `request ${i + 1} carries M5`);
      }
      assert.ok(merged(), 'the merge was written');
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a message of thinking alone in a merge\'s range, removed while the transport rejects the merge\'s reasoning, leaves the retry without it to go out', async () => {
    const rejected = Object.assign(new Error('400: thinking blocks cannot be modified'),
      { type: 'invalid_request', retryable: false, httpStatus: 400 });
    let merging = false;
    let mergeCalls = 0;
    let rejectedAt = 0;
    const { manager, strategy, ids, requests, path } = await chunked(0, (call, ids, manager) => {
      if (!merging) return;
      mergeCalls++;
      if (mergeCalls === 1) {
        return { stopReason: 'end_turn', content: [
          { type: 'thinking', thinking: 'carried reasoning', signature: 'signature' } as never, { type: 'text', text: `MEM[${call}]` },
        ] };
      }
      if (mergeCalls === 2) {
        rejectedAt = call;
        manager.removeMessage(ids[9]! as never);
        return rejected;
      }
    }, {}, { hierarchical: true });
    try {
      for (let i = 0; i < 17; i++) {
        ids.push(i === 9
          ? manager.addMessage('assistant', [{ type: 'thinking', thinking: 'a thought', signature: 'signature' } as unknown as ContentBlock])
          : manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
      }
      await tickUntil(manager, () => strategy.all().filter((s) => s.level === 1).length >= 4);
      const holder = strategy.all().filter((s) => s.level === 1)[2]!;
      assert.ok(holder.sourceIds.includes(ids[9]!) && holder.sourceIds.includes(ids[10]!), 'premise: the third summary covers the message of thinking alone');
      merging = true;
      strategy.mergeAt(2);
      for (let i = 0; i < 30 && mergeCalls < 3; i++) await manager.tick();
      const sent = requests[rejectedAt - 1]!;
      assert.ok(rejectedAt > 0 && sent.includes('carried reasoning') && carries(sent, 'M10'),
        'premise: the merge holding it recalled reasoning and was rejected');
      const next = requests[rejectedAt];
      const names = (request: string): string => [...new Set(request.match(/\bM\d+\b/g) ?? [])].sort().join(',');
      assert.ok(next !== undefined && !next.includes('carried reasoning') && names(next) === names(sent),
        `the retry without reasoning went out next: ${next === undefined ? 'nothing' : names(next)} after ${names(sent)}`);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('the answer to a merge request sent before a message it summarizes was removed is kept', async () => {
    const { manager, strategy, ids, path } = await fourSummaries((call, ids, manager) => {
      if (call === 5) manager.removeMessage(ids[2]! as never);
    });
    try {
      strategy.mergeAt(2);
      for (let i = 0; i < 30 && !strategy.all().some((s) => s.level === 2); i++) await manager.tick();
      const parent = strategy.all().find((s) => s.level === 2)!;
      assert.strictEqual(parent.content, 'MEM[5]');
      assert.deepStrictEqual(parent.sourceIds.map((id) => strategy.all().find((s) => s.id === id)!.content), ['MEM[1]', 'MEM[2]']);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a compile places a summary whose first message was removed at its first message still there', async () => {
    const { manager, ids, path } = await fourSummaries();
    try {
      const order = async (): Promise<string[]> => {
        const out = (await manager.compile({ maxTokens: 1_000_000, reserveForResponse: 0 })).messages;
        return [...JSON.stringify(out).matchAll(/MEM\[(\d+)\]/g)].map((m) => `MEM[${m[1]}]`);
      };
      assert.deepStrictEqual(await order(), ['MEM[1]', 'MEM[2]', 'MEM[3]', 'MEM[4]']);
      manager.removeMessage(ids[4]! as never);
      assert.deepStrictEqual(await order(), ['MEM[1]', 'MEM[2]', 'MEM[3]', 'MEM[4]']);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('the combined recall pair\'s label orders its summaries by the same rule', async () => {
    const { manager, strategy, ids, path } = await fourSummaries();
    try {
      manager.removeMessage(ids[4]! as never);
      assert.deepStrictEqual(strategy.labelOrder(context(manager)).map((s) => s.content),
        ['MEM[1]', 'MEM[2]', 'MEM[3]', 'MEM[4]']);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('a summary with no message left goes after the rest in a compile', async () => {
    const { manager, ids, path } = await fourSummaries();
    try {
      for (const i of [4, 5, 6, 7]) manager.removeMessage(ids[i]! as never);
      const out = (await manager.compile({ maxTokens: 1_000_000, reserveForResponse: 0 })).messages;
      assert.deepStrictEqual([...JSON.stringify(out).matchAll(/MEM\[(\d+)\]/g)].map((m) => `MEM[${m[1]}]`),
        ['MEM[1]', 'MEM[3]', 'MEM[4]', 'MEM[2]']);
    } finally {
      await manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  describe('the transition summary', () => {
    for (const how of ['removed', 'hidden by the view\'s filter'] as const) {
      it(`leaves out of its request a head message ${how} before the reset`, async () => {
        const requests: string[] = [];
        const membrane = {
          complete: async (req: unknown) => {
            requests.push(JSON.stringify(req));
            return { stopReason: 'end_turn', content: [{ type: 'text', text: 'Transition summary.' }] };
          },
        };
        const strategy = new Probe({
          compressionModel: 'm', headWindowTokens: 1_000_000, recentWindowTokens: 0, autoTickOnNewMessage: false,
        } as never);
        const viewFilter = (m: StoredMessage): boolean =>
          !m.content.some((b) => b.type === 'text' && (b as { text: string }).text.startsWith('HIDE'));
        const path = freshPath();
        const manager = await ContextManager.open({ path, strategy, membrane: membrane as never, viewFilter } as never);
        try {
          const ids: string[] = [];
          for (let i = 0; i < 4; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
          if (how === 'removed') manager.removeMessage(ids[2]! as never);
          else manager.editMessage(ids[2]! as never, text(`HIDE ${body('M2')}`));
          await manager.resetHeadWindow();
          assert.strictEqual(requests.length, 1);
          assert.ok(carries(requests[0]!, 'M1') && carries(requests[0]!, 'M3'), 'premise: the request carries the head');
          assert.ok(!carries(requests[0]!, 'M2'), `the transition's request carries M2`);
        } finally {
          await manager.close();
          rmSync(path, { recursive: true, force: true });
        }
      });
    }
  });

  describe('the live head\'s start', () => {
    const transitionMembrane = {
      complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'Transition summary.' }] }),
    };
    const open = async (path: string): Promise<{ manager: ContextManager; strategy: Probe }> => {
      const strategy = new Probe({
        compressionModel: 'm', headWindowTokens: 1000, recentWindowTokens: 0, targetChunkTokens: 1_000_000,
        autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
      } as never);
      const manager = await ContextManager.open({ path, strategy, membrane: transitionMembrane as never });
      return { manager, strategy };
    };
    const transitions = (ctx: StrategyContext): number[] =>
      ctx.messageStore.getAll().flatMap((m, i) =>
        m.content.some((c) => c.type === 'text' && (c as { text: string }).text.startsWith('[Topic Transition]')) ? [i] : []);

    it('is found again after a removal and an addition leave the message count as it was', async () => {
      const path = freshPath();
      const { manager, strategy } = await open(path);
      try {
        const ids: string[] = [];
        for (let i = 0; i < 6; i++) ids.push(manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`))));
        await manager.resetHeadWindow('A new topic.');
        manager.addMessage('user', text(body('AFTER0')));
        const ctx = context(manager);
        assert.strictEqual(strategy.headStart(ctx), transitions(ctx)[0]);
        manager.removeMessage(ids[2]! as never);
        manager.addMessage('user', text(body('AFTER1')));
        assert.strictEqual(strategy.headStart(ctx), transitions(ctx)[0]);
      } finally {
        await manager.close();
        rmSync(path, { recursive: true, force: true });
      }
    });

    it('starts where a restart would start it once its start message is removed', async () => {
      const path = freshPath();
      let { manager, strategy } = await open(path);
      try {
        for (let i = 0; i < 4; i++) manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`)));
        await manager.resetHeadWindow('Topic one.');
        for (let i = 4; i < 8; i++) manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`)));
        await manager.resetHeadWindow('Topic two.');
        manager.addMessage('user', text(body('M8')));
        const ctx = context(manager);
        const [first, second] = transitions(ctx);
        assert.strictEqual(strategy.headStart(ctx), second);
        manager.removeMessage(ctx.messageStore.getAll()[second!]!.id as never);
        const live = strategy.headStart(ctx);
        assert.strictEqual(live, first);
        await manager.close();
        ({ manager, strategy } = await open(path));
        assert.strictEqual(strategy.headStart(context(manager)), live);
      } finally {
        await manager.close();
        rmSync(path, { recursive: true, force: true });
      }
    });

    it('starts at the opening once its start message is removed and no transition is left, as a restart starts it', async () => {
      const path = freshPath();
      let { manager, strategy } = await open(path);
      try {
        for (let i = 0; i < 4; i++) manager.addMessage(i % 2 ? 'assistant' : 'user', text(body(`M${i}`)));
        await manager.resetHeadWindow('The only topic change.');
        manager.addMessage('user', text(body('M4')));
        const ctx = context(manager);
        const [only] = transitions(ctx);
        assert.strictEqual(strategy.headStart(ctx), only);
        manager.removeMessage(ctx.messageStore.getAll()[only!]!.id as never);
        assert.strictEqual(strategy.headStart(ctx), 0);
        await manager.close();
        ({ manager, strategy } = await open(path));
        assert.strictEqual(strategy.headStart(context(manager)), 0);
      } finally {
        await manager.close();
        rmSync(path, { recursive: true, force: true });
      }
    });
  });
});
