import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import type { ContentBlock } from '@animalabs/membrane';
import { ContextManager, AutobiographicalStrategy, KnowledgeStrategy, PassthroughStrategy } from '../src/index.js';
import type { StoredMessage, SummaryEntry } from '../src/types/index.js';
import { FOLDING_MODES } from './_harness/folding-modes.js';

const MARKER = 'You will soon form a new memory';
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const body = (i: number): ContentBlock[] => text(`M${i} ${'word '.repeat(18)}`);
const REFUSED = { stopReason: 'refusal', content: [] };
const EMPTY = { stopReason: 'end_turn', content: [] };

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
      for (let n = 2; n <= s.requests.length; n++) assert.ok(!s.carries(n, 'M5'), `request ${n} carries M5`);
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
    assert.ok(!s.carries(1, 'HIDE'));
  }));

  it('a chunk left too thin for a model call gets its note without one', () => scene(async (s) => {
    const a = await s.open({ minChunkCharsForLLM: 300 });
    s.add(a.manager, 4);
    a.manager.removeMessages(s.ids[1]! as never, s.ids[2]! as never);
    await a.manager.tick();
    assert.strictEqual(s.requests.length, 0);
    assert.match(a.strategy.all()[0]!.content, /^\(A quiet stretch: 2 messages/);
    assert.deepStrictEqual(s.stored(a), ['0,1,2,3']);
  }));

  it('a chunk with no message left gets a note without a call, and the next chunk is compressed', () => scene(async (s) => {
    const a = await s.open();
    s.add(a.manager, 8);
    a.manager.removeMessages(s.ids[0]! as never, s.ids[3]! as never);
    await a.manager.tick();
    await a.manager.tick();
    assert.deepStrictEqual(allAsked(s), ['4,5,6,7']);
    assert.strictEqual(a.strategy.all()[0]!.content, '(4 messages here were removed before they were summarized.)');
    assert.strictEqual(a.strategy.getCompressionDebt().pendingChunks, 0);
  }));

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
    for (let n = 1; n <= s.requests.length; n++) assert.ok(!s.carries(n, 'M1'), `request ${n} carries M1`);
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

  describe('the first request settles what a chunk\'s retries show', () => {
    it('a message removed during the request is in its retry, as before; one removed before it stays out', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      a.manager.removeMessage(s.ids[0]! as never);
      s.onCall = (n) => { if (n === 1) { a.manager.removeMessage(s.ids[1]! as never); return EMPTY; } };
      for (let i = 0; i < 3; i++) await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['1,2,3', '1,2,3']);
      assert.deepStrictEqual(s.stored(a), ['0,1,2,3']);
    }));

    it('a refused chunk isn\'t asked about again because a message of it is removed after a rebuild', () => scene(async (s) => {
      const a = await s.open({ compressionRefusalCurveFallbacks: 0 });
      s.add(a.manager, 4);
      s.onCall = () => REFUSED;
      await a.manager.tick();
      s.add(a.manager, 1);
      a.manager.removeMessage(s.ids[1]! as never);
      for (let i = 0; i < 3; i++) await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['0,1,2,3']);
    }));

    it('a request the caller\'s admission held back settles nothing', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      s.onCall = (n) => { if (n === 1) throw Object.assign(new Error('not now'), { type: 'rate_limit', retryable: true, providerAdmission: 'deferred', retryAfterMs: 0 }); };
      await assert.rejects(a.manager.tick(), /not now/);
      a.manager.removeMessage(s.ids[1]! as never);
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['0,1,2,3', '0,2,3']);
    }));

    it('an exported request settles nothing', () => scene(async (s) => {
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
    }));

    it('a request answered after the branch moved settles nothing on the other branch', () => scene(async (s) => {
      const a = await s.open();
      s.add(a.manager, 4);
      const start = a.manager.currentBranch().name;
      await a.manager.fork('other');
      s.onCall = async (n) => { if (n === 1) { await a.manager.switchBranch(start); return REFUSED; } };
      await a.manager.tick();
      a.manager.removeMessage(s.ids[1]! as never);
      await a.manager.tick();
      assert.deepStrictEqual(allAsked(s), ['0,1,2,3', '0,2,3']);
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
