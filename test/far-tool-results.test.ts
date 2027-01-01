/**
 * Tool results sent any number of messages after their calls (#319): pairing
 * repair moves each one up to its call, where past seven messages it used to
 * answer the call with a stub and drop the result. Which call a moved result
 * answers is read from the stored conversation, so where ids repeat, no result
 * is moved to another turn's call. A calibration multiplier learned while such
 * results were dropped is discarded.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { ContextEntry, MessageStoreView, StoredMessage } from '../src/types/index.js';

const made: string[] = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const STUB = "[this call's result isn't shown";
const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const words = (label: string, n: number): string => `${label} ${Array.from({ length: n }, (_, i) => `word${i}`).join(' ')}`;
const call = (id: string, q: string = id): ContentBlock => ({ type: 'tool_use', id, name: 'look', input: { q } });
const result = (id: string, content: string): ContentBlock => ({ type: 'tool_result', toolUseId: id, content });

type Sent = readonly { content: ContentBlock[] }[];

/** What the message right after the call that asked `q` answers the call with `id` with, each text cut to `n` characters. */
const answers = (sent: Sent, q: string, id: string, n = 200): string[] => {
  const at = sent.findIndex((m) => m.content.some((b) => b.type === 'tool_use' && (b.input as { q: string }).q === q));
  assert.notEqual(at, -1, `the call that asked ${q} is sent`);
  return sent[at + 1]!.content.flatMap((b) => (b.type === 'tool_result' && b.toolUseId === id ? [String(b.content).slice(0, n)] : []));
};
const resultsSent = (sent: Sent): string[] => sent.flatMap((m) => m.content).flatMap((b) => (b.type === 'tool_result' ? [String(b.content)] : []));

const newDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'far-tool-results-'));
  made.push(dir);
  return dir;
};

async function open(config: Record<string, unknown>, dir = newDir()): Promise<ContextManager> {
  let n = 0;
  const membrane = { complete: async () => ({ stopReason: 'end_turn', content: [text(`[S${++n}] ${'recalled '.repeat(30)}`)], usage: { input_tokens: 100, output_tokens: 40 } }) };
  const strategy = new AutobiographicalStrategy({ autoTickOnNewMessage: false, compressionModel: 'test-model', ...config } as never);
  const manager = await ContextManager.open({ path: join(dir, 'store'), strategy, membrane: membrane as never });
  manager.setToolDefinitions([{ name: 'look', description: 'Looks something up.', inputSchema: { type: 'object', properties: {} } }] as never);
  return manager;
}

const BUDGET = { maxTokens: 1_000_000, reserveForResponse: 0 };
const selects = { hierarchical: { adaptiveResolution: false }, adaptive: { adaptiveResolution: true } } as const;

