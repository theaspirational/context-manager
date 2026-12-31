import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { JsStore } from '@animalabs/chronicle';
import type { ContentBlock } from '@animalabs/membrane';
import { ContextManager, AutobiographicalStrategy, KnowledgeStrategy, PassthroughStrategy, getMintRequestPreimageBytes } from '../src/index.js';
import type { StoredMessage, SummaryEntry } from '../src/types/index.js';
import { FOLDING_MODES } from './_harness/folding-modes.js';

const MARKER = 'You will soon form a new memory';
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const body = (i: number): ContentBlock[] => text(`M${i} ${'word '.repeat(18)}`);
const REFUSED = { stopReason: 'refusal', content: [] };
const LINE = '[This message was deleted.]';
const signed = (sig = 'zz-sig'): ContentBlock[] => [{ type: 'thinking', thinking: 'zz '.repeat(30), signature: sig }] as unknown as ContentBlock[];
const call = (payload: string, id = 'u'): ContentBlock[] => [{ type: 'tool_use', id, name: 'look', input: { q: `${payload} ${'word '.repeat(18)}` } }] as unknown as ContentBlock[];
const result = (payload: string, id = 'u'): ContentBlock[] => [{ type: 'tool_result', toolUseId: id, content: `${payload} ${'word '.repeat(18)}` }] as unknown as ContentBlock[];

