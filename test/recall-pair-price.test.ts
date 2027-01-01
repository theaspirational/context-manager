/**
 * A recall pair is priced as it goes out (#305): its answer as
 * `maxMessageTokens` cuts it, and, where the provider measured the answer, the
 * recall envelope's tags on top of that measurement, which counts the reply
 * alone. The plan, the budget checks and the render stats all read that price.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import { recallEnvelopeAddedText, wrapRecallAnswerContent } from '../src/recall-envelope.js';
import type { AutobiographicalOptions, StoredMessage, SummaryEntry } from '../src/types/index.js';

const root = mkdtempSync(join(tmpdir(), 'recall-pair-price-'));
after(() => rmSync(root, { recursive: true, force: true }));
let stores = 0;

class SeedableStrategy extends AutobiographicalStrategy {
  seed(summary: SummaryEntry): SummaryEntry {
    this.pushSummary(summary);
    return summary;
  }
  pairCost(summary: SummaryEntry): number { return this.recallPairCost(summary); }
  reliefOfMerge(sources: SummaryEntry[]): number { return this.mergeRelief({ level: 2, sourceIds: sources.map((s) => s.id) })!; }
  setCap(maxMessageTokens: number): void {
    const self = this as unknown as { config: Record<string, unknown> };
    self.config = { ...self.config, maxMessageTokens };
  }
}

const summaryOf = (leaves: string[], content: string, tokens: number, responseContent?: ContentBlock[]): SummaryEntry => ({
  id: 'L1-1', level: 1, content, tokens, sourceLevel: 0, sourceIds: leaves,
  sourceRange: { first: leaves[0]!, last: leaves.at(-1)! }, created: 0, ...(responseContent ? { responseContent } : {}),
});
const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const MEMORY = 'what happened in that stretch of the conversation '.repeat(6);
/** A reply whose reasoning the estimate doesn't see, as its signature is short. */
const reply = (prose: string): ContentBlock[] => [{ type: 'thinking', thinking: '', signature: 'c2ln' } as ContentBlock, text(prose)];

async function open(options: AutobiographicalOptions, path = join(root, `store-${stores++}`)) {
  const strategy = new SeedableStrategy({ headWindowTokens: 0, recentWindowTokens: 8, targetChunkTokens: 100_000, overBudgetGraceRatio: 0, ...options });
  const manager = await ContextManager.open({ path, strategy });
  const store = (manager as unknown as { messageStore: { estimateTokens(message: StoredMessage): number } }).messageStore;
  return { manager, strategy, path, price: (content: ContentBlock[]): number => store.estimateTokens({ content } as StoredMessage) };
}

/** Thirty old messages the summary covers, past the tests' budget even where
 *  the cap cuts each, then a newest one that stays raw. */
function converse(manager: ContextManager, old = 'about the mill and the river beside it '.repeat(20)): string[] {
  const ids = Array.from({ length: 30 }, (_, i) => manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`turn ${i}, ${old}`)]));
  manager.addMessage('User', [text('the newest turn')]);
  return ids;
}

const MODES = [
  ['hierarchical', { adaptiveResolution: false }],
  ['hierarchical, a combined pair', { adaptiveResolution: false, positionedRecallPairs: false }],
  ['flat-profile', { adaptiveResolution: true }],
  ['kv-stable', { adaptiveResolution: true, foldingStrategy: 'kv-stable' }],
] as const satisfies ReadonlyArray<readonly [string, AutobiographicalOptions]>;

const ANSWERS: Array<[name: string, options: AutobiographicalOptions, tokens: number, responseContent?: ContentBlock[]]> = [
  ['an answer the cap cuts', { maxMessageTokens: 20 }, 90],
  ['an enveloped answer the cap cuts', { maxMessageTokens: 20, recallEnvelope: 'xml' }, 90],
  ['a measured answer in the xml envelope', { recallEnvelope: 'xml' }, 400, reply(MEMORY)],
  ['a measured answer in the bare envelope', { recallEnvelope: 'bare' }, 400, reply(MEMORY)],
  ['a measured answer the cap cuts', { maxMessageTokens: 20 }, 400, reply(MEMORY)],
  ['a measured answer the cap cuts, in the xml envelope', { maxMessageTokens: 20, recallEnvelope: 'xml' }, 400, reply(MEMORY)],
];