for (const [select, config] of Object.entries(selects)) {
  describe(`a tool result sent far from its call, ${select} select`, () => {
    for (const between of [false, true]) {
      it(`twelve results stored one per message each answer their call${between ? ', with a message between them' : ''}`, async () => {
        const manager = await open({ headWindowTokens: 0, recentWindowTokens: 1_000_000, ...config });
        try {
          const ids = Array.from({ length: 12 }, (_, i) => `q${i}`);
          manager.addMessage('User', [text('Look them up.')]);
          manager.addMessage('Claude', ids.map((id) => call(id)));
          ids.forEach((id, i) => {
            if (between && i === 6) manager.addMessage('User', [text('Are you there?')]);
            manager.addMessage('User', [result(id, `FOUND ${id}`)]);
          });
          manager.addMessage('Claude', [text('All done.')]);
          const { messages } = await manager.compile(BUDGET);
          for (const id of ids) assert.deepEqual(answers(messages, id, id), [`FOUND ${id}`]);
          assert.deepEqual(resultsSent(messages), ids.map((id) => `FOUND ${id}`), 'each result once, and no stub');
          assert.equal(JSON.stringify(messages).includes('Are you there?'), between);
        } finally {
          await manager.close();
        }
      });
    }

    for (const history of [0, 6, 10, 40]) {
      for (const reused of [false, true]) {
        if (reused && history === 0) continue;
        it(`after a head-window reset, a pinned call in the head keeps its result past ${history} messages of history${reused ? ' whose calls had its id' : ''}`, async () => {
          const manager = await open({ headWindowTokens: 4000, recentWindowTokens: 30_000, hierarchical: false, targetChunkTokens: 1500, ...config });
          try {
            for (let i = 0; i < history; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(words(`hist${i}`, 200))]);
            if (reused) {
              const old = manager.addMessage('Claude', [call('call_0', 'old')]);
              manager.pinRange(old, manager.addMessage('User', [result('call_0', 'FOUND old')]));
            }
            await manager.resetHeadWindow('A new topic.');
            manager.addMessage('User', [text(words('after', 20))]);
            const asked = manager.addMessage('Claude', [text('calling'), call('call_0', 'new')]);
            manager.pinRange(asked, asked);
            manager.addMessage('User', [result('call_0', words('FOUND new', 6000))]);
            for (let i = 0; i < 120; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(words(`event${i}`, 200))]);
            // Once compressed, the hierarchical select folds the result, and the stub then stands for what a summary covers.
            for (let i = 0; config.adaptiveResolution && i < 500 && !manager.isReady(); i++) await manager.tick();
            const { messages } = await manager.compile(BUDGET);
            assert.deepEqual(answers(messages, 'new', 'call_0', 1_000_000), [words('FOUND new', 6000)]);
            if (reused) assert.deepEqual(answers(messages, 'old', 'call_0'), ['FOUND old']);
            assert.ok(!JSON.stringify(messages).includes(STUB));
          } finally {
            await manager.close();
          }
        });
      }
      it(`after a head-window reset, the second of two results stored apart goes with the first, pinned in the head with their calls, past ${history} messages of history`, async () => {
        const manager = await open({ headWindowTokens: 4000, recentWindowTokens: 30_000, hierarchical: false, targetChunkTokens: 1500, ...config });
        try {
          for (let i = 0; i < history; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(words(`hist${i}`, 200))]);
          await manager.resetHeadWindow('A new topic.');
          manager.addMessage('User', [text(words('after', 20))]);
          const asked = manager.addMessage('Claude', [call('q1'), call('q2')]);
          manager.pinRange(asked, manager.addMessage('User', [result('q1', 'FOUND q1')]));
          manager.addMessage('User', [result('q2', words('FOUND q2', 6000))]);
          for (let i = 0; i < 20; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(words(`event${i}`, 200))]);
          const { messages } = await manager.compile(BUDGET);
          assert.deepEqual(resultsSent(messages), ['FOUND q1', words('FOUND q2', 6000)]);
          assert.deepEqual(answers(messages, 'q2', 'q2', 1_000_000), [words('FOUND q2', 6000)]);
        } finally {
          await manager.close();
        }
      });
    }
  });
}

