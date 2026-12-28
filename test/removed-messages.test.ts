import { describe, it } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { ContextManager, AutobiographicalStrategy, KnowledgeStrategy, StoreTopologyError } from '../src/index.js';
import type { StoredMessage, SummaryEntry } from '../src/types/index.js';
import type { StrategyContext } from '../src/types/strategy.js';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';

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
  mergePositions(): Map<string, number> {
    return this.mergePositionIndex();
  }
  readOrder(ctx: StrategyContext): void {
    this.refreshStoreOrder(ctx.messageStore.getAll());
  }
  mergeAt(threshold: number): void {
    (this.config as { mergeThreshold: number }).mergeThreshold = threshold;
    this.checkMergeThreshold();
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
const DROPPED = /skipping stale queue entry, whose merge check found: (\d+ source\(s\); a merge needs at least two|source level mismatch: |source position unresolved |sources are not adjacent in store order \(the strategy's view: the window's order once a host presents\): )/;
const REFUSED = /\[merge-topology\] ⛔ refused/;
const droppedWithWarning = ({ warnings, errors }: { warnings: string[]; errors: string[] }): void => {
  assert.ok(warnings.some((line) => DROPPED.test(line)), 'a warning names what the merge check found');
  assert.ok(!errors.some((line) => REFUSED.test(line)), 'no operator error');
};

describe('removed messages (#321)', () => {
  it('a message removed while its chunk waits is in neither the request nor the summary\'s sources', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
      if (call === 1) manager.removeMessage(ids[4]! as never);
    });
    try {
      await tickUntil(manager, () => requests.length >= 2);
      assert.deepStrictEqual(summarized(requests[0]!), ['M0', 'M1', 'M2', 'M3']);
      assert.ok(!summarized(requests[1]!).includes('M4'), `the second request summarizes ${summarized(requests[1]!)}`);
      assert.strictEqual(summarized(requests[1]!)[0], 'M5');
      for (const s of strategy.all()) assert.ok(!s.sourceIds.includes(ids[4]!), `${s.id} names M4 among its sources`);
      assert.deepStrictEqual(named(ids, strategy.all()[1]!.sourceIds).slice(0, 1), ['M5']);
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

  it('a chunk too thin for a model call, which gets a summary written without one, leaves out a message removed while it waited', async () => {
    const { manager, strategy, ids, requests, path } = await chunked(12, () => undefined, {}, { minChunkCharsForLLM: 100_000 });
    try {
      manager.removeMessage(ids[1]! as never);
      await tickUntil(manager, () => strategy.all().some((s) => s.sourceIds.includes(ids[0]!)));
      assert.strictEqual(requests.length, 0, 'premise: no model call');
      const first = strategy.all().find((s) => s.sourceIds.includes(ids[0]!))!;
      assert.deepStrictEqual(named(ids, first.sourceIds), ['M0', 'M2', 'M3']);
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
        if (i > 0) assert.ok(!summarized(request).includes('M1'), `request ${i + 1} summarizes ${summarized(request)}`);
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
        if (i > 1) assert.ok(!summarized(request).includes('M5'), `request ${i + 1} summarizes ${summarized(request)}`);
      }
      const second = strategy.all().find((s) => s.sourceIds.includes(ids[4]!))!;
      assert.deepStrictEqual(named(ids, second.sourceIds), ['M4', 'M6', 'M7']);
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
      // between the head and the chunks after it. A refused chunk no longer leaves its messages
      // there: the compression quarantine holds them out of later requests.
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

  it('with a predicate whose answer an edit changes, which viewFilter\'s contract forbids, a message hidden while its chunk waits is left out of the next request and of the summary, and the store opens again while it stays hidden', async () => {
    const viewFilter = (m: StoredMessage): boolean =>
      !m.content.some((b) => b.type === 'text' && (b as { text: string }).text.startsWith('HIDE'));
    const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
      if (call === 1) manager.editMessage(ids[5]! as never, text(body('HIDE M5')));
    }, { viewFilter });
    let reopened: ContextManager | undefined;
    try {
      await tickUntil(manager, () => requests.length >= 2 && strategy.all().length >= 2);
      assert.deepStrictEqual(summarized(requests[1]!), ['M4', 'M6', 'M7']);
      assert.deepStrictEqual(named(ids, strategy.all()[1]!.sourceIds), ['M4', 'M6', 'M7']);
      await manager.close();
      const again = new Probe({
        compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
        autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
      } as never);
      reopened = await ContextManager.open({ path, strategy: again, membrane: { complete: async () => ({ stopReason: 'end_turn', content: text('MEM') }) } as never, viewFilter } as never);
      assert.deepStrictEqual(again.all().map((s) => named(ids, s.sourceIds).join(',')), ['M0,M1,M2,M3', 'M4,M6,M7']);
    } finally {
      await manager.close();
      await reopened?.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  for (const route of ['by an edit', 'by a later open that passes no filter'] as const) {
    it(`with a predicate whose answer an edit changes, which viewFilter's contract forbids, a message hidden while its chunk waits and shown again ${route} leaves a store that open refuses under topologyPolicy 'reject', and that 'report' opens`, async () => {
      const viewFilter = (m: StoredMessage): boolean =>
        !m.content.some((b) => b.type === 'text' && (b as { text: string }).text.startsWith('HIDE'));
      const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
        if (call === 1) manager.editMessage(ids[5]! as never, text(body('HIDE M5')));
      }, { viewFilter });
      const config = {
        compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
        autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
      };
      const membrane = { complete: async () => ({ stopReason: 'end_turn', content: text('MEM') }) };
      const filter = route === 'by an edit' ? { viewFilter } : {};
      let reported: ContextManager | undefined;
      try {
        await tickUntil(manager, () => requests.length >= 2 && strategy.all().length >= 2);
        assert.deepStrictEqual(named(ids, strategy.all()[1]!.sourceIds), ['M4', 'M6', 'M7'], 'premise: the summary left M5 out');
        if (route === 'by an edit') manager.editMessage(ids[5]! as never, text(body('M5')));
        await manager.close();
        await assert.rejects(
          ContextManager.open({ path, strategy: new Probe({ ...config, topologyPolicy: 'reject' } as never), membrane: membrane as never, ...filter } as never),
          StoreTopologyError,
        );
        const opened = new Probe({ ...config, topologyPolicy: 'report' } as never);
        reported = await ContextManager.open({ path, strategy: opened, membrane: membrane as never, ...filter } as never);
        assert.strictEqual(opened.getTopologyViolations().length, 1, 'the one summary that left M5 out');
      } finally {
        await manager.close();
        await reported?.close();
        rmSync(path, { recursive: true, force: true });
      }
    });

    it(`with a predicate whose answer an edit changes, which viewFilter's contract forbids, a message hidden while its chunk waits and shown again ${route}, in presented mode, leaves a store that an open under topologyPolicy 'reject' opens, dropping the summary that left it out, unless the open is audit-only`, async () => {
      const viewFilter = (m: StoredMessage): boolean =>
        !m.content.some((b) => b.type === 'text' && (b as { text: string }).text.startsWith('HIDE'));
      const { manager, strategy, ids, requests, path } = await chunked(12, (call, ids, manager) => {
        if (call === 1) manager.editMessage(ids[5]! as never, text(body('HIDE M5')));
      }, { viewFilter });
      manager.presentRows(ids as never);
      const config = {
        compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, l1HoldbackChunks: 0, targetChunkTokens: 60,
        autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
      };
      const membrane = { complete: async () => ({ stopReason: 'end_turn', content: text('MEM') }) };
      const filter = route === 'by an edit' ? { viewFilter } : {};
      let reopened: ContextManager | undefined;
      try {
        assert.strictEqual(manager.windowMode(), 'presented', 'premise: the host presented the rows');
        await tickUntil(manager, () => requests.length >= 2 && strategy.all().length >= 2);
        assert.deepStrictEqual(named(ids, strategy.all()[1]!.sourceIds), ['M4', 'M6', 'M7'], 'premise: the summary left M5 out');
        if (route === 'by an edit') manager.editMessage(ids[5]! as never, text(body('M5')));
        await manager.close();
        await assert.rejects(
          ContextManager.open({ path, strategy: new Probe({ ...config, topologyPolicy: 'reject', auditOnly: true } as never), membrane: membrane as never, ...filter } as never),
          StoreTopologyError,
        );
        const again = new Probe({ ...config, topologyPolicy: 'reject' } as never);
        const { warnings } = await logged(async () => {
          reopened = await ContextManager.open({ path, strategy: again, membrane: membrane as never, ...filter } as never);
        });
        assert.deepStrictEqual(again.all().map((s) => named(ids, s.sourceIds).join(',')), ['M0,M1,M2,M3'], 'the summary that left M5 out is dropped');
        assert.strictEqual(again.getTopologyViolations().length, 0);
        assert.ok(warnings.some((line) => line.includes('the window holds the leaves of 1 summary apart')), 'the open says what it dropped');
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
