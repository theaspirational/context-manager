/**
 * `imagePolicy: 'placeholders'` (#100), for a model that takes no image
 * input: no request a strategy builds holds an image, whatever its shape and
 * wherever it sits, each is priced as the placeholder it's sent as, and the
 * store keeps the originals.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';
import {
  AutobiographicalStrategy, ContextManager, OverBudgetError, PassthroughStrategy, UncoveredDropError, WindowedPassthroughStrategy,
} from '../src/index.js';
import type { AutobiographicalOptions, ContextStrategy, MessageStoreView, StoredMessage } from '../src/index.js';
import { imagesIn } from '../src/inline-images.js';

const root = mkdtempSync(join(tmpdir(), 'image-policy-'));
after(() => rmSync(root, { recursive: true, force: true }));
let stores = 0;
const freshPath = (): string => join(root, `store-${stores++}`);

const PLACEHOLDER = '[image not shown: this context keeps only some images]';
const ROOMY = { maxTokens: 1_000_000, reserveForResponse: 0 };

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const base64 = (): ContentBlock => ({ type: 'image', source: { type: 'base64', data: 'AAAA', mediaType: 'image/png' } });
const remote = (): ContentBlock => ({ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }) as unknown as ContentBlock;
const generated = (): ContentBlock => ({ type: 'generated_image', data: 'BBBB', mimeType: 'image/png' }) as unknown as ContentBlock;
const call = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'shot', input: {} }) as ContentBlock;
/** A result nesting an image, with a raw replay form that would send it again. */
const result = (id: string): ContentBlock => ({
  type: 'tool_result', toolUseId: id, content: [text('the shot'), remote()],
  rawItem: { type: 'function_call_output', call_id: id, output: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] },
}) as unknown as ContentBlock;

type Sent = ReadonlyArray<{ content: ContentBlock[] }>;
const imageCount = (messages: Sent): number => messages.reduce((n, m) => n + [...imagesIn(m.content)].length, 0);
const placeholderCount = (messages: Sent): number => JSON.stringify(messages).split(PLACEHOLDER).length - 1;

/** An image of each shape, and one in the newest message. */
function addPictures(manager: ContextManager): string[] {
  return [
    manager.addMessage('User', [text('a photo'), base64()]),
    manager.addMessage('Claude', [text('a drawing'), generated()]),
    manager.addMessage('User', [text('a link'), remote()]),
    manager.addMessage('Claude', [text('looking'), call('t1')]),
    manager.addMessage('User', [result('t1')]),
    manager.addMessage('Claude', [text('seen')]),
    manager.addMessage('User', [text('and this, just now'), base64(), remote()]),
  ];
}
const PICTURES = 6;

/** No limit or ceiling of its own, so the policy alone can strip an image. */
const UNLIMITED = { imageCeiling: 0, imageByteCeiling: 0 };

type Policy = { imagePolicy?: 'live' | 'placeholders' };
const memory = (options: AutobiographicalOptions) => new AutobiographicalStrategy({
  overBudgetGraceRatio: 0, headWindowTokens: 0, recentWindowTokens: 1_000_000, ...options,
});
/** The settings of the folding strategy a host's recipe takes by default; none of them concerns images. */
const KV_UNIFIED = {
  policy: {
    alpha: 0.7, budgetLowRatio: 0.5, budgetHighRatio: 0.9, budgetUnderLambda: 10, budgetOverLambda: 10,
    cacheLambda: 1, cacheScale: 1000, cacheReadPrice: 0.1, cacheWritePrice: 1.25,
    continuityLambda: 1, continuityScale: 1000, continuityRecencyHalfLifeTokens: 1000, continuityRecencyFloor: 0.2,
    continuityStableHalfLife: 10, continuityStableFloor: 0.25,
  },
  tokenBucketSize: 100, continuityBucketSize: 100, fidelityBucketSize: 100, labelCeiling: 10_000, adoptEpsilon: 0,
  treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
};
const STRATEGIES: Record<string, (policy: Policy) => ContextStrategy> = {
  'memory, hierarchical': (policy) => memory({ adaptiveResolution: false, ...UNLIMITED, ...policy }),
  'memory, hierarchical, all head': (policy) => memory({ adaptiveResolution: false, headWindowTokens: 1_000_000, ...policy }),
  'memory, adaptive': (policy) => memory({ adaptiveResolution: true, ...UNLIMITED, ...policy }),
  'memory, kv-unified': (policy) => memory({
    adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified: KV_UNIFIED, compressionModel: 'm', ...policy,
  } as AutobiographicalOptions),
  // The rule that keeps the newest image of a trim decides nothing here.
  'memory, with hysteresis': (policy) => memory({ adaptiveResolution: true, maxLiveImages: 4, imageStripHysteresisRatio: 0.5, ...policy }),
  'windowed passthrough': (policy) => new WindowedPassthroughStrategy(policy),
  passthrough: (policy) => new PassthroughStrategy(policy),
};
const estimate = (manager: ContextManager, messages: Sent): number => {
  const store = (manager as unknown as { messageStore: MessageStoreView }).messageStore;
  return messages.reduce((sum, m) => sum + store.estimateTokens({ content: m.content } as StoredMessage), 0);
};

