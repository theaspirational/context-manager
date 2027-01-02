/**
 * A compile keeps a recall answer apart from the agent's own raw turn after it
 * (#375). Both are the agent's, so the formatter would build them into one
 * assistant turn, and a memory would read as something the agent just said. The
 * Context Manager's RECALL_RESUME_TEXT goes between them, as it does in a
 * compression request, only where the two are adjacent and the finished context
 * still fits with it. It's never a reason to refuse or to fold differently.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeFormatter, type ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { KvUnifiedReceiptChain } from '../src/adaptive/kv-unified-receipts.js';
import { RECALL_RESUME_TEXT } from '../src/strategies/autobiographical.js';
import type { AutobiographicalOptions, CompileResult, StoredMessage, SummaryEntry } from '../src/types/index.js';

const root = mkdtempSync(join(tmpdir(), 'recall-resume-turn-'));
after(() => rmSync(root, { recursive: true, force: true }));
let stores = 0;

const KV_UNIFIED = {
  policy: {
    alpha: 0.7,
    budgetLowRatio: 0.5,
    budgetHighRatio: 0.9,
    budgetUnderLambda: 10,
    budgetOverLambda: 10,
    cacheLambda: 1,
    cacheScale: 1000,
    cacheReadPrice: 0.1,
    cacheWritePrice: 1.25,
    continuityLambda: 1,
    continuityScale: 1000,
    continuityRecencyHalfLifeTokens: 1000,
    continuityRecencyFloor: 0.2,
    continuityStableHalfLife: 10,
    continuityStableFloor: 0.25,
  },
  tokenBucketSize: 1,
  continuityBucketSize: 100,
  fidelityBucketSize: 100,
  labelCeiling: 10_000,
  adoptEpsilon: 0,
  treeifyNonContiguousSummaries: false,
  preserveGapBearingSummaries: false,
};

class SeedableStrategy extends AutobiographicalStrategy {
  seed(id: string, leaves: string[]): SummaryEntry {
    const summary: SummaryEntry = {
      id, level: 1, content: memory(id), tokens: 90, sourceLevel: 0, sourceIds: leaves,
      sourceRange: { first: leaves[0]!, last: leaves.at(-1)! }, created: 0,
    };
    this.pushSummary(summary);
    return summary;
  }
  /** Starts the recent window at a message, whatever fits it. */
  recentFrom(index: number): void { this.getRecentWindowStart = () => index; }
}

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const memory = (id: string): string => `memory ${id} of ` + 'what happened in that stretch of the conversation '.repeat(6);
const OLD = 'about the mill and the river beside it '.repeat(20);

const ADAPTIVE = [
  ['flat-profile', { adaptiveResolution: true }],
  ['kv-stable', { adaptiveResolution: true, foldingStrategy: 'kv-stable' }],
  ['kv-unified', { adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified: KV_UNIFIED }],
] as const satisfies ReadonlyArray<readonly [string, AutobiographicalOptions]>;
const MODES: ReadonlyArray<readonly [string, AutobiographicalOptions]> = [
  ['hierarchical', { adaptiveResolution: false }],
  ['hierarchical, a combined pair', { adaptiveResolution: false, positionedRecallPairs: false }],
  ...ADAPTIVE,
];

async function open(options: AutobiographicalOptions) {
  const strategy = new SeedableStrategy({
    headWindowTokens: 0, recentWindowTokens: 8, targetChunkTokens: 100_000, overBudgetGraceRatio: 0, ...options,
  });
  const manager = await ContextManager.open({ path: join(root, `store-${stores++}`), strategy });
  const store = (manager as unknown as { messageStore: { estimateTokens(message: StoredMessage): number } }).messageStore;
  const price = (content: ContentBlock[]): number => store.estimateTokens({ content } as StoredMessage);
  return {
    manager,
    strategy,
    compile: (maxTokens: number, opts = {}) => manager.compile({ maxTokens, reserveForResponse: 0 }, undefined, opts),
    sent: (messages: ReadonlyArray<{ content: ContentBlock[] }>) => messages.reduce((sum, m) => sum + price(m.content), 0),
    /** `count` old messages, the user's first. */
    converse: (count: number, from = 0): string[] =>
      Array.from({ length: count }, (_, i) => manager.addMessage((from + i) % 2 ? 'Claude' : 'User', [text(`turn ${from + i}, ${OLD}`)])),
  };
}