describe('which call a far result answers', () => {
  const asides = (n: number): ContextEntry[] => Array.from({ length: n }, (_, k) => ({ index: 0, participant: k % 2 ? 'Claude' : 'User', content: [text(`aside ${k}`)] }));
  const entry = (participant: string, ...content: ContentBlock[]): ContextEntry => ({ index: 0, participant, content });
  const repair = (entries: ContextEntry[]): ContextEntry[] => {
    (new AutobiographicalStrategy({}) as unknown as { enforceToolPairing: (e: ContextEntry[]) => void }).enforceToolPairing(entries);
    return entries;
  };

  it('a reused id: an unanswered call takes no result past the next call with its id', () => {
    const entries = repair([entry('Claude', call('x', 'first')), ...asides(10), entry('Claude', call('x', 'again')), ...asides(10), entry('User', result('x', 'FOUND again'))]);
    assert.ok(answers(entries, 'first', 'x')[0]!.startsWith(STUB));
    assert.deepEqual(answers(entries, 'again', 'x'), ['FOUND again']);
  });

  for (const [apart, inParts] of [[3, false], [20, false], [20, true]] as const) {
    it(`a reused id: a pinned call doesn't take a pinned result whose own call is folded, sent ${apart} messages or more later${inParts ? ', beside a pinned reply stored in parts with a call of its own' : ''}`, async () => {
      const manager = await open({ headWindowTokens: 0, recentWindowTokens: 2000, hierarchical: false, targetChunkTokens: 1500, adaptiveResolution: true });
      try {
        const say = (n: number, label: string): void => { for (let i = 0; i < n; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [text(words(`${label}${i}`, 200))]); };
        say(20, 'before');
        if (inParts) {
          const at = manager.getAllMessages().length;
          manager.addMessage('Claude', [text('A long reply goes on. '.repeat(1500)), call('y')]);
          const parts = manager.getAllMessages().slice(at);
          assert.ok(parts.length > 1 && parts.every((m) => m.bodyGroupId), 'premise: the reply is stored in parts');
          manager.pinRange(parts[0]!.id, manager.addMessage('User', [result('y', 'FOUND y')]));
        }
        const first = manager.addMessage('Claude', [call('x', 'first')]);
        manager.addMessage('User', [result('x', `FOUND first ${words('', 100)}`)]);
        say(apart, 'between');
        manager.addMessage('Claude', [call('x', 'again')]);
        const second = manager.addMessage('User', [result('x', 'FOUND again')]);
        say(40, 'later');
        // As pins made before a new pin covered both halves of a pair.
        Object.defineProperty((manager as unknown as { strategy: object }).strategy, 'pinsWholeToolPairs', { value: false });
        manager.pinRange(first, first);
        manager.pinRange(second, second);
        for (let i = 0; i < 500 && !manager.isReady(); i++) await manager.tick();
        const { messages } = await manager.compile({ maxTokens: inParts ? 20_000 : 9_000, reserveForResponse: 0 });
        const calls = messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_use' && b.id === 'x');
        assert.equal(calls.length, 1, 'premise: the second call is folded');
        assert.ok(answers(messages, 'first', 'x')[0]!.startsWith(STUB), answers(messages, 'first', 'x')[0]);
        if (inParts) assert.deepEqual(answers(messages, 'y', 'y'), ['FOUND y']);
      } finally {
        await manager.close();
      }
    });
  }

  it('a long context is read a fixed number of times, however many calls have no result', () => {
    const readsPerEntry = (calls: number): number => {
      let reads = 0;
      const entries = Array.from({ length: calls }, (_, i) => [entry('Claude', call(`x${i}`)), entry('User', text('Never mind.'))]).flat().map((e) => {
        let content = e.content;
        return Object.defineProperty(e, 'content', { get: () => (reads++, content), set: (next) => { content = next; } });
      });
      repair(entries);
      return reads / (2 * calls);
    };
    assert.equal(readsPerEntry(400), readsPerEntry(50));
  });
});

