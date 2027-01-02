/**
 * A message edited while a compression call that holds its old text is out
 * (#609): the answer is dropped and the work done again from the new text,
 * also when the hold was released before the call returned. The strategy used
 * to ask only for a hold still in place, so a message held, edited and
 * released during the call kept a summary of its old text.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, existsSync } from 'node:fs';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { SummaryEntry } from '../src/types/index.js';

const BASE = './test-edit-during-compression';
let storeSeq = 0;
const paths: string[] = [];
function freshPath(): string {
  const path = `${BASE}-${storeSeq++}`;
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  paths.push(path);
  return path;
}
after(() => { for (const p of paths) if (existsSync(p)) rmSync(p, { recursive: true, force: true }); });

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const words = (label: string): ContentBlock[] => [text(`${label} ${'word '.repeat(30)}`)];
const REFUSAL = { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 } };
const EMPTY = { content: [text('')], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 1 } };
type Answer = { content: ContentBlock[]; stopReason: string; usage: { inputTokens: number; outputTokens: number } };

/** A summary that says which text of the first message its request held. */
const memory = (sent: string): Answer => ({
  content: [text(`memory of ${['ORIGINAL', 'CORRECTED'].filter((t) => sent.includes(t)).join(' and ') || 'other messages'}`)],
  stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 },
});

class ProbeStrategy extends AutobiographicalStrategy {
  entries(): SummaryEntry[] { return [...this.summaries]; }
  merges(): number { return this.mergeQueue.length; }
  chunksQueued(): number { return this.compressionQueue.length; }
  over(id: string): SummaryEntry | undefined { return this.summaries.find((s) => s.level === 1 && s.sourceIds.includes(id)); }
}

/**
 * Twelve messages in chunks of two, the first saying ORIGINAL, over a provider
 * that runs `during` inside each call, before it answers, by its number from 1, and answers as
 * `answer` says, or with `memory`.
 */
async function build(options: {
  during?: (fx: Fixture, call: number) => void | Promise<void>;
  answer?: (call: number) => Answer | undefined;
  config?: Record<string, unknown>;
  first?: ContentBlock[];
}) {
  const fx = { calls: [] as string[], ids: [] as string[] } as Fixture;
  const membrane = {
    complete: async (request: NormalizedRequest) => {
      const sent = JSON.stringify(request);
      fx.calls.push(sent);
      const call = fx.calls.length;
      await options.during?.(fx, call);
      return options.answer?.(call) ?? memory(sent);
    },
  } as never;
  const strategy = () => new ProbeStrategy({
    compressionModel: 'own-model', targetChunkTokens: 50, headWindowTokens: 0, recentWindowTokens: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, l1HoldbackChunks: 0, mergeThreshold: 99,
    compressionRefusalCurveFallbacks: 0, quarantineAlarmIntervalMs: 0, ...options.config,
  } as never);
  fx.strategy = strategy();
  fx.manager = await ContextManager.open({ path: freshPath(), strategy: fx.strategy, membrane });
  fx.sibling = async () => {
    const sibling = strategy();
    return { strategy: sibling, manager: await ContextManager.open({ store: fx.manager.getStore(), strategy: sibling, membrane }) };
  };
  for (let i = 0; i < 12; i++) {
    fx.ids.push(fx.manager.addMessage(i % 2 ? 'Claude' : 'User', i === 0 ? options.first ?? words('ORIGINAL') : words(`m${i}`)));
  }
  await fx.manager.compile();
  return fx;
}
interface Fixture {
  manager: ContextManager; strategy: ProbeStrategy; calls: string[]; ids: string[];
  /** Another manager over the same store and provider. */
  sibling: () => Promise<{ manager: ContextManager; strategy: ProbeStrategy }>;
}

/** What a host does to replace a text safely: hold, edit, release. */
const correct = (fx: Fixture, content = words('CORRECTED')): void => {
  fx.manager.holdCompression([fx.ids[0]!]);
  fx.manager.editMessage(fx.ids[0]!, content);
  fx.manager.releaseCompression([fx.ids[0]!]);
};