type Messages = Array<{ participant: string; content: ContentBlock[]; cacheBreakpoint?: boolean }>;
const textOf = (message: { content: ContentBlock[] }): string => message.content.map((b) => (b as { text?: string }).text ?? '').join('');
/** Each message as what it is to these tests. */
const shape = (messages: Messages): string[] => messages.map((m) => {
  const t = textOf(m);
  if (t === RECALL_RESUME_TEXT) return `${m.participant}: resume`;
  if (t.startsWith('memory ')) return 'answer';
  if (m.participant === 'Context Manager') return 'question';
  return `${m.participant}: ${t.split(',')[0]}`;
});
/** The assistant turns the native formatter builds that hold a memory and anything else. */
const joined = (messages: Messages): string[] => {
  const { messages: wire } = new NativeFormatter().buildMessages(messages as never, { participantMode: 'multiuser', assistantParticipant: 'Claude' } as never);
  return (wire as Array<{ role: string; content: ContentBlock[] }>)
    .filter((m) => m.role === 'assistant' && m.content.length > 1 && m.content.some((b) => textOf({ content: [b] }).startsWith('memory ')))
    .map(textOf);
};

/** The request limit that a compile fills: a new store's multiplier is provisional, so the adaptive select halves the limit. */
const limitFor = ({ renderStats }: CompileResult): number => {
  const { total, request, calibration } = renderStats!;
  return (total.tokens + request!.overheadTokens) * (calibration!.provisional && renderStats!.planVsActual ? calibration!.ceiling! : 1);
};

for (const [mode, options] of MODES) {
  describe(`a recall answer before the agent's raw turn: ${mode}`, () => {
    it("the agent's newest turn follows it: the resume turn goes between where it fits, and is left out where it doesn't", async () => {
      const { manager, strategy, compile, sent, converse } = await open(options);
      strategy.seed('L1-1', converse(30));
      manager.addMessage('Claude', [text('newest')]);
      const compiled = await compile(700);
      assert.deepEqual(shape(compiled.messages), ['question', 'answer', 'Context Manager: resume', 'Claude: newest']);
      assert.deepEqual(joined(compiled.messages), []);

      assert.ok(!(compiled.messages as Messages)[2]!.cacheBreakpoint, 'no cache marker ends on it');
      const tokens = sent(compiled.messages);
      const turn = sent([compiled.messages[2]!]);
      const { total, tail, middleRaw, planVsActual } = compiled.renderStats!;
      assert.equal(total.tokens, tokens, 'the stats count it');
      assert.equal(total.messages, 3, 'though not as a message of the selection');
      assert.equal(tail.tokens, sent([compiled.messages[3]!]), 'outside the recent window');
      assert.equal(middleRaw.tokens, turn);
      if (planVsActual) assert.deepEqual([planVsActual.planned, planVsActual.delta], [tokens, 0], 'the plan they report counts it too');

      assert.deepEqual(shape((await compile(tokens)).messages), shape(compiled.messages), 'a budget it fits sends it');
      const without = ['question', 'answer', 'Claude: newest'];
      for (const budget of [tokens - 1, tokens - turn]) {
        const tight = await compile(budget);
        assert.deepEqual(shape(tight.messages), without, 'one it is past leaves the two as they were');
        assert.equal(tight.renderStats!.total.tokens, tokens - turn);
      }
      await assert.rejects(compile(tokens - turn - 1), 'premise: the least that fits');

      const requestOverhead = { system: 'You keep the mill.' };
      const limit = limitFor(await compile(700, { requestOverhead }));
      assert.deepEqual(shape((await compile(700, { requestOverhead, requestLimitTokens: limit })).messages), shape(compiled.messages));
      assert.deepEqual(shape((await compile(700, { requestOverhead, requestLimitTokens: limit - 1 })).messages), without, 'nor past a request limit');
      manager.close();
    });

    it("the user's turn follows it: nothing goes between", async () => {
      const { manager, strategy, compile, converse } = await open(options);
      strategy.seed('L1-1', converse(30));
      manager.addMessage('User', [text('newest')]);
      assert.deepEqual(shape((await compile(700)).messages), ['question', 'answer', 'User: newest']);
      manager.close();
    });

    it("a user's message between the two, which the image strip fills with text: nothing goes in", async () => {
      const { manager, strategy, compile, converse } = await open({ ...options, imageStripDepthTokens: 1 });
      strategy.seed('L1-1', converse(30));
      const id = manager.addMessage('User', [{ type: 'image', source: { type: 'url', url: 'https://example.com/mill.png' } } as ContentBlock]);
      manager.pinRange(id, id);
      manager.addMessage('Claude', [text('newest')]);
      manager.addMessage('User', [text('ok')]);
      const { messages, renderStats } = await compile(4_000);
      assert.deepEqual(shape(messages).filter((m) => !m.startsWith('User: [image')), ['question', 'answer', 'Claude: newest', 'User: ok']);
      assert.equal(messages.length, 5, 'premise: the image was replaced with text');
      assert.deepEqual(joined(messages), []);
      if (renderStats!.planVsActual) {
        assert.deepEqual(shape((await compile(renderStats!.planVsActual.planned)).messages), shape(messages));
      }
      manager.close();
    });

    it("a raw turn of the agent's in the middle: only the boundary where it follows an answer gets one", async () => {
      const { manager, strategy, compile, sent, converse } = await open(options);
      // Turns 15 and 16 are raw: pinned under adaptive resolution, with a second summary after them, and not yet compressed without it.
      const adaptive = options.adaptiveResolution === true;
      const ids = converse(adaptive ? 33 : 19);
      strategy.seed('L1-1', ids.slice(0, 15));
      if (adaptive) for (const id of ids.slice(15, 17)) manager.pinRange(id, id);
      if (adaptive) strategy.seed('L1-2', ids.slice(17, 32));
      const { messages, renderStats } = await compile(1_600);
      assert.deepEqual(shape(messages), [
        'question', 'answer', 'Context Manager: resume', 'Claude: turn 15', 'User: turn 16',
        ...(adaptive ? ['question', 'answer', 'User: turn 32'] : ['Claude: turn 17', 'User: turn 18']),
      ]);
      assert.deepEqual(joined(messages), []);
      assert.equal(renderStats!.total.tokens, sent(messages));
      manager.close();
    });
  });
}