describe("imagePolicy 'placeholders': the compiled window", () => {
  for (const [name, make] of Object.entries(STRATEGIES)) {
    it(`${name}: sends no image, prices each as its placeholder, and sends them again under 'live'`, async () => {
      const path = freshPath();
      let manager = await ContextManager.open({ path, strategy: make({ imagePolicy: 'placeholders' }) });
      const ids = addPictures(manager);
      const stored = JSON.stringify(manager.getAllMessages());

      const { messages } = await manager.compile(ROOMY);
      assert.equal(imageCount(messages), 0);
      assert.equal(placeholderCount(messages), PICTURES, 'each image is its own placeholder');
      assert.ok(!JSON.stringify(messages).includes('example.com'), 'no raw replay form or URL brings one back');

      // What a host appends mid-turn is what the next compile sends.
      const plain = [ids[0]!, ids[2]!, ids[6]!];
      assert.deepEqual(manager.renderAsNewest(plain), [0, 2, 6].map((i) => messages[i]!.content));

      assert.equal(JSON.stringify(manager.getAllMessages()), stored, 'the store is as it was');
      manager.close();

      manager = await ContextManager.open({ path, strategy: make({ imagePolicy: 'live' }) });
      const live = (await manager.compile(ROOMY)).messages;
      assert.ok(imageCount(live) >= 1, 'the same store sends its images again');
      if (name !== 'memory, with hysteresis') assert.equal(imageCount(live), PICTURES);
      manager.close();
    });
  }

  for (const [name, make] of Object.entries(STRATEGIES)) {
    it(`${name}: budgets each image as its placeholder`, async () => {
      const manager = await ContextManager.open({ path: freshPath(), strategy: make({ imagePolicy: 'placeholders' }) });
      addPictures(manager);
      const { messages } = await manager.compile(ROOMY);
      const price = estimate(manager, messages);
      assert.ok(price < 1600, 'premise: all of it costs less than one image');
      assert.deepEqual((await manager.compile({ maxTokens: price, reserveForResponse: 0 })).messages.map((m) => m.content),
        messages.map((m) => m.content), 'all of it fits at the price of what is sent');
      const tighter = await manager.compile({ maxTokens: price - 1, reserveForResponse: 0 }).catch((err: unknown) => err);
      assert.ok(tighter instanceof OverBudgetError || tighter instanceof UncoveredDropError ||
        (tighter as { messages: Sent }).messages.length < messages.length, `a token less is refused, or sends less: ${tighter}`);
      manager.close();
    });
  }

  it("leaves 'live', the default, as it was", async () => {
    for (const make of Object.values(STRATEGIES)) {
      const sent: string[] = [];
      // null is unset too, as a host's JSON may hold it.
      for (const policy of [{}, { imagePolicy: undefined }, { imagePolicy: null }, { imagePolicy: 'live' }] as Policy[]) {
        const manager = await ContextManager.open({ path: freshPath(), strategy: make(policy) });
        addPictures(manager);
        sent.push(JSON.stringify((await manager.compile(ROOMY)).messages.map((m) => m.content)));
        manager.close();
      }
      assert.equal(sent[1], sent[0]);
      assert.equal(sent[2], sent[0]);
      assert.equal(sent[3], sent[0]);
    }
    assert.equal(new PassthroughStrategy().renderAsNewest, undefined, 'passthrough answers renderAsNewest under the policy alone');
  });

  it('applies whatever the limits and ceilings are, and logs nothing about them', async () => {
    const lines: string[] = [];
    const { error, warn } = console;
    console.error = console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    try {
      for (const limits of [UNLIMITED, { maxLiveImages: 900, imageCeiling: 1 }, { imageByteCeiling: 1 }]) {
        for (const strategy of [
          memory({ adaptiveResolution: true, imagePolicy: 'placeholders', ...limits }),
          new WindowedPassthroughStrategy({ imagePolicy: 'placeholders', ...limits }),
        ]) {
          const manager = await ContextManager.open({ path: freshPath(), strategy });
          addPictures(manager);
          assert.equal(imageCount((await manager.compile(ROOMY)).messages), 0);
          manager.close();
        }
      }
    } finally {
      Object.assign(console, { error, warn });
    }
    assert.deepEqual(lines.filter((line) => /image(Byte)?Ceiling|maxLiveImage/.test(line)), []);
  });

  it("a preview plans under the policy it's given, and leaves the next compile its own", async () => {
    const strategy = memory({ adaptiveResolution: true });
    const manager = await ContextManager.open({ path: freshPath(), strategy });
    addPictures(manager);
    const ctx = (manager as unknown as { createStrategyContext(): { messageStore: MessageStoreView; contextLog: never } }).createStrategyContext();
    // All over one view, whose listing keys the estimates a pass keeps.
    const preview = (imagePolicy: 'live' | 'placeholders') => {
      const { finalTokens, tailTokens, entries } = strategy.previewContext(ctx.messageStore, ctx.contextLog, ROOMY, { imagePolicy }, { render: true });
      assert.equal(finalTokens, estimate(manager, entries!), `${imagePolicy}: planned at what it sends`);
      return { finalTokens, tailTokens, images: imageCount(entries!) };
    };
    const live = preview('live');
    assert.equal(live.images, PICTURES);
    const none = preview('placeholders');
    assert.equal(none.images, 0);
    assert.ok(none.tailTokens < 1600 && live.tailTokens > PICTURES * 1600 * 0.9, `${none.tailTokens}, ${live.tailTokens}`);
    assert.deepEqual(preview('live'), live);
    assert.equal(imageCount((await manager.compile(ROOMY)).messages), PICTURES);
    manager.close();
  });

  it('throws for a policy it does not know', () => {
    const typo = { imagePolicy: 'placeholder' } as unknown as Policy;
    for (const make of Object.values(STRATEGIES)) assert.throws(() => make(typo), /imagePolicy must be 'live' or 'placeholders', got "placeholder"/);
  });
});

