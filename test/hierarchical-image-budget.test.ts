/**
 * The hierarchical selection, which runs while `adaptiveResolution` is off,
 * budgets a raw message as it sends it: an image the live-image limits strip
 * costs its placeholder, wherever the message is sent from (#235). So without
 * grace, the smallest budget that compiles is the price of what is sent.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, OverBudgetError, UncoveredDropError } from '../src/index.js';
import type { AutobiographicalOptions, StoredMessage, SummaryEntry } from '../src/types/index.js';

const root = mkdtempSync(join(tmpdir(), 'hierarchical-image-budget-'));
after(() => rmSync(root, { recursive: true, force: true }));
let stores = 0;

class SeedableStrategy extends AutobiographicalStrategy {
  seed(id: string, leaves: string[], content: string): void {
    this.pushSummary({
      id, level: 1, content, tokens: 20, sourceLevel: 0, sourceIds: leaves,
      sourceRange: { first: leaves[0]!, last: leaves.at(-1)! }, created: 0,
    } as SummaryEntry);
  }
}

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const image = (data: string): ContentBlock => ({ type: 'image', source: { type: 'base64', data, mediaType: 'image/png' } });
/** `n` user messages of prose, each with an image; the prose is longer than the cap the capped cases set. */
const pictures = (n: number): ContentBlock[][] =>
  Array.from({ length: n }, (_, i) => [text(`picture ${i} ${'of the mill '.repeat(40)}`), image('ABCDEFGH'[i]!.repeat(4))]);

async function open(options: AutobiographicalOptions, messages: ContentBlock[][]) {
  const strategy = new SeedableStrategy({
    adaptiveResolution: false, overBudgetGraceRatio: 0, headWindowTokens: 0, maxLiveImages: 1, ...options,
  });
  const manager = await ContextManager.open({ path: join(root, `store-${stores++}`), strategy });
  const ids = messages.map((content) => manager.addMessage('User', content));
  const store = (manager as unknown as { messageStore: { estimateTokens(message: StoredMessage): number } }).messageStore;
  const compile = async (maxTokens: number) => {
    const compiled = await manager.compile({ maxTokens, reserveForResponse: 0 });
    const blocks = compiled.messages.flatMap((m) => m.content);
    return {
      compiled,
      images: blocks.filter((b) => b.type === 'image').map((b) => (b as { source: { data: string } }).source.data),
      sent: compiled.messages.reduce((sum, m) => sum + store.estimateTokens({ content: m.content } as StoredMessage), 0),
    };
  };
  return { manager, strategy, ids, compile };
}

/** The window compiles at the price of what it sends, and at a token less is refused. */
async function assertBudgetIsWhatIsSent(compile: Awaited<ReturnType<typeof open>>['compile']) {
  const roomy = await compile(100_000);
  const tight = await compile(roomy.sent);
  assert.deepEqual(tight.compiled.messages, roomy.compiled.messages, 'the window goes out the same at the price of what it sends');
  assert.equal(tight.compiled.renderStats!.total.tokens, roomy.sent, 'and its stats count what is sent');
  await assert.rejects(compile(roomy.sent - 1),
    (err: unknown) => err instanceof OverBudgetError || err instanceof UncoveredDropError, 'a token less is refused');
  return roomy;
}

const REGIONS: ReadonlyArray<readonly [region: 'head' | 'middleRaw' | 'tail', name: string, options: AutobiographicalOptions]> = [
  ['tail', 'the recent window', {}],
  ['head', 'the head window', { headWindowTokens: 100_000 }],
  // No chunk closes at this size, so the middle goes out raw, apart from the message the seeded summary stands for.
  ['middleRaw', 'the middle around a recall pair', { recentWindowTokens: 1, targetChunkTokens: 100_000 }],
  ['middleRaw', 'the middle after a combined pair', { recentWindowTokens: 1, targetChunkTokens: 100_000, positionedRecallPairs: false }],
];

describe('the hierarchical selection budgets a stripped image as its placeholder', () => {
  for (const [region, name, options] of REGIONS) {
    for (const maxMessageTokens of [0, 60]) {
      it(`in ${name}${maxMessageTokens ? ', under maxMessageTokens' : ''}`, async () => {
        const { manager, strategy, ids, compile } = await open({ ...options, maxMessageTokens }, pictures(5));
        if (region === 'middleRaw') strategy.seed('L1-1', [ids[1]!], 'what happened at the mill');
        const { compiled, images } = await assertBudgetIsWhatIsSent(compile);
        assert.equal(images.length, 1, 'premise: every image but the newest is stripped');
        assert.equal(compiled.messages.findIndex((m) => JSON.stringify(m.content).includes('what happened at the mill')),
          region !== 'middleRaw' ? -1 : options.positionedRecallPairs === false ? 1 : 2,
          'premise: the recall pair goes out in its place, or combined, before the raw middle');
        assert.equal(JSON.stringify(compiled.messages).includes('truncated'), maxMessageTokens > 0, 'premise: the cap cuts only where it is set');
        assert.ok(compiled.renderStats![region].messages >= 3, `premise: ${name} holds the stripped images`);
        manager.close();
      });
    }
  }

  for (const [name, limit] of [
    ['imageStripDepthTokens', { maxLiveImages: 0, imageStripDepthTokens: 2_000 }],
    ['maxLiveImageBytes', { maxLiveImages: 0, maxLiveImageBytes: 5 }],
    ['imageStripHysteresisRatio', { maxLiveImages: 3, imageStripHysteresisRatio: 0.5 }],
  ] as const) {
    it(`under ${name}`, async () => {
      const { manager, compile } = await open(limit, pictures(4));
      const { images } = await assertBudgetIsWhatIsSent(compile);
      assert.ok(images.length > 0 && images.length < 4, 'premise: some of the images are stripped');
      manager.close();
    });
  }

  it("beside a summary: a folded message's image counts against the limit, as it does in the budget", async () => {
    const messages = pictures(6);
    const { manager, strategy, ids, compile } = await open(
      { headWindowTokens: 1_800, recentWindowTokens: 1_800, maxLiveImages: 2, targetChunkTokens: 100_000 }, messages);
    strategy.seed('L1-1', ids.slice(1, 5), 'what happened at the mill');
    const { compiled, images } = await assertBudgetIsWhatIsSent(compile);
    assert.equal(compiled.renderStats!.summaries.l1.count, 1, 'premise: a summary stands for the middle');
    assert.deepEqual(images, ['FFFF'], "the newest folded image takes the second slot, so the head's is stripped");
    manager.close();
  });
});