describe('a message edited while an L1 call over it is out', () => {
  for (const [how, edit] of [
    ['held, edited and released', correct],
    ['edited with no hold', (fx: Fixture) => fx.manager.editMessage(fx.ids[0]!, words('CORRECTED'))],
  ] as const) {
    it(`is summarized from its new text (${how})`, async () => {
      const fx = await build({ during: (f, call) => { if (call === 1) edit(f); } });
      await fx.manager.tick();
      assert.deepEqual(fx.strategy.entries(), [], 'the answer over the old text is dropped');
      await fx.manager.tick();
      assert.equal(fx.calls.length, 2, 'the next tick asks again');
      assert.ok(!fx.calls[1]!.includes('ORIGINAL'));
      assert.equal(fx.strategy.over(fx.ids[0]!)?.content, 'memory of CORRECTED');
      fx.manager.close();
    });
  }

  it('is sent with its new text when it was edited, with no hold, before the call', async () => {
    const fx = await build({});
    fx.manager.editMessage(fx.ids[0]!, words('CORRECTED'));
    await fx.manager.tick();
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.strategy.over(fx.ids[0]!)?.content, 'memory of CORRECTED');
    fx.manager.close();
  });

  for (const [what, answer, config] of [
    ['a refusal', REFUSAL, { compressionSourceOnlyFallback: true }],
    ['an empty answer', EMPTY, {}],
  ] as const) {
    it(`stops the ladder after ${what}, sending the old text no further`, async () => {
      const fx = await build({ during: (f, call) => { if (call === 1) correct(f); }, answer: (call) => (call === 1 ? answer : undefined), config });
      await fx.manager.tick();
      assert.equal(fx.calls.length, 1, 'no further rung carries the old text');
      await fx.manager.tick();
      assert.equal(fx.strategy.over(fx.ids[0]!)?.content, 'memory of CORRECTED');
      fx.manager.close();
    });
  }

  it('is not quarantined by a last refusal of its old text', async () => {
    const fx = await build({ during: (f, call) => { if (call === 1) correct(f); }, answer: (call) => (call === 1 ? REFUSAL : undefined) });
    await fx.manager.tick();
    assert.equal(fx.calls.length, 1, 'premise: the canonical call is the last rung');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0);
    await fx.manager.tick();
    assert.equal(fx.strategy.over(fx.ids[0]!)?.content, 'memory of CORRECTED');
    fx.manager.close();
  });

  it('is asked for from the same model after a policy block of its old text', async () => {
    const fx = await build({
      during: (f, call) => {
        if (call !== 1) return;
        correct(f);
        throw Object.assign(new Error('blocked'), { type: 'invalid_request', providerErrorCode: 'cyber_policy', httpStatus: 400 });
      },
      config: { compressionFallbackModel: 'other-model' },
    });
    for (let i = 0; i < 2; i++) await fx.manager.tick();
    assert.equal(fx.calls.length, 2);
    assert.ok(fx.calls[1]!.includes('"model":"own-model"'), 'the block was of the old text');
    assert.equal(fx.strategy.over(fx.ids[0]!)?.content, 'memory of CORRECTED');
    fx.manager.close();
  });

  it('leaves a policy block recorded when it was only held and released', async () => {
    const fx = await build({
      during: (f, call) => {
        if (call !== 1) return;
        f.manager.holdCompression([f.ids[0]!]);
        throw Object.assign(new Error('blocked'), { type: 'invalid_request', providerErrorCode: 'cyber_policy', httpStatus: 400 });
      },
      config: { compressionFallbackModel: 'other-model' },
    });
    await fx.manager.tick();
    assert.equal(fx.calls.length, 1, 'premise: the hold stops the fallback call');
    fx.manager.releaseCompression([fx.ids[0]!]);
    await fx.manager.tick();
    assert.ok(fx.calls[1]!.includes('"model":"other-model"'), 'the same text goes to the fallback model');
    fx.manager.close();
  });

  it('costs no second call for an edit the summary does not see', async () => {
    const thought = (t: string): ContentBlock => ({ type: 'thinking', thinking: t, signature: 'sig' } as unknown as ContentBlock);
    const fx = await build({
      first: [thought('before'), ...words('ORIGINAL')],
      during: (f, call) => {
        if (call === 1) correct(f, [thought('after'), { ...words('ORIGINAL')[0]!, cache_control: { type: 'ephemeral' } } as ContentBlock, text(' ')]);
      },
    });
    await fx.manager.tick();
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.strategy.over(fx.ids[0]!)?.content, 'memory of ORIGINAL', 'the first answer is kept');
    fx.manager.close();
  });

  it('keeps the answer when the message edited is in another chunk', async () => {
    const fx = await build({ during: (f, call) => { if (call === 1) f.manager.editMessage(f.ids[11]!, words('CORRECTED')); } });
    await fx.manager.tick();
    assert.equal(fx.strategy.over(fx.ids[0]!)?.content, 'memory of ORIGINAL');
    fx.manager.close();
  });

  it('goes back to the queue of a second strategy that waited on the call', async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const fx = await build({ during: (_f, call) => (call === 1 ? held : undefined) });
    const other = await fx.sibling();
    await other.manager.compile();
    const first = fx.manager.tick();
    const second = other.manager.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fx.calls.length, 1, 'premise: the second joined the call that is out');
    correct(fx);
    answer();
    await Promise.all([first, second]);
    for (let i = 0; i < 6 && other.strategy.chunksQueued() > 0; i++) await other.manager.tick();
    assert.equal(other.strategy.over(fx.ids[0]!)?.content, 'memory of CORRECTED');
    other.manager.close();
    fx.manager.close();
  });

  it('lets the background drain go on to the new text by itself', async () => {
    const fx = await build({ during: (f, call) => { if (call === 1) correct(f); }, config: { autoTickOnNewMessage: true } });
    const done = Date.now() + 10_000;
    while (!fx.strategy.over(fx.ids[0]!) && Date.now() < done) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(fx.strategy.over(fx.ids[0]!)?.content, 'memory of CORRECTED');
    fx.manager.close();
  });
});