describe("imagePolicy 'placeholders': the requests that write memories", () => {
  function recorder() {
    const requests: NormalizedRequest[] = [];
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        requests.push(structuredClone(request));
        return { stopReason: 'end_turn', content: [text('What happened, in short. ' + 'word '.repeat(30))], usage: { inputTokens: 1000, outputTokens: 50 } };
      },
    };
    return { requests, membrane: membrane as never };
  }

  /** Messages with an image each, compressed as they arrive, and merged. */
  async function run(policy: Policy) {
    const { requests, membrane } = recorder();
    const strategy = new AutobiographicalStrategy({
      compressionModel: 'm', hierarchical: true, targetChunkTokens: 80, mergeThreshold: 2, headWindowTokens: 0, recentWindowTokens: 0, ...policy,
    });
    const manager = await ContextManager.open({ path: freshPath(), strategy, membrane });
    manager.setToolDefinitions([{ name: 'shot', description: 'takes a shot', inputSchema: { type: 'object', properties: {} } }]);
    const lines: string[] = [];
    const { error } = console;
    console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    try {
      for (let i = 0; i < 30; i++) {
        const words = text(`turn ${i} of steady talk about the mill `.repeat(3));
        manager.addMessage(i % 2 === 0 ? 'User' : 'Claude', i === 5 ? [words, call('t5'), result('t5')] : [words, i % 3 === 0 ? remote() : base64()]);
        for (let n = 0; n < 200 && !manager.isReady(); n++) await manager.tick();
      }
    } finally {
      console.error = error;
    }
    manager.close();
    return { requests, lines };
  }

  it('sends no image to the summarizer, in a chunk or in a merge', async () => {
    const live = await run({});
    assert.ok(live.requests.some((r) => imageCount(r.messages as Sent) > 0), 'premise: these requests hold images under live');

    const { requests, lines } = await run({ imagePolicy: 'placeholders' });
    const labels = lines.filter((line) => line.includes("imagePolicy 'placeholders'")).map((line) => /\[([^\]]+)\] ns=/.exec(line)?.[1]);
    assert.ok(labels.includes('canonical') && labels.includes('merge-l2'), `premise: both kinds of request held images: ${[...new Set(labels)]}`);
    assert.equal(requests.reduce((n, r) => n + imageCount(r.messages as Sent), 0), 0);
    assert.ok(!JSON.stringify(requests).includes('example.com'));
    assert.ok(requests.some((r) => placeholderCount(r.messages as Sent) > 0), 'the summarizer reads that an image was there');
    assert.ok(!lines.some((line) => line.includes('to stay under')), 'no limit is named for what the policy did');
  });

  // As on a route that refuses any request holding an image.
  it("gives a chunk its images had quarantined a fresh attempt, though its refusals have filled the shape cap", async () => {
    const path = freshPath();
    const requests: NormalizedRequest[] = [];
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        requests.push(structuredClone(request));
        return imageCount(request.messages as Sent) > 0
          ? { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 } }
          : { content: [text('What happened, in short.')], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
      },
    };
    /** One session over the store; each context budget is another request shape of its one chunk. */
    const session = async (policy: Policy, compressionContextBudgetTokens: number) => {
      const strategy = new AutobiographicalStrategy({
        compressionModel: 'm', targetChunkTokens: 100, headWindowTokens: 0, recentWindowTokens: 0, l1HoldbackChunks: 0,
        minChunkCharsForLLM: 0, mergeThreshold: 99, autoTickOnNewMessage: false, quarantineAlarmIntervalMs: 0,
        compressionRefusalCurveFallbacks: 0, compressionContextBudgetTokens, ...policy,
      });
      const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
      if (manager.getAllMessages().length === 0) {
        for (let i = 0; i < 6; i++) manager.addMessage(i % 2 === 0 ? 'User' : 'Claude', [text(`turn ${i} ${'of the mill '.repeat(12)}`), remote()]);
      }
      requests.length = 0;
      for (let n = 0; n < 50; n++) await manager.tick();
      const counts = { calls: requests.length, quarantined: strategy.getCompressionQuarantineStatus().count };
      manager.close();
      return counts;
    };
    for (const [i, budget] of [100_000, 101_000, 102_000].entries()) {
      const shape = await session({}, budget);
      assert.ok(shape.calls > 0 && shape.quarantined > i, `premise: the shape at ${budget} is tried and refused: ${JSON.stringify(shape)}`);
    }
    assert.equal((await session({}, 103_000)).calls, 0, 'premise: the cap holds a fourth shape');
    const fresh = await session({ imagePolicy: 'placeholders' }, 103_000);
    assert.ok(fresh.calls > 0, 'the chunk is tried again');
    assert.equal(fresh.quarantined, 0, 'and compressed, so its debt is paid');
  });

  it('prices a stored message as the request sends it', async () => {
    const strategy = memory({ imagePolicy: 'placeholders' });
    const manager = await ContextManager.open({ path: freshPath(), strategy });
    const ctx = (manager as unknown as { createStrategyContext(): { messageStore: MessageStoreView } }).createStrategyContext();
    const priced = strategy as unknown as { sentTokensOf(content: ContentBlock[], ctx: unknown): number };
    assert.equal(priced.sentTokensOf([text('a link'), remote()], ctx),
      ctx.messageStore.estimateTokens({ content: [text('a link'), text(PLACEHOLDER)] } as StoredMessage));
    manager.close();
  });

  it('tells a transition summary where an image was', async () => {
    for (const [policy, placeholders] of [[{}, 0], [{ imagePolicy: 'placeholders' }, 1]] as [Policy, number][]) {
      const { requests, membrane } = recorder();
      const strategy = new AutobiographicalStrategy({ compressionModel: 'm', headWindowTokens: 100_000, recentWindowTokens: 100_000, ...policy });
      const manager = await ContextManager.open({ path: freshPath(), strategy, membrane });
      manager.addMessage('User', [text('look at this'), remote()]);
      await strategy.generateTransitionSummary((manager as unknown as { createStrategyContext(): never }).createStrategyContext());
      assert.equal(imageCount(requests[0]!.messages as Sent), 0);
      assert.equal(placeholderCount(requests[0]!.messages as Sent), placeholders);
      manager.close();
    }
  });
});