describe("an agent's message stored in parts, after a recall answer, gets one resume turn", () => {
  for (const [mode, options] of ADAPTIVE) {
    it(mode, async () => {
      const { manager, strategy, compile, converse } = await open({ ...options, targetChunkTokens: 1_000 });
      strategy.seed('L1-1', converse(30));
      strategy.recentFrom(30);
      manager.addMessage('Claude', [text('newest, ' + 'a long reply about the river '.repeat(300))]);
      const { messages, renderStats } = await compile(5_000);
      assert.ok(renderStats!.tail.messages > 1, 'premise: ingress split it');
      assert.deepEqual(shape(messages), ['question', 'answer', 'Context Manager: resume', 'Claude: newest']);
      assert.equal(renderStats!.planVsActual!.delta, 0);
      assert.ok(renderStats!.middleRaw.tokens > 0, 'the stats count one');
      manager.close();
    });
  }
});

describe('room for some of the resume turns', () => {
  for (const [mode, options] of ADAPTIVE) {
    it(`${mode}: the fold stays as it is, and the oldest places get theirs`, async () => {
      const { manager, strategy, compile, sent, converse } = await open({ ...options, compressionSlackRatio: 0 });
      const ids = converse(33);
      strategy.seed('L1-1', ids.slice(0, 15));
      for (const id of ids.slice(15, 17)) manager.pinRange(id, id);
      strategy.seed('L1-2', ids.slice(17, 33));
      manager.addMessage('Claude', [text('newest')]);
      const all = await compile(4_000);
      assert.deepEqual(shape(all.messages), [
        'question', 'answer', 'Context Manager: resume', 'Claude: turn 15', 'User: turn 16',
        'question', 'answer', 'Context Manager: resume', 'Claude: newest',
      ]);
      const tokens = sent(all.messages);
      const turn = sent([all.messages[2]!]);
      const one = await compile(tokens - 1);
      assert.deepEqual(shape(one.messages), shape(all.messages).filter((_, i) => i !== 7));
      assert.equal(one.renderStats!.total.tokens, sent(one.messages));
      assert.deepEqual(shape((await compile(tokens - 2 * turn)).messages), shape(all.messages).filter((_, i) => i !== 2 && i !== 7));
      manager.close();
    });
  }
});