describe('pricing epoch 8: a multiplier learned while far results were dropped', () => {
  type Message = [participant: string, content: ContentBlock[]];
  const CONFIG = { headWindowTokens: 0, recentWindowTokens: 1_000_000, adaptiveResolution: true };
  type Calibration = { calibrationStateId: string; store: { setStateJson(id: string, value: unknown): void; getStateJson(id: string): unknown } };
  const calibrationOf = (manager: ContextManager): Calibration => (manager as unknown as { strategy: Calibration }).strategy;

  /** A store holding `messages`, closed with a multiplier of 0.7 stamped `pricing` and opened again. */
  async function reopened(messages: readonly Message[], pricing: number): Promise<ContextManager> {
    const dir = newDir();
    const first = await open(CONFIG, dir);
    for (const [participant, content] of messages) first.addMessage(participant, content);
    await first.compile(BUDGET);
    const { store, calibrationStateId } = calibrationOf(first);
    store.setStateJson(calibrationStateId, { multiplier: 0.7, at: 1, pricing });
    await first.close();
    return open(CONFIG, dir);
  }

  const ids = Array.from({ length: 10 }, (_, i) => `q${i}`);
  const apart: Message[] = [
    ['User', [text('Look them up.')]],
    ['Claude', ids.map((id) => call(id))],
    ...ids.map((id): Message => ['User', [result(id, words(`FOUND ${id}`, 1000))]]),
    ['Claude', [text('All done.')]],
  ];

  it('is discarded, so the results now sent are held to the budget at their full price', async () => {
    const current = AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH;
    // What the window takes at a multiplier of 1, and a budget only a multiplier of 0.7 brings it under.
    const probe = await open(CONFIG);
    for (const [participant, content] of apart) probe.addMessage(participant, content);
    await probe.compile(BUDGET);
    const full = probe.getRenderStats()!.planVsActual!.actual;
    await probe.close();
    const tight = { maxTokens: Math.ceil(full * 0.8), reserveForResponse: 0 };

    const control = await reopened(apart, current);
    const { messages } = await control.compile(tight);
    assert.equal(resultsSent(messages).filter((r) => r.startsWith('FOUND')).length, 10, 'control: a kept 0.7 sends all ten results over the budget');
    await control.close();

    const manager = await reopened(apart, 7);
    try {
      await assert.rejects(manager.compile(tight), (e: { name?: string }) => e.name === 'OverBudgetError');
      await manager.compile(BUDGET);
      const { multiplier, provisional, reset } = manager.getRenderStats()!.calibration!;
      assert.deepEqual([multiplier, provisional, reset?.discardedMultiplier, reset?.fromEpoch], [1, true, 0.7, 7]);
    } finally {
      await manager.close();
    }
  });

  it('is kept, re-stamped, in a store where no result answers a call in an earlier message', async () => {
    const manager = await reopened([
      ['User', [text('Look it up.')]],
      ['Claude', [call('q1')]],
      ['User', [text('Never mind.'), result('gone', 'FOUND gone')]],
      ['Claude', [text('All right.')]],
    ], 7);
    try {
      await manager.compile(BUDGET);
      const { multiplier, reset } = manager.getRenderStats()!.calibration!;
      assert.deepEqual([multiplier, reset], [0.7, undefined]);
      const { store, calibrationStateId } = calibrationOf(manager);
      assert.equal((store.getStateJson(calibrationStateId) as { pricing: number }).pricing, AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH);
    } finally {
      await manager.close();
    }
  });

  it("the predicate: a result that answers an earlier message's call, however near", () => {
    const reprices = (...contents: ContentBlock[][]): boolean => {
      const messages = contents.map((content, i) => ({ id: `m${i}`, sequence: i, participant: 'u', content, timestamp: new Date(0) }) as StoredMessage);
      return AutobiographicalStrategy.CALIBRATION_EPOCH_REPRICES[8]!(messages, new AutobiographicalStrategy({}), { getAll: () => messages } as unknown as MessageStoreView);
    };
    assert.equal(reprices([call('a')], [result('a', 'r')]), true, 'the next message, which a reset head can send far from it');
    assert.equal(reprices([call('a')], ...Array.from({ length: 10 }, () => [text('aside')]), [result('a', 'r')]), true, 'ten messages later');
    assert.equal(reprices([call('a'), result('a', 'r')]), false, 'the same message, which is sent as one');
    assert.equal(reprices([result('a', 'r')], [call('a')]), false, 'a result before the call');
    assert.equal(reprices([call('a')], [call('b'), result('b', 'r')]), false, 'a call with no result');
    assert.equal(reprices([text('hello')]), false, 'no tool blocks');
  });
});
