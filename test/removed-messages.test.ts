import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import type { ContentBlock } from '@animalabs/membrane';
import { ContextManager, AutobiographicalStrategy, CompressionWithdrawn, KnowledgeStrategy, PassthroughStrategy } from '../src/index.js';
import type { StoredMessage, SummaryEntry } from '../src/types/index.js';
import { FOLDING_MODES } from './_harness/folding-modes.js';

const MARKER = 'You will soon form a new memory';
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const body = (i: number): ContentBlock[] => text(`M${i} ${'word '.repeat(18)}`);
const REFUSED = { stopReason: 'refusal', content: [] };
const EMPTY = { stopReason: 'end_turn', content: [] };
const BLOCKED = { type: 'safety', providerErrorCode: 'cyber_policy' };
const signed = (sig = 'zz-sig'): ContentBlock[] => [{ type: 'thinking', thinking: 'zz '.repeat(30), signature: sig }] as unknown as ContentBlock[];
const call = (payload: string, id = 'u'): ContentBlock[] => [{ type: 'tool_use', id, name: 'look', input: { q: `${payload} ${'word '.repeat(18)}` } }] as unknown as ContentBlock[];
const result = (payload: string, id = 'u'): ContentBlock[] => [{ type: 'tool_result', toolUseId: id, content: `${payload} ${'word '.repeat(18)}` }] as unknown as ContentBlock[];

class Probe extends AutobiographicalStrategy {
  all(): SummaryEntry[] {
    return this.summaries;
  }
}

interface Agent { manager: ContextManager; strategy: Probe }
interface Scene {
  ids: string[];
  requests: string[];
  /** Answers call n (from 1); nothing answers it with the text `MEMn`. */
  onCall: (n: number) => unknown;
  open(config?: Record<string, unknown>, extra?: Record<string, unknown>): Promise<Agent>;
  add(manager: ContextManager, count: number): void;
  /** Declares the tool `look` and adds these messages, from the user and the assistant in turn unless `from` says so. */
  addAll(manager: ContextManager, contents: ContentBlock[][], from?: string[]): void;
  names(ids: readonly string[]): string;
  /** The messages request n (from 1) asks a summary of. */
  asked(n: number): string;
  carries(n: number, name: string): boolean;
  /** The stored first-level summaries' sources. */
  stored(agent: Agent): string[];
  closeAll(): Promise<void>;
}