/** Every rung that splits a refused chunk. */
const SPLIT = { compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionSplitFallback: true };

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
  /** What request n shows of them, each block by its first word, a removed message's line as `-`; `|` parts the API's messages. */
  shown(n: number): string;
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
    shown(n) {
      const { messages } = JSON.parse(s.requests[n - 1]!) as { messages: Array<{ content: Array<Record<string, unknown>> }> };
      const from = messages.map((m) => JSON.stringify(m).includes(MARKER)).lastIndexOf(true);
      return messages.slice(from + 1, -1).map((m) => m.content.filter((b) => b.text !== '\n\n---\n\n').map((b) =>
        (b.text === LINE ? '-' : b.type === 'text' ? String(b.text).split(' ')[0] : `${String(b.type)}:${/\bM\d+\b/.exec(JSON.stringify(b))?.[0] ?? ''}`)).join(' ')).join(' | ');
    },
    carries: (n, name) => new RegExp(`\\b${name}\\b`).test(s.requests[n - 1]!),
    stored: (agent) => (store.getStateJson((agent.strategy as unknown as { summariesStateId: string }).summariesStateId) as SummaryEntry[])
      .filter((x) => x.level === 1).map((x) => s.names(x.sourceIds)),
    async closeAll() {
      for (const manager of managers.splice(0)) await manager.close();
    },
  };
  /** Requests with something on them that JSON doesn't show: a clone has no symbol keys. */
  const marked: number[] = [];
  const membrane = {
    complete: async (request: unknown) => {
      const n = s.requests.push(JSON.stringify(request));
      if (!isDeepStrictEqual(request, structuredClone(request))) marked.push(n);
      return (await s.onCall(n)) ?? { stopReason: 'end_turn', content: text(`MEM${n}`) };
    },
  };
  try {
    await run(s);
    assert.deepStrictEqual(marked, [], 'no request carries the strategy\'s own marks');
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
const compiled = async ({ manager }: Agent): Promise<string> =>
  JSON.stringify(await manager.compile({ maxTokens: 1e6, reserveForResponse: 0 }));

/** A summarizer's failure that says nothing of the request. */
const OVERLOADED = { type: 'overloaded', retryable: true, httpStatus: 529 };
const resume = (a: Agent): void => { (a.strategy as unknown as { compressionPause: unknown }).compressionPause = null; };
const chunkId = (a: Agent): string => (a.strategy as unknown as { chunks: Array<{ recordId: string; compressed: boolean }> }).chunks.find((c) => !c.compressed)!.recordId;

describe('removed messages (#321)', () => {
  for (const [name, mode] of FOLDING_MODES) {
    it(`a message removed while its chunk waits is a line in the request, in its place, and the chunk keeps its sources (${name})`, () => scene(async (s) => {
      const a = await s.open({ ...mode, mergeThreshold: 2 });
      s.add(a.manager, 12);
      s.onCall = (n) => { if (n === 1) a.manager.removeMessage(s.ids[5]! as never); };
      for (let i = 0; i < 6; i++) await a.manager.tick();
      assert.deepStrictEqual([s.shown(1), s.shown(2)], ['M0 | M1 | M2 | M3', 'M4 | - | M6 | M7']);
      assert.ok(s.requests.length >= 4, 'premise: a merge ran too');
      absent(s, 'M5', 2);
      assert.deepStrictEqual(s.stored(a), ['0,1,2,3', '4,5,6,7', '8,9,10,11']);
      await s.closeAll();
      assert.ok(!/\bM5\b/.test(await compiled(await s.open({ ...mode, mergeThreshold: 2 }))), 'the store opens and compiles');
    }));
  }

  it('one line stands for all a message said, and none for a message that sent nothing', () => scene(async (s) => {
    const a = await s.open({ targetChunkTokens: 100 });
    const image = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'M3data' } } as unknown as ContentBlock;
    s.addAll(a.manager, [[...body(0), ...body(0)], signed(), body(2), [image, ...body(3)]], ['user', 'assistant', 'user', 'assistant']);
    a.manager.removeMessages(s.ids[0]! as never, s.ids[3]! as never);
    await a.manager.tick();
    assert.strictEqual(s.shown(1), '- - | -');
    for (const gone of ['M0', 'zz', 'M2', 'M3', 'M3data']) absent(s, gone);
  }));

  it('a chunk whose every message was removed is asked about as before, in lines, and the next one is compressed', () => scene(async (s) => {
    const a = await s.open();
    s.add(a.manager, 8);
    a.manager.removeMessages(s.ids[0]! as never, s.ids[3]! as never);
    for (let i = 0; i < 2; i++) await a.manager.tick();
    assert.deepStrictEqual([s.shown(1), s.shown(2)], ['- | - | - | -', 'M4 | M5 | M6 | M7']);
    assert.deepStrictEqual(s.stored(a), ['0,1,2,3', '4,5,6,7']);
  }));

  it('whether a chunk is too short to ask about goes by the chunk, not by what is left of it', () => scene(async (s) => {
    const a = await s.open({ minChunkCharsForLLM: 300 });
    s.add(a.manager, 4);
    a.manager.removeMessages(s.ids[1]! as never, s.ids[3]! as never);
    await a.manager.tick();
    assert.strictEqual(s.shown(1), 'M0 | - | - | -');
    const b = await s.open({ minChunkCharsForLLM: 500 }, { namespace: 'other' });
    s.add(b.manager, 4);
    b.manager.removeMessage(s.ids[5]! as never);
    for (let i = 0; i < 3; i++) await b.manager.tick();
    assert.strictEqual(s.requests.length, 1);
    assert.match(b.strategy.all()[0]!.content, /^\(A quiet stretch: 4 messages/);
  }));

  describe('a removed message with a tool block', () => {
    it('keeps the block and its place; only the text beside it is a line', () => scene(async (s) => {
      const a = await s.open();
      s.addAll(a.manager, [body(0), [...body(1), ...call('M1')], [...result('M2'), ...body(2)], body(3)]);
      a.manager.removeMessages(s.ids[1]! as never, s.ids[2]! as never);
      await a.manager.tick();
      assert.strictEqual(s.shown(1), 'M0 | - tool_use:M1 | tool_result:M2 - | M3');
    }));

    it('two calls and their two results stay in one piece of a split, wherever a message was removed', () => scene(async (s) => {
      const a = await s.open({ ...SPLIT, minChunkCharsForLLM: 200, targetChunkTokens: 120 });
      s.addAll(a.manager, [body(0), body(1), body(2), call('M3', 'a'), call('M4', 'b'), [...result('M5', 'a'), ...result('M6', 'b')]],
        ['user', 'assistant', 'user', 'assistant', 'assistant', 'user']);
      a.manager.removeMessage(s.ids[0]! as never);
      s.onCall = (n) => (n <= 2 ? REFUSED : undefined);
      await a.manager.tick();
      assert.deepStrictEqual([s.shown(3), s.shown(4)], ['- | M1 | M2', 'tool_use:M3 tool_use:M4 | tool_result:M5 tool_result:M6']);
    }));
  });

  it('a split cuts where it would have, and its parts count the chunk\'s messages', () => scene(async (s) => {
    const a = await s.open(SPLIT);
    s.add(a.manager, 4);
    a.manager.removeMessage(s.ids[1]! as never);
    s.onCall = (n) => (n <= 3 ? REFUSED : undefined);
    await a.manager.tick();
    assert.deepStrictEqual(s.requests.map((_, i) => s.shown(i + 1)), ['M0 | - | M2 | M3', 'M0 | - | M2 | M3', 'M0 | -', 'M0', '-', 'M2 | M3']);
    const { parts } = a.strategy.all()[0]!.stitched as { parts: Array<{ range: [number, number] }> };
    assert.deepStrictEqual(parts.map((p) => p.range), [[0, 0], [1, 1], [2, 3]]);
  }));

  describe('what the strategy decides, it decides as if nothing had been removed', () => {
    it('a refused chunk isn\'t asked about again, and takes no turn from the next one', () => scene(async (s) => {
      const a = await s.open({ compressionRefusalCurveFallbacks: 0, minChunkCharsForLLM: 200 });
      s.add(a.manager, 4);
      s.onCall = (n) => (n === 1 ? REFUSED : undefined);
      await a.manager.tick();
      s.add(a.manager, 4);
      a.manager.removeMessage(s.ids[0]! as never);
      a.manager.removeMessages(s.ids[5]! as never, s.ids[7]! as never);
      await a.manager.tick();
      assert.deepStrictEqual([s.requests.length, s.shown(2)], [2, 'M4 | - | - | -']);
      assert.deepStrictEqual(s.stored(a), ['4,5,6,7']);
    }));

    it('a ladder goes on where it was interrupted, and shows the line from then on', () => scene(async (s) => {
      const a = await s.open({ compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true });
      s.add(a.manager, 4);
      a.manager.removeMessage(s.ids[0]! as never);
      s.onCall = (n) => {
        if (n === 1) return REFUSED;
        if (n === 2) throw Object.assign(new Error('not now'), OVERLOADED);
      };
      await assert.rejects(a.manager.tick(), /not now/);
      a.manager.removeMessage(s.ids[2]! as never);
      resume(a);
      await a.manager.tick();
      assert.deepStrictEqual([s.shown(1), s.shown(2), s.shown(3)], ['- | M1 | M2 | M3', '- | M1 | M2 | M3', '- | M1 | - | M3']);
      assert.strictEqual(s.requests.length, 3, 'the refused request isn\'t sent again');
      assert.strictEqual(a.strategy.all()[0]!.content, 'MEM3');
    }));

    it('an answer that held nothing is known by the request it was asked with', () => scene(async (s) => {
      const a = await s.open({ compressionRefusalCurveFallbacks: 0, compressionToolProseFallback: { intoTool: 'look', fromTools: ['other'], minChars: 5 } });
      const other = call('M1').map((b) => ({ ...b, name: 'other' })) as ContentBlock[];
      s.addAll(a.manager, [body(0), other, result('M2'), body(3)]);
      a.manager.removeMessage(s.ids[0]! as never);
      s.onCall = (n) => (n === 1 ? REFUSED : { stopReason: 'end_turn', content: text('<thinking>nothing</thinking>') });
      await a.manager.tick();
      const [{ outcomes }] = a.manager.getStore().getStateJson('default/autobio:compression-refusal-quarantine-events') as Array<{ outcomes: Array<{ curveLabel: string; requestHash: string }> }>;
      const kept = outcomes.find((o) => o.curveLabel === 'tool-prose-hoist')!;
      const sent = createHash('sha256').update(s.requests[1]!).digest('hex');
      const held = createHash('sha256').update(s.requests[1]!.replace(LINE, `M0 ${'word '.repeat(18)}`)).digest('hex');
      assert.deepStrictEqual([kept.requestHash === held, kept.requestHash === sent], [true, false]);
    }));

    it('two managers still share one call when a message is removed between their turns', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      const b = await s.open();
      let answer!: () => void;
      const held = new Promise<void>((resolve) => { answer = resolve; });
      s.onCall = () => held;
      const first = a.manager.tick();
      while (s.requests.length === 0) await new Promise((resolve) => setImmediate(resolve));
      a.manager.removeMessage(s.ids[1]! as never);
      const second = b.manager.tick();
      answer();
      await Promise.all([first, second]);
      assert.deepStrictEqual([s.requests.length, s.stored(b)], [1, ['0,1,2,3']]);
    }));

    it('a text written for an exported request is still taken, and the request shows the line', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      const before = await a.manager.exportMemoryRequest({ chunkRecordId: chunkId(a) });
      a.manager.removeMessage(s.ids[1]! as never);
      const { item, request } = await a.manager.exportMemoryRequest({ chunkRecordId: chunkId(a) });
      assert.ok(JSON.stringify(request).includes(LINE) && !/\bM1\b/.test(JSON.stringify(request)));
      assert.deepStrictEqual(item, before.item);
      const { applied } = await a.manager.importExternalMemory(before.item, 'by hand', { by: 'human' }, { apply: true });
      assert.deepStrictEqual([applied, s.stored(a), s.requests.length], [true, ['0,1,2,3'], 0]);
    }));
  });

  it('a message removed during a turn is a line in that turn\'s later requests', () => scene(async (s) => {
    const a = await s.open();
    s.add(a.manager, 4);
    s.onCall = (n) => { if (n === 1) { a.manager.removeMessage(s.ids[1]! as never); return { stopReason: 'end_turn', content: [] }; } };
    await a.manager.tick();
    assert.deepStrictEqual([s.shown(1), s.shown(2)], ['M0 | M1 | M2 | M3', 'M0 | - | M2 | M3']);
  }));

  it('a summary names the request as it was sent, and the request kept for it is that one', () => scene(async (s) => {
    const a = await s.open({ persistMintPreimages: true });
    s.add(a.manager, 4);
    a.manager.removeMessage(s.ids[1]! as never);
    await a.manager.tick();
    const { requestHash } = a.strategy.all()[0]!.provenance!;
    assert.strictEqual(requestHash, createHash('sha256').update(s.requests[0]!).digest('hex'));
    assert.strictEqual(getMintRequestPreimageBytes(a.manager.getStore(), requestHash)!.toString('utf8'), s.requests[0]);
  }));

  describe('a message still in the store is sent as it is', () => {
    const viewFilter = (m: StoredMessage): boolean => !m.content.some((b) => b.type === 'text' && b.text.startsWith('HIDE'));
    it('when the view\'s filter hides it, so that it isn\'t missing from the summary once it is shown again', () => scene(async (s) => {
      const a = await s.open({}, { viewFilter });
      s.add(a.manager, 4);
      a.manager.editMessage(s.ids[1]! as never, text(`HIDE M1 ${'word '.repeat(18)}`));
      await a.manager.tick();
      assert.strictEqual(s.shown(1), 'M0 | M1 | M2 | M3');
    }));

    it('when it is in another slot the manager reads', () => scene(async (s) => {
      const other = await s.open({}, { strategy: PassthroughStrategy, namespace: 'aux', isolate: true });
      const a = await s.open({}, { auxiliaryMessageViews: [{ namespace: 'aux' }] });
      for (let i = 0; i < 4; i++) s.ids.push((i === 1 ? other : a).manager.addMessage(i % 2 ? 'assistant' : 'user', body(i)));
      await compiled(a);
      a.manager.removeMessage(s.ids[2]! as never);
      await a.manager.tick();
      assert.strictEqual(s.shown(1), 'M0 | M1 | - | M3');
    }));

    /** Runs `during` with the store's next whole read of the messages failing. */
    const failing = async (a: Agent, during: () => unknown): Promise<void> => {
      const store = a.manager.getStore() as unknown as Record<string, unknown>;
      const own = store.getStateJson as (id: string) => unknown;
      let left = 1;
      store.getStateJson = function (this: unknown, id: string) {
        if (id === 'messages' && left-- > 0) throw new Error('interrupted');
        return own.call(this, id);
      };
      try {
        await assert.rejects(async () => during(), /interrupted/);
      } finally {
        delete store.getStateJson;
      }
    };

    for (const [name, during] of [
      ['of the tick', (a: Agent) => a.manager.tick()],
      ['by id, which leaves the lookup by id empty', (a: Agent, s: Scene) => a.manager.getMessage(s.ids[0]! as never)],
    ] as const) {
      it(`after a failed read ${name}`, () => scene(async (s) => {
        const a = await s.open();
        s.add(a.manager, 4);
        const b = await s.open({}, { strategy: PassthroughStrategy, namespace: 'other' });
        b.manager.editMessage(s.ids[3]! as never, body(3));
        await failing(a, () => during(a, s));
        await a.manager.tick();
        assert.strictEqual(s.shown(1), 'M0 | M1 | M2 | M3');
      }));
    }

    it('when which messages were removed can\'t be read, a removed one too', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      a.manager.removeMessage(s.ids[1]! as never);
      const strategy = a.strategy as unknown as { showRemovals(request: unknown, store: object): unknown };
      const own = strategy.showRemovals;
      strategy.showRemovals = function (request, store) {
        return own.call(this, request, { ...store, removedOf: () => { throw new Error('interrupted'); } });
      };
      await a.manager.tick();
      assert.strictEqual(s.shown(1), 'M0 | M1 | M2 | M3');
    }));
  });

  it('KnowledgeStrategy, which keeps no chunk records, sends a removed message as before (#566)', () => scene(async (s) => {
    const a = await s.open({ maxSynthesisChunkTokens: 80 }, { strategy: KnowledgeStrategy });
    s.add(a.manager, 12);
    a.manager.removeMessage(s.ids[1]! as never);
    await a.manager.tick();
    assert.strictEqual(s.shown(1), 'M0 | M1 | M2 | M3');
  }));
});