it('a stub the pairing repair adds under a request limit comes before the resume turn', async () => {
  const { manager, strategy, compile, converse } = await open({ adaptiveResolution: true });
  const requestOverhead = { system: 'You keep the mill.' };
  strategy.seed('L1-1', converse(30));
  strategy.recentFrom(30);
  manager.addMessage('Claude', [text('newest, '), { type: 'tool_use', id: 'call-1', name: 'look', input: {} } as ContentBlock]);
  manager.addMessage('User', [text('well?')]);
  const all = await compile(4_000, { requestOverhead });
  const at = shape(all.messages).indexOf('Context Manager: resume');
  assert.ok(at > 0 && all.messages.some((m) => m.content.some((b) => b.type === 'tool_result')), 'premise: a turn and a stub');
  const limit = limitFor(all);
  const tight = await compile(4_000, { requestOverhead, requestLimitTokens: limit - 1 });
  assert.deepEqual(tight.messages.map((m) => m.content), all.messages.filter((_, i) => i !== at).map((m) => m.content));
  manager.close();
});

describe('a window being prepared', () => {
  it('a goal the context is past only with its resume turn is reached, and the switch to it leaves the turn out', async () => {
    const { manager, strategy, compile, sent, converse } = await open({ adaptiveResolution: true, foldingStrategy: 'kv-stable', compressionSlackRatio: 0 });
    strategy.seed('L1-1', converse(30));
    manager.addMessage('Claude', [text('newest, ' + 'a long reply about the river '.repeat(800))]);
    const wide = await compile(10_000);
    const goal = sent(wide.messages) - 1;
    strategy.updateHotContextSettings({ preparedWindowTokens: goal, transitionPaceTokens: 100_000 });
    for (let turn = 0; turn < 3; turn++) {
      assert.deepEqual(shape((await compile(10_000)).messages), ['question', 'answer', 'Context Manager: resume', 'Claude: newest']);
      const { prepared, blocked } = strategy.getHotContextSettings();
      assert.deepEqual({ prepared, blocked }, { prepared: true, blocked: undefined });
    }
    assert.deepEqual(shape((await compile(goal)).messages), ['question', 'answer', 'Claude: newest']);
    assert.equal(strategy.getHotContextSettings().prepared, true);
    manager.close();
  });
});

describe('kv-unified: the resume turn and the cache reference', () => {
  it('carries no marker, and the accepted markers stay credited', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const { manager, strategy, compile, converse } = await open({ adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified: KV_UNIFIED });
    const ids = converse(41);
    strategy.seed('L1-1', ids.slice(0, 15));
    strategy.seed('L1-2', ids.slice(16, 40));
    manager.pinRange(ids[15]!, ids[15]!);
    const hash = { kvUnifiedImmutablePrefixHash: 'immutable-v1' };
    const first = await compile(1_500, hash);
    const marks = (first.messages as Messages).flatMap((m, i) => (m.cacheBreakpoint ? [i] : []));
    const at = shape(first.messages).indexOf('Context Manager: resume');
    assert.ok(at > 0 && !marks.includes(at), 'the turn carries no breakpoint');
    assert.ok(marks.some((i) => i > at), 'premise: a breakpoint comes after it');

    strategy.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'r1', layoutHash: 'l1' });
    strategy.reportKvUnifiedAccepted({
      submissionId: 's1',
      wireReceipt: { requestHash: 'r1', markers: marks.map((i, ordinal) => ({ ordinal, prefixHash: `p${i}`, estimatedOffset: 0 })) },
    });
    const internals = strategy as unknown as { kvUnifiedReceipts: KvUnifiedReceiptChain; kvUnifiedSolveCache: { markers: unknown[] } | null };

    manager.addMessage('Claude', [text('a reply')]);
    manager.addMessage('User', [text('a question')]);
    const next = await compile(1_500, hash);
    assert.deepEqual(shape(next.messages).slice(0, first.messages.length), shape(first.messages), 'premise: an append');
    assert.equal(internals.kvUnifiedSolveCache!.markers.length, marks.length, 'every marker is still credited');
    assert.deepEqual(warn.mock.calls.filter((call) => String(call.arguments[0]).includes('the cache check')), []);
    manager.close();
  });
});