describe('a recall pair is priced as it goes out (#305)', () => {
  for (const [mode, modeOptions] of MODES) {
    for (const [name, options, tokens, responseContent] of ANSWERS) {
      it(`${mode}: ${name}`, async () => {
        const { manager, strategy, price } = await open({ ...modeOptions, ...options });
        const summary = strategy.seed(summaryOf(converse(manager), MEMORY, tokens, responseContent));
        const compile = (maxTokens: number) => manager.compile({ maxTokens, reserveForResponse: 0 });

        const compiled = await compile(700); // the adaptive modes fold to fit
        assert.equal(compiled.messages.length, 3, 'premise: a question, its answer and the newest turn');
        const answer = compiled.messages[1]!.content;
        if (options.maxMessageTokens) assert.match(JSON.stringify(answer), /truncated — original was/, 'premise: the cap cuts the answer');
        // What the provider measured past the whole answer's estimate. The tags aren't in its measurement.
        const tags = price([text(recallEnvelopeAddedText(summary, options.recallEnvelope))]);
        const whole = price(wrapRecallAnswerContent(responseContent ?? [text(MEMORY)], summary, options.recallEnvelope));
        const hidden = responseContent ? tokens + tags - whole : 0;
        if (responseContent) assert.ok(hidden > 100, `premise: the provider counted reasoning the estimate doesn't see: ${hidden}`);

        const sent = compiled.messages.reduce((sum, m) => sum + price(m.content), 0) + hidden;
        const { total, planVsActual } = compiled.renderStats!;
        assert.equal(total.tokens, sent, 'the stats count what goes out');
        if (planVsActual) assert.equal(planVsActual.planned, sent, 'and so does the plan');

        assert.deepEqual((await compile(sent)).messages.map((m) => m.content), compiled.messages.map((m) => m.content), 'a budget it fits sends it');
        await assert.rejects(compile(sent - 1), { name: /^(OverBudget|UncoveredDrop)Error$/ }, 'and one it is past refuses it');
        manager.close();
      });
    }
  }

  it("a price kept for one cap isn't served for another", () => {
    const strategy = new SeedableStrategy({});
    const summary = summaryOf(['m1'], MEMORY, 90);
    const fresh = (maxMessageTokens: number) => new SeedableStrategy({ maxMessageTokens }).pairCost(summary);
    assert.ok(fresh(20) < fresh(40) && fresh(40) < fresh(0), 'premise: each cap has its own price');
    for (const cap of [0, 20, 40, 0]) {
      strategy.setCap(cap);
      assert.equal(strategy.pairCost(summary), fresh(cap), `cap ${cap}`);
    }
  });
});

describe('what a merge is expected to free, before its level has a summary', () => {
  for (const [maxMessageTokens, parent] of [[200, 200], [5_000, 2_000], [0, 2_000]] as const) {
    it(`cap ${maxMessageTokens}: its sources' pairs, less ${parent} for its own`, async () => {
      const { manager, strategy } = await open({ maxMessageTokens });
      const sources = converse(manager).slice(0, 6).map((id, i) => strategy.seed({ ...summaryOf([id], MEMORY.repeat(8), 600), id: `L1-${i + 1}` }));
      const pairs = sources.reduce((sum, s) => sum + strategy.pairCost(s), 0);
      assert.equal(strategy.reliefOfMerge(sources), pairs - parent);
      assert.ok(pairs > parent, 'so merging six frees tokens, whatever the cap');
      manager.close();
    });
  }
});

describe('calibration pricing epoch 8: a recall answer the cap cuts', () => {
  for (const [name, options, discarded] of [
    ['discards an older multiplier where the cap cuts a summary', { maxMessageTokens: 60 }, true],
    ['keeps it, re-stamped, where the cap cuts none', { maxMessageTokens: 1_000 }, false],
    ['keeps it, re-stamped, where only the envelope added to a price', { recallEnvelope: 'xml' }, false],
  ] as const) {
    it(name, async () => {
      type Calibration = { _calibration: number; calibrationStateId: string; store: { setStateJson(id: string, value: unknown): void; getStateJson(id: string): unknown } };
      const calibrationOf = (strategy: AutobiographicalStrategy) => strategy as unknown as Calibration;
      const budget = { maxTokens: 10_000, reserveForResponse: 0 };
      const first = await open({ adaptiveResolution: true, ...options });
      // Short messages, which the cap leaves whole, so no earlier epoch reprices them.
      first.strategy.seed(summaryOf(converse(first.manager, 'about the mill'), MEMORY, 400, reply(MEMORY)));
      await first.manager.compile(budget);
      const held = calibrationOf(first.strategy);
      held.store.setStateJson(held.calibrationStateId, { multiplier: 0.8, at: 1, pricing: 7 });
      first.manager.close();

      const again = await open({ adaptiveResolution: true, ...options }, first.path);
      const { calibration } = (await again.manager.compile(budget)).renderStats!;
      const reopened = calibrationOf(again.strategy);
      assert.equal(reopened._calibration, discarded ? 1 : 0.8);
      assert.equal(calibration!.reset?.fromEpoch, discarded ? 7 : undefined);
      const saved = reopened.store.getStateJson(reopened.calibrationStateId) as { pricing?: number };
      assert.equal(saved.pricing, AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH);
      again.manager.close();
    });
  }
});