/** One store, any number of agents opened on it, one fake summarizer. Chunks are four messages each. */
async function scene(run: (s: Scene) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'removed-messages-'));
  const store = JsStore.openOrCreate({ path: join(dir, 'store') });
  const managers: ContextManager[] = [];
  const s: Scene = {
    ids: [], requests: [], onCall: () => undefined,
    async open(config = {}, { strategy: Strategy = Probe, ...extra } = {}) {
      const strategy = new (Strategy as typeof Probe)({
        compressionModel: 'm', headWindowTokens: 1, recentWindowTokens: 0, targetChunkTokens: 60, minChunkCharsForLLM: 0,
        autoTickOnNewMessage: false, l1HoldbackChunks: 0, mergeThreshold: 99, ...config,
      } as never);
      const manager = await ContextManager.open({ store, strategy, membrane: membrane as never, ...extra } as never);
      managers.push(manager);
      return { manager, strategy };
    },
    add(manager, count) {
      for (let k = 0; k < count; k++) s.ids.push(manager.addMessage(s.ids.length % 2 ? 'assistant' : 'user', body(s.ids.length)));
    },
    addAll(manager, contents, from) {
      (manager as unknown as { setToolDefinitions(tools: unknown[]): void }).setToolDefinitions([{ name: 'look', description: '', inputSchema: { type: 'object', properties: {} } }]);
      for (const [i, content] of contents.entries()) s.ids.push(manager.addMessage(from?.[i] ?? (s.ids.length % 2 ? 'assistant' : 'user'), content));
    },
    names: (ids) => ids.map((id) => s.ids.indexOf(id)).join(','),
    asked: (n) => {
      const request = s.requests[n - 1]!;
      return [...new Set(request.slice(request.indexOf(MARKER)).match(/\bM\d+\b/g) ?? [])].join(',').replaceAll('M', '');
    },
    carries: (n, name) => new RegExp(`\\b${name}\\b`).test(s.requests[n - 1]!),
    stored: (agent) => (store.getStateJson((agent.strategy as unknown as { summariesStateId: string }).summariesStateId) as SummaryEntry[])
      .filter((x) => x.level === 1).map((x) => s.names(x.sourceIds)),
    async closeAll() {
      for (const manager of managers.splice(0)) await manager.close();
    },
  };
  const membrane = {
    complete: async (request: unknown) => {
      const n = s.requests.push(JSON.stringify(request));
      return (await s.onCall(n)) ?? { stopReason: 'end_turn', content: text(`MEM${n}`) };
    },
  };
  try {
    await run(s);
  } finally {
    await s.closeAll();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** No request from number `from` on carries the name anywhere, the history before the chunk included. */
const absent = (s: Scene, name: string, from = 1): void => {
  for (let n = from; n <= s.requests.length; n++) assert.ok(!s.carries(n, name), `request ${n} carries ${name}`);
};
const allAsked = (s: Scene): string[] => s.requests.map((_, i) => s.asked(i + 1));
const compiled = async ({ manager }: Agent): Promise<string> =>
  JSON.stringify(await manager.compile({ maxTokens: 1e6, reserveForResponse: 0 }));

describe('removed messages (#321)', () => {
  for (const [name, mode] of FOLDING_MODES) {
    it(`a message removed while its chunk waits is in no request, and the summary keeps the chunk's sources (${name})`, () => scene(async (s) => {
      const a = await s.open({ ...mode, mergeThreshold: 2 });
      s.add(a.manager, 12);
      s.onCall = (n) => { if (n === 1) a.manager.removeMessage(s.ids[5]! as never); };
      for (let i = 0; i < 6; i++) await a.manager.tick();
      assert.deepStrictEqual(allAsked(s).slice(0, 2), ['0,1,2,3', '4,6,7']);
      assert.ok(s.requests.length >= 4, 'premise: a merge ran too');
      absent(s, 'M5', 2);
      assert.deepStrictEqual(s.stored(a), ['0,1,2,3', '4,5,6,7', '8,9,10,11']);
      await s.closeAll();
      assert.ok(!/\bM5\b/.test(await compiled(await s.open({ ...mode, mergeThreshold: 2 }))), 'the store opens and compiles');
    }));
  }

  it('a message the view\'s filter hides while its chunk waits is not in the chunk\'s request', () => scene(async (s) => {
    const viewFilter = (m: StoredMessage): boolean => !m.content.some((b) => b.type === 'text' && b.text.startsWith('HIDE'));
    const a = await s.open({}, { viewFilter });
    s.add(a.manager, 4);
    a.manager.editMessage(s.ids[1]! as never, text(`HIDE M1 ${'word '.repeat(18)}`));
    await a.manager.tick();
    assert.deepStrictEqual(allAsked(s), ['0,2,3']);
    absent(s, 'HIDE');
    absent(s, 'M1');
  }));

  it('what is left of a chunk is asked about, however short; a chunk too short from the start gets its note, as before', () => scene(async (s) => {
    const a = await s.open({ minChunkCharsForLLM: 300 });
    s.add(a.manager, 4);
    a.manager.removeMessages(s.ids[1]! as never, s.ids[3]! as never);
    await a.manager.tick();
    assert.deepStrictEqual(allAsked(s), ['0']);
    absent(s, 'M1');
    assert.deepStrictEqual(a.strategy.all().map((x) => x.content), ['MEM1']);
    const b = await s.open({ minChunkCharsForLLM: 500 }, { namespace: 'other' });
    s.add(b.manager, 4);
    b.manager.removeMessage(s.ids[5]! as never);
    for (let i = 0; i < 3; i++) await b.manager.tick();
    assert.strictEqual(s.requests.length, 1);
    assert.match(b.strategy.all()[0]!.content, /^\(A quiet stretch: 4 messages/);
  }));

  for (const [name, contents] of [
    ['', [body(0), body(1), body(2), body(3)]],
    [', a tool call and its result among them', [body(0), body(1), call('M2'), result('M3')]],
  ] as const) {
    it(`a chunk with no message left gets the quiet-stretch note without a call, and the next chunk is compressed${name}`, () => scene(async (s) => {
      const a = await s.open();
      s.addAll(a.manager, [...contents]);
      s.add(a.manager, 4);
      a.manager.removeMessages(s.ids[0]! as never, s.ids[3]! as never);
      const [chunk] = (a.strategy as unknown as { chunks: Array<{ recordId: string }> }).chunks;
      await assert.rejects(a.manager.exportMemoryRequest({ chunkRecordId: chunk!.recordId }), /is a quiet stretch/);
      await a.manager.tick();
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['4,5,6,7']);
      for (const gone of ['M0', 'M1', 'M2', 'M3']) absent(s, gone);
      assert.match(a.strategy.all()[0]!.content, /^\(A quiet stretch: 4 messages/);
      assert.deepStrictEqual(s.stored(a), ['0,1,2,3', '4,5,6,7']);
      assert.strictEqual(a.strategy.getCompressionDebt().pendingChunks, 0);
    }));
  }

  it('the summary of a chunk whose one lived message was removed is asked for and stamped as witnessed', () => scene(async (s) => {
    const a = await s.open({ witnessedBeforeSequence: 0, identityReminder: 'LIVED', witnessedIdentityReminder: 'INHERITED' });
    s.add(a.manager, 4);
    (a.strategy as unknown as { config: { witnessedBeforeSequence: number } }).config.witnessedBeforeSequence =
      Number(a.manager.getMessage(s.ids[3]! as never)!.sequence);
    a.manager.removeMessage(s.ids[3]! as never);
    await a.manager.tick();
    assert.ok(s.requests[0]!.includes('INHERITED') && !s.requests[0]!.includes('LIVED'));
    assert.strictEqual(a.strategy.all()[0]!.witnessed, true);
  }));

  it('the pieces of a split chunk leave the message out, and their ranges count the summary\'s sources', () => scene(async (s) => {
    const a = await s.open({ compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionSplitFallback: true });
    s.add(a.manager, 4);
    a.manager.removeMessage(s.ids[1]! as never);
    s.onCall = (n) => (s.asked(n).split(',').length > 1 ? REFUSED : undefined);
    await a.manager.tick();
    absent(s, 'M1');
    const [entry] = a.strategy.all();
    const { parts } = entry!.stitched as { parts: Array<{ range: [number, number] }> };
    assert.deepStrictEqual(parts.map(({ range }) => s.names([entry!.sourceIds[range[0]]!, entry!.sourceIds[range[1]]!])), ['0,0', '2,2', '3,3']);
  }));

  it('a merge and a transition summary leave out what was removed before them, as before', () => scene(async (s) => {
    const a = await s.open({ mergeThreshold: 2 });
    s.add(a.manager, 8);
    s.onCall = (n) => { if (n === 2) a.manager.removeMessage(s.ids[1]! as never); };
    for (let i = 0; i < 3; i++) await a.manager.tick();
    assert.strictEqual(s.requests.length, 3, 'premise: the merge ran');
    assert.ok(s.carries(3, 'M2') && !s.carries(3, 'M1'), 'the merge carries M1');
    const b = await s.open({ headWindowTokens: 1_000_000 }, { namespace: 'other' });
    s.add(b.manager, 2);
    b.manager.removeMessage(s.ids[8]! as never);
    await b.manager.resetHeadWindow();
    assert.ok(s.carries(4, 'M9') && !s.carries(4, 'M8'), 'the transition carries M8');
  }));

  describe('a message with a tool call or result is sent as before, removed or not', () => {
    it('a call and its result stay together when one of them is removed, and a removed text beside them is left out', () => scene(async (s) => {
      const a = await s.open();
      s.addAll(a.manager, [body(0), call('M1'), result('M2'), body(3)]);
      a.manager.removeMessages(s.ids[0]! as never, s.ids[1]! as never);
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['1,2,3']);
      absent(s, 'M0');
    }));

    for (const [lost, name] of [[[1, 2], 'the first result and the second call'], [[2], 'the second call']] as const) {
      it(`two calls with one id each keep their own result with ${name} removed`, () => scene(async (s) => {
        const a = await s.open();
        s.addAll(a.manager, [call('M0'), result('M1'), call('M2'), result('M3')], ['assistant', 'user', 'assistant', 'user']);
        for (const i of lost) a.manager.removeMessage(s.ids[i]! as never);
        await a.manager.tick();
        const { messages } = JSON.parse(s.requests[0]!) as { messages: Array<{ content: ContentBlock[] }> };
        const blocks = messages.flatMap((m) => m.content).filter((b) => b.type !== 'text');
        assert.deepStrictEqual(blocks.map((b) => `${b.type} ${/\bM\d\b/.exec(JSON.stringify(b))![0]}`), ['tool_use M0', 'tool_result M1', 'tool_use M2', 'tool_result M3']);
      }));
    }

    for (const minChunkCharsForLLM of [0, 200]) {
      it(`a result whose call is pinned in the history before the chunk is asked about with it (minimum length ${minChunkCharsForLLM})`, () => scene(async (s) => {
        const a = await s.open({ minChunkCharsForLLM });
        s.addAll(a.manager, [call('M0 FINDME')], ['assistant']);
        a.manager.pinRange(s.ids[0]! as never, s.ids[0]! as never);
        s.addAll(a.manager, [result('M1 RESULT'), body(2), signed('zz-1'), signed('zz-2')], ['user', 'user', 'assistant', 'assistant']);
        const [chunk] = (a.strategy as unknown as { chunks: Array<{ recordId: string; messages: Array<{ id: string }> }> }).chunks;
        assert.strictEqual(s.names(chunk!.messages.map((m) => m.id)), '1,2,3,4', 'premise: the call is in front of the chunk');
        a.manager.removeMessage(s.ids[2]! as never);
        const { request } = await a.manager.exportMemoryRequest({ chunkRecordId: chunk!.recordId });
        await a.manager.tick();
        for (const sent of [JSON.stringify(request), s.requests[0]!]) assert.ok(sent.includes('FINDME') && sent.includes('RESULT') && !/\bM2\b/.test(sent));
        assert.deepStrictEqual(a.strategy.all().map((x) => x.content), ['MEM1']);
      }));
    }

    it('the pieces of a split chunk keep the pair, so no summary is made of a piece that shows nothing', () => scene(async (s) => {
      const a = await s.open({
        minChunkCharsForLLM: 200, compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true,
        compressionSplitFallback: true, compressionSplitPlaceholder: true,
      });
      s.addAll(a.manager, [body(0), body(1), call('M2'), result('M3')]);
      a.manager.removeMessage(s.ids[2]! as never);
      s.onCall = (n) => (s.asked(n) === '' ? { stopReason: 'end_turn', content: text('REMEMBERED') } : REFUSED);
      for (let i = 0; i < 3; i++) await a.manager.tick();
      assert.ok(allAsked(s).includes('2,3'), 'premise: the pair was asked about as a piece');
      assert.ok(!allAsked(s).includes(''), 'a request shows nothing');
      assert.deepStrictEqual(a.strategy.all(), []);
    }));
  });

  // A turn is one go at compressing a chunk, with every request it makes.
  describe('each turn of a chunk looks at what is left', () => {
    const NOT_NOW = { type: 'rate_limit', retryable: true, providerAdmission: 'deferred', retryAfterMs: 0 };

    it('a message removed during a turn is in its later requests, as before; one removed before it stays out', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      a.manager.removeMessage(s.ids[0]! as never);
      s.onCall = (n) => { if (n === 1) { a.manager.removeMessage(s.ids[1]! as never); return EMPTY; } };
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['1,2,3', '1,2,3']);
      absent(s, 'M0');
      assert.deepStrictEqual(s.stored(a), ['0,1,2,3']);
    }));

    for (const [name, error] of [
      ['the provider failed', { type: 'overloaded', retryable: true, httpStatus: 529 }],
      ['the caller\'s admission held the request back', NOT_NOW],
    ] as const) {
      it(`a message removed after ${name} is not in the next turn`, () => scene(async (s) => {
        const a = await s.open();
        s.add(a.manager, 4);
        s.onCall = (n) => { if (n === 1) throw Object.assign(new Error('not now'), error); };
        await assert.rejects(a.manager.tick(), /not now/);
        a.manager.removeMessage(s.ids[1]! as never);
        (a.strategy as unknown as { compressionPause: unknown }).compressionPause = null;
        await a.manager.tick();
        assert.deepStrictEqual(allAsked(s), ['0,1,2,3', '0,2,3']);
        absent(s, 'M1', 2);
      }));
    }

    it('the run on the fallback model after a policy block leaves out what the turn left out, and doesn\'t look again', () => scene(async (s) => {
      const a = await s.open({ compressionFallbackModel: 'other' });
      s.add(a.manager, 4);
      a.manager.removeMessage(s.ids[0]! as never);
      s.onCall = (n) => {
        if (n !== 1) return;
        a.manager.removeMessage(s.ids[1]! as never);
        throw Object.assign(new Error('blocked'), BLOCKED);
      };
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['1,2,3', '1,2,3']);
      assert.ok(s.requests[1]!.includes('"model":"other"'));
      absent(s, 'M0');
    }));

    const IMPORTANT = text(`IMPORTANT ${'changed '.repeat(60)}`);
    it('a hold placed and messages removed before a policy block: the chunk waits, and is asked about once released', () => scene(async (s) => {
      const a = await s.open({ minChunkCharsForLLM: 200, compressionFallbackModel: 'other' });
      s.add(a.manager, 4);
      s.onCall = (n) => {
        if (n !== 1) return;
        a.manager.holdCompression([s.ids[1]! as never]);
        a.manager.removeMessages(s.ids[2]! as never, s.ids[3]! as never);
        throw Object.assign(new Error('blocked'), BLOCKED);
      };
      await a.manager.tick();
      assert.deepStrictEqual(a.strategy.all(), [], 'nothing is written while the hold stands');
      a.manager.editMessage(s.ids[1]! as never, IMPORTANT);
      a.manager.releaseCompression([s.ids[1]! as never]);
      await a.manager.tick();
      assert.ok(s.requests.at(-1)!.includes('IMPORTANT'), 'the edited message is asked about');
      absent(s, 'M2', s.requests.length);
      assert.strictEqual(a.strategy.all().length, 1);
    }));

    it('a row edited and presented again before a policy block is not covered by a note over its old place', () => scene(async (s) => {
      const config = { minChunkCharsForLLM: 300, compressionFallbackModel: 'other' };
      const a = await s.open(config);
      s.add(a.manager, 4);
      s.onCall = (n) => {
        if (n !== 1) return;
        a.manager.removeMessage(s.ids[1]! as never);
        a.manager.presentRows([s.ids[0]!, s.ids[2]!, s.ids[3]!] as never);
        a.manager.retractRows([s.ids[3]!] as never);
        a.manager.editMessage(s.ids[3]! as never, IMPORTANT);
        a.manager.presentRows([s.ids[3]!] as never);
        throw Object.assign(new Error('blocked'), BLOCKED);
      };
      for (let i = 0; i < 2; i++) await a.manager.tick();
      assert.deepStrictEqual(s.stored(a), ['0,2']);
      assert.ok((await compiled(a)).includes('IMPORTANT'));
      await s.closeAll();
      assert.ok((await compiled(await s.open(config))).includes('IMPORTANT'), 'after a reopen too');
    }));

    for (const [name, config, last] of [
      ['', {}, []],
      // Its request shows what is left too, so each change is a new kind of request to the quarantine's cap.
      [' (with the source-only fallback)', { compressionSourceOnlyFallback: true }, ['0', '0']],
    ] as const) {
      it(`a refused chunk is asked about one more round for each change of what is left, not one a tick${name}`, () => scene(async (s) => {
        const a = await s.open({ compressionRefusalCurveFallbacks: 0, ...config });
        s.add(a.manager, 4);
        s.onCall = () => REFUSED;
        /** Three ticks with the chunk in the queue. */
        const round = async (): Promise<string[]> => {
          const before = s.requests.length;
          for (let i = 0; i < 3; i++) {
            (a.strategy as unknown as { compressionQueue: number[] }).compressionQueue = [0];
            await a.manager.tick();
          }
          return allAsked(s).slice(before);
        };
        const calls = last.length || 1;
        assert.deepStrictEqual([await round(), await round()], [Array(calls).fill('0,1,2,3'), []], 'nothing lost: one round');
        a.manager.removeMessage(s.ids[1]! as never);
        assert.deepStrictEqual([await round(), await round()], [Array(calls).fill('0,2,3'), []]);
        absent(s, 'M1', calls + 1);
        a.manager.removeMessage(s.ids[2]! as never);
        assert.deepStrictEqual([await round(), await round()], [Array(calls).fill('0,3'), []]);
        a.manager.removeMessage(s.ids[3]! as never);
        assert.deepStrictEqual([await round(), await round()], [last, []], 'three refused shapes of one kind hold the chunk, as before');
      }));
    }

    it('a call withdrawn after the branch moved changes nothing on the other branch', async () => {
      for (const error of [new CompressionWithdrawn(), Object.assign(new Error('not now'), NOT_NOW)]) {
        for (const loses of [false, true]) await scene(async (s) => {
          const a = await s.open({ compressionRefusalCurveFallbacks: 0 });
          s.add(a.manager, 4);
          let withdraw!: (error: Error) => void;
          const held = new Promise((_, reject) => { withdraw = reject; });
          s.onCall = (n) => (n === 1 ? held : REFUSED);
          const old = a.manager.tick().catch(() => undefined);
          while (s.requests.length === 0) await new Promise((resolve) => setImmediate(resolve));
          await a.manager.fork('other');
          await a.manager.tick();
          s.add(a.manager, 1);
          if (loses) a.manager.removeMessage(s.ids[1]! as never);
          withdraw(error);
          await old;
          for (let i = 0; i < 4; i++) await a.manager.tick();
          // Main's two requests, and with a message lost the one more that costs.
          assert.deepStrictEqual(allAsked(s), ['0,1,2,3', '0,1,2,3', ...(loses ? ['0,2,3'] : [])]);
          if (loses) absent(s, 'M1', 3);
        });
      }
    });

    it('a request answered after the branch moved decides nothing on the other branch', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      const start = a.manager.currentBranch().name;
      await a.manager.fork('other');
      s.onCall = async (n) => { if (n === 1) { await a.manager.switchBranch(start); return REFUSED; } };
      await a.manager.tick();
      a.manager.removeMessage(s.ids[1]! as never);
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['0,1,2,3', '0,2,3']);
      absent(s, 'M1', 2);
    }));

    it('a chunk cut again over the same messages, one edited since, leaves out what is gone', () => scene(async (s) => {
      const a = await s.open({ compressionRefusalCurveFallbacks: 0 });
      s.add(a.manager, 4);
      a.manager.presentRows(s.ids as never);
      const b = await s.open({}, { strategy: PassthroughStrategy, namespace: 'other' });
      s.onCall = (n) => (n === 1 ? REFUSED : undefined);
      await a.manager.tick();
      a.manager.retractRows(s.ids as never);
      a.manager.editMessage(s.ids[1]! as never, body(99));
      a.manager.presentRows(s.ids as never);
      b.manager.removeMessage(s.ids[1]! as never);
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['0,1,2,3', '0,2,3']);
      absent(s, 'M1', 2);
      absent(s, 'M99');
    }));

    describe('after a recorded rejection of a request\'s reasoning', () => {
      /** The second chunk's request was rejected for the first summary's reasoning, and the store is open again. */
      const resumed = (run: (s: Scene, a: Agent) => Promise<void>) => scene(async (s) => {
        const first = await s.open();
        s.add(first.manager, 8);
        s.onCall = (n) => {
          if (n === 1) return { stopReason: 'end_turn', content: [{ type: 'thinking', thinking: 'zz carried', signature: 'zz-sig' }, ...text('MEM1')], usage: { inputTokens: 80, outputTokens: 20 } };
          if (n === 2) throw Object.assign(new Error('400: thinking blocks cannot be modified'), { type: 'invalid_request', retryable: false, httpStatus: 400 });
          if (n === 3) throw new CompressionWithdrawn();
        };
        await first.manager.tick();
        await first.manager.tick().catch(() => undefined);
        assert.deepStrictEqual(allAsked(s), ['0,1,2,3', '4,5,6,7', '4,5,6,7'], 'premise: rejected, then withdrawn');
        await s.closeAll();
        await run(s, await s.open());
      });
      const chunkOf = (a: Agent): string => (a.strategy as unknown as { chunks: Array<{ recordId: string; compressed: boolean }> }).chunks.find((c) => !c.compressed)!.recordId;

      it('an export decides nothing for the next tick, and its text is refused once a message left', () => resumed(async (s, a) => {
        const { item, request } = await a.manager.exportMemoryRequest({ chunkRecordId: chunkOf(a) });
        assert.ok(/\bM5\b/.test(JSON.stringify(request)) && !JSON.stringify(request).includes('zz carried'), 'premise: the stripped request');
        a.manager.removeMessage(s.ids[5]! as never);
        await assert.rejects(a.manager.importExternalMemory(item, 'verbatim M5', { by: 'human' }, { apply: true }), /export its request again/);
        await a.manager.tick();
        assert.strictEqual(s.asked(4), '4,6,7');
        absent(s, 'M5', 4);
      }));

      it('a request held back decides nothing for the next tick', () => resumed(async (s, a) => {
        s.onCall = (n) => { if (n === 4) throw new CompressionWithdrawn(); };
        await a.manager.tick().catch(() => undefined);
        a.manager.removeMessage(s.ids[5]! as never);
        await a.manager.tick();
        assert.deepStrictEqual(allAsked(s).slice(3), ['4,5,6,7', '4,6,7']);
        absent(s, 'M5', 5);
      }));
    });

    it('an exported request decides nothing for the next tick', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      a.manager.removeMessage(s.ids[0]! as never);
      const { chunks } = a.strategy as unknown as { chunks: Array<{ recordId: string }> };
      const { item, request } = await a.manager.exportMemoryRequest({ chunkRecordId: chunks[0]!.recordId });
      assert.strictEqual(s.names(item.sourceIds), '0,1,2,3');
      assert.ok(!/\bM0\b/.test(JSON.stringify(request)) && /\bM1\b/.test(JSON.stringify(request)));
      a.manager.removeMessage(s.ids[1]! as never);
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['2,3']);
      absent(s, 'M0');
      absent(s, 'M1');
    }));
  });

  describe('as before the change', () => {
    for (const [name, mode] of [FOLDING_MODES[0]!, FOLDING_MODES.at(-1)!]) {
      it(`a row another manager presents again, edited, during the request is in no stored summary under its old text (${name})`, () => scene(async (s) => {
        const a = await s.open({ ...mode, mergeThreshold: 2 });
        s.add(a.manager, 8);
        a.manager.presentRows(s.ids as never);
        const b = await s.open({}, { strategy: PassthroughStrategy });
        s.onCall = (n) => {
          if (n !== 1) return;
          b.manager.retractRows([s.ids[3]! as never]);
          b.manager.editMessage(s.ids[3]! as never, body(99));
          b.manager.presentRows([s.ids[3]! as never]);
          return EMPTY;
        };
        for (let i = 0; i < 5; i++) await a.manager.tick();
        assert.deepStrictEqual(s.stored(a), ['0,1,2', '4,5,6,7']);
        assert.match(await compiled(a), /\bM99\b/);
      }));
    }

    it('two managers whose chunks lost different messages write one summary', () => scene(async (s) => {
      const a = await s.open();
      const b = await s.open();
      s.add(b.manager, 4);
      b.manager.removeMessages(s.ids[0]! as never, s.ids[3]! as never);
      s.add(a.manager, 4);
      await b.manager.compile();
      a.manager.removeMessage(s.ids[5]! as never);
      await a.manager.tick();
      a.manager.removeMessage(s.ids[6]! as never);
      await b.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['4,6,7']);
      absent(s, 'M5');
      assert.deepStrictEqual(s.stored(a), ['4,5,6,7']);
    }));

    it('a summary whose chunk record failed to be marked is found after another removal', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      const b = await s.open();
      a.manager.removeMessage(s.ids[1]! as never);
      const store = a.manager.getStore() as unknown as { editStateItem(id: string, ...rest: unknown[]): unknown };
      const own = store.editStateItem;
      store.editStateItem = function (id, ...rest) {
        if (id.includes('chunks')) throw new Error('write failed');
        return own.call(this, id, ...rest);
      };
      try {
        await a.manager.tick().catch(() => undefined);
      } finally {
        store.editStateItem = own;
      }
      a.manager.removeMessage(s.ids[2]! as never);
      for (let i = 0; i < 3; i++) await b.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['0,2,3']);
      absent(s, 'M1');
      assert.deepStrictEqual(s.stored(b), ['0,1,2,3']);
    }));

    for (const window of [2, 80]) {
      it(`a head message removed during a split's piece changes nothing about the split (window of ${window} calls)`, () => scene(async (s) => {
        const a = await s.open({
          headWindowTokens: 60, compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionSplitFallback: true,
          compressionSplitMaxCallsPerChunk: 2, compressionSplitMaxCallsPer10Min: window,
        });
        s.add(a.manager, 5);
        s.onCall = (n) => {
          if (n === 3) a.manager.removeMessage(s.ids[0]! as never);
          return s.asked(n).split(',').length >= 3 ? REFUSED : undefined;
        };
        for (let i = 0; i < 6; i++) await a.manager.tick();
        assert.deepStrictEqual(allAsked(s), ['1,2,3,4', '1,2,3,4', '1,2', '3,4']);
        assert.deepStrictEqual([s.stored(a), a.strategy.getCompressionDebt().pendingChunks], [['1,2,3,4'], 0]);
      }));
    }

    it('KnowledgeStrategy still sends a message removed while its chunk waits (#566)', () => scene(async (s) => {
      const a = await s.open({ maxSynthesisChunkTokens: 80 }, { strategy: KnowledgeStrategy });
      s.add(a.manager, 12);
      a.manager.removeMessage(s.ids[1]! as never);
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['0,1,2,3']);
    }));
  });
});