describe('a message edited while a merge showing it raw is out', () => {
  /** Ticks until the L1s are written and a merge is queued; `merging` is then true. */
  async function buildMerge(edit: (fx: Fixture) => void, first?: () => Answer) {
    let merging = false;
    let edited = false;
    let answer: Answer | undefined;
    const fx = await build({
      during: (f) => {
        answer = undefined;
        if (!merging || edited) return;
        edited = true;
        edit(f);
        answer = first?.();
      },
      answer: () => answer,
      config: { hierarchical: true, mergeThreshold: 2, mergeAttemptLimit: 1 },
    });
    for (let i = 0; i < 20 && fx.strategy.chunksQueued() > 0; i++) await fx.manager.tick();
    assert.ok(fx.strategy.merges() > 0, 'premise: a merge is queued');
    assert.ok(fx.strategy.entries().every((s) => s.level === 1), 'premise: and none has run');
    merging = true;
    return { fx, l1Calls: fx.calls.length };
  }

  it('is merged from its new text, by the next tick', async () => {
    const { fx, l1Calls } = await buildMerge(correct);
    const queued = fx.strategy.merges();
    await fx.manager.tick();
    assert.ok(fx.calls[l1Calls]!.includes('ORIGINAL'), 'premise: the merge shows the message raw');
    assert.ok(fx.strategy.entries().every((s) => s.level === 1), 'the answer over the old text is dropped');
    assert.equal(fx.strategy.merges(), queued, 'and the merge stays queued');
    await fx.manager.tick();
    assert.equal(fx.strategy.entries().find((s) => s.level === 2)?.content, 'memory of CORRECTED');
    fx.manager.close();
  });

  for (const [what, first] of [
    ['a refusal', () => REFUSAL],
    ['a policy block', () => { throw Object.assign(new Error('blocked'), { type: 'invalid_request', providerErrorCode: 'cyber_policy', httpStatus: 400 }); }],
  ] as Array<[string, () => Answer]>) {
    it(`is not quarantined by ${what} of its old text on the last attempt`, async () => {
      const { fx } = await buildMerge(correct, first);
      for (let i = 0; i < 2; i++) await fx.manager.tick();
      assert.equal(fx.strategy.entries().find((s) => s.level === 2)?.content, 'memory of CORRECTED');
      fx.manager.close();
    });
  }

  it('costs no second merge call for an edit that restores the text', async () => {
    const { fx, l1Calls } = await buildMerge((f) => { correct(f); correct(f, words('ORIGINAL')); });
    await fx.manager.tick();
    assert.equal(fx.calls.length, l1Calls + 1);
    assert.ok(fx.strategy.entries().some((s) => s.level === 2));
    fx.manager.close();
  });
});
