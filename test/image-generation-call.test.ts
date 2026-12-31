/**
 * An OpenAI Responses `image_generation_call` holds its image as base64 in
 * `result`. membrane has no block for the item, so it arrives as a text block
 * with no text whose `rawItem` is the whole item, and its replay sends the
 * image again. Everything that counts, prices or replaces images treats that
 * block as an image; every other opaque item stays as it was.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { OpenAIResponsesFormatter } from '@animalabs/membrane';
import type { ContentBlock } from '@animalabs/membrane';
import type { ContextEntry, StoredMessage, SummaryEntry } from '../src/index.js';
import { attributeEntries, coversStoredContent } from '../src/compile-provenance.js';
import { imagePayload, inlineImageBytes, isImageBlock } from '../src/inline-images.js';
import { CAP_OMISSION_TEXT, capContent } from '../src/strategies/message-cap.js';
import { placeItems, unplaceItems } from './_harness/placed-store.js';

// Read once, when the store's module loads: every message but the newest two is light, however few there are.
process.env.CONTEXT_MANAGER_LIGHT_FROM = '0';
process.env.CONTEXT_MANAGER_WHOLE_TAIL = '2';
const { AutobiographicalStrategy, ContextLog, ContextManager, MessageStore, WindowedPassthroughStrategy } = await import('../src/index.js');
const { factsOf } = await import('../src/message-facts.js');

const dir = mkdtempSync(join(tmpdir(), 'image-generation-call-'));
let n = 0;
const fresh = () => join(dir, `store-${n++}`);
after(() => { unplaceItems(); rmSync(dir, { recursive: true, force: true }); });

const PLACEHOLDER = '[image not shown: this context keeps only some images]';
const BUDGET = { maxTokens: 1_000_000, reserveForResponse: 0 };

type Item = { type: string; id?: string; result?: unknown };
const itemOf = (block: ContentBlock): Item | undefined => (block as { rawItem?: Item }).rawItem;
const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const carrier = (item: Item): ContentBlock => ({ type: 'text', text: '', rawItem: item }) as unknown as ContentBlock;
const call = (id: string, result: unknown = 'R'.repeat(5000)): ContentBlock =>
  carrier({ type: 'image_generation_call', id, status: 'completed', result } as Item);
const generated = (): ContentBlock => ({ type: 'generated_image', data: 'G'.repeat(5000), mimeType: 'image/png' }) as unknown as ContentBlock;
const search = (): ContentBlock => carrier({ type: 'web_search_call', id: 'ws_1', result: 'S'.repeat(5000) });
const reasoning = (id: string): ContentBlock =>
  ({ type: 'redacted_thinking', data: `enc-${id}`, rawItem: { type: 'reasoning', id, encrypted_content: `enc-${id}`, summary: [] } }) as unknown as ContentBlock;

const strategies = {
  autobiographical: (limits: object) =>
    new AutobiographicalStrategy({ headWindowTokens: 0, recentWindowTokens: 1_000_000, ...limits } as never),
  'autobiographical, adaptive': (limits: object) =>
    new AutobiographicalStrategy({ adaptiveResolution: true, headWindowTokens: 0, recentWindowTokens: 1_000_000, ...limits } as never),
  'windowed passthrough': (limits: object) => new WindowedPassthroughStrategy(limits as never),
};

/** Compiles one agent message per content, each followed by a user's. */
async function compile(strategy: ReturnType<(typeof strategies)[keyof typeof strategies]>, contents: ContentBlock[][]): Promise<ContentBlock[][]> {
  const cm = await ContextManager.open({ path: fresh(), strategy: strategy as never });
  try {
    contents.forEach((content, i) => {
      cm.addMessage('User', [text(`ask ${i}`)]);
      cm.addMessage('Claude', content);
    });
    const { messages } = await cm.compile(BUDGET);
    return messages.filter((m) => m.participant === 'Claude').map((m) => m.content);
  } finally {
    await cm.close();
  }
}

/** The ids of the calls a request still carries, and how many placeholders it has. */
const liveCalls = (messages: ContentBlock[][]): string[] =>
  messages.flat().map(itemOf).filter((item) => item?.type === 'image_generation_call').map((item) => item!.id!);
const placeholders = (messages: ContentBlock[][]): number =>
  messages.flat().filter((b) => b.type === 'text' && b.text === PLACEHOLDER).length;

describe('a Responses image_generation_call', () => {
  it('is an image, with its result as payload; a call without an image and any other opaque item are not', () => {
    const block = call('ig_1', 'abcd');
    assert.deepEqual([isImageBlock(block), inlineImageBytes(block), imagePayload(block)], [true, 4, 'abcd']);
    for (const other of [call('ig_2', null), call('ig_3', ''), search(), text('plain'), { type: 'text', text: '', rawItem: null } as unknown as ContentBlock]) {
      assert.deepEqual([isImageBlock(other), inlineImageBytes(other)], [false, 0], JSON.stringify(other).slice(0, 80));
    }
  });

  it('is priced as a generated image by both estimators, whatever its size, top-level or nested', () => {
    const js = JsStore.openOrCreate({ path: fresh() });
    try {
      MessageStore.register(js);
      ContextLog.register(js);
      const store = new MessageStore(js);
      const log = new ContextLog(js).createView();
      const nested = (block: ContentBlock) => ({ type: 'tool_result', toolUseId: 't', content: [block] }) as unknown as ContentBlock;
      for (const price of [
        (content: ContentBlock[]) => store.estimateTokens({ content } as never),
        (content: ContentBlock[]) => log.estimateTokens({ index: 0, participant: 'Claude', content }),
      ]) {
        assert.equal(price([generated()]), 1600, 'premise');
        assert.deepEqual([price([call('a', 'x')]), price([call('b', 'x'.repeat(400_000))]), price([nested(call('c'))])], [1600, 1600, 1600]);
        assert.deepEqual([price([call('d', null)]), price([search()])], [0, 0], 'what carries no image keeps its price');
      }
    } finally {
      js.close();
    }
  });

  it("weighs as an image in the fold planner's salience", () => {
    const salience = (block: ContentBlock): number =>
      (AutobiographicalStrategy as unknown as { computeStaticSalience(m: StoredMessage): number })
        .computeStaticSalience({ id: 'm', sequence: 0, participant: 'Claude', content: [block], timestamp: new Date(0) });
    assert.equal(salience(call('ig')), salience(generated()));
  });

  for (const [name, make] of Object.entries(strategies)) {
    for (const [limit, limits] of Object.entries({
      maxLiveImages: { maxLiveImages: 1 },
      maxLiveImageBytes: { maxLiveImageBytes: 6000 },
      imageCeiling: { imageCeiling: 1 },
      imageByteCeiling: { imageByteCeiling: 6000 },
      imageStripDepthTokens: { imageStripDepthTokens: 1700 },
      'imageStripHysteresisRatio (memory only)': { maxLiveImages: 2, imageStripHysteresisRatio: 0.5 },
    })) {
      if (name === 'windowed passthrough' && 'imageStripHysteresisRatio' in limits) continue;
      it(`${name}: ${limit} keeps the newest and replaces the others`, async () => {
        const messages = await compile(make(limits), [1, 2, 3].map((i) => [call(`ig_${i}`), text(`reply ${i}`)]));
        assert.deepEqual(liveCalls(messages), ['ig_3']);
        assert.equal(placeholders(messages), 2);
      });
    }

    it(`${name}: shares the limit with other images, and leaves other opaque items whole`, async () => {
      const messages = await compile(make({ maxLiveImages: 1 }), [[search(), call('ig_1'), text('one')], [generated(), text('two')]]);
      assert.deepEqual(liveCalls(messages), []);
      assert.equal(placeholders(messages), 1);
      assert.ok(messages.flat().some((b) => b.type === 'generated_image'));
      assert.ok(messages.flat().some((b) => itemOf(b)?.type === 'web_search_call'));
    });

    it(`${name}: past the message cap it stays, and its message's images keep their own verdicts`, async () => {
      // The cut drops the text between the two calls. Were a call past the cap
      // dropped with it, the verdicts would be read against the wrong images.
      const messages = await compile(make({ maxLiveImages: 2, maxMessageTokens: 20 }), [
        [text('long '.repeat(100)), call('ig_1'), text('dropped'), call('ig_2'), generated()],
      ]);
      assert.deepEqual(liveCalls(messages), ['ig_1', 'ig_2']);
      assert.equal(placeholders(messages), 1);
      assert.ok(!messages.flat().some((b) => b.type === 'generated_image'), 'the third image is the one replaced');
    });

    it(`${name}: a replaced call sends no image, and the reasoning that led to it gives up its id`, async () => {
      const messages = await compile(make({ maxLiveImages: 1 }), [
        [reasoning('rs_1'), call('ig_1'), text('one')],
        [reasoning('rs_2'), call('ig_2'), text('two')],
      ]);
      const { messages: items } = new OpenAIResponsesFormatter().buildMessages(
        messages.map((content) => ({ participant: 'Claude', content })),
        { assistantParticipant: 'Claude' } as never,
      ) as unknown as { messages: Item[] };
      assert.deepEqual(items.map((item) => [item.type, item.id]), [
        ['reasoning', undefined], ['message', undefined],
        ['reasoning', 'rs_2'], ['image_generation_call', 'ig_2'], ['message', undefined],
      ]);
      assert.equal(JSON.stringify(items[1]).includes(PLACEHOLDER), true);
    });
  }

  it("a replaced call's price comes off: the plan counts what is sent", async () => {
    const strategy = strategies['autobiographical, adaptive']({ maxLiveImages: 1 });
    const cm = await ContextManager.open({ path: fresh(), strategy: strategy as never });
    for (const i of [1, 2, 3]) cm.addMessage('Claude', [call(`ig_${i}`), text(`reply ${i}`)]);
    const { messages } = await cm.compile(BUDGET);
    const store = (cm as unknown as { messageStore: { estimateTokens(m: unknown): number } }).messageStore;
    const sent = messages.reduce((sum, m) => sum + store.estimateTokens({ content: m.content }), 0);
    assert.ok(sent > 1600 && sent < 3200, `premise: one image is sent (${sent})`);
    assert.equal(cm.getRenderStats()!.total.tokens, sent);
    await cm.close();
  });

  it('passes the per-message cap as an image does, and text past the cap still leaves its marker', () => {
    const kept = call('ig_1');
    const estimate = (content: ContentBlock[]): number => content.reduce((sum, b) => sum + (b.type === 'text' ? b.text.length / 4 : 0), 0);
    const out = capContent([text('x'.repeat(100)), text('dropped'), kept, search()], 10, estimate);
    assert.equal(out.length, 3);
    assert.equal((out[1] as { text: string }).text, CAP_OMISSION_TEXT);
    assert.equal(out[2], kept, 'the image is kept whole; an opaque item that is no image goes with the text, as before');
  });

  it('kept past the cap of a combined recall answer, it counts for its own summary only', () => {
    class Exposed extends AutobiographicalStrategy {
      render(entries: SummaryEntry[], cap: number) { return this.renderCombinedRecallAnswer(entries, cap); }
    }
    const summary = (id: string, responseContent: ContentBlock[]): SummaryEntry => ({
      id, level: 1, content: 'memory', tokens: 4, sourceLevel: 0, sourceIds: [id], sourceRange: { first: id, last: id }, created: 0, responseContent,
    });
    // The cap ends inside A. The separator becomes the marker, B's text is dropped, and C's image survives.
    const { content, refs } = new Exposed({}).render([
      summary('A', [text('x'.repeat(400))]), summary('B', [text('second answer')]), summary('C', [call('ig_c')]),
    ], 50);
    assert.ok(content.some((b) => itemOf(b)?.id === 'ig_c'), 'premise: the image survived');
    assert.deepEqual(refs.map((r) => r.id + (r.partial ? '~' : '')), ['A~', 'C']);
  });

  it('replaced, it leaves a body no longer whole; the same image, copied or not, covers it', () => {
    const stored = [call('ig_1'), text('reply')];
    assert.equal(coversStoredContent([text(PLACEHOLDER), text('reply')], stored), false);
    assert.equal(coversStoredContent([text('reply')], stored), false);
    assert.equal(coversStoredContent([call('ig_1', 'other'), text('reply')], stored), false);
    assert.equal(coversStoredContent([{ ...stored[0]! }, text('reply')], stored), true);
    assert.equal(coversStoredContent([text('reply')], [search(), text('reply')]), true, 'another opaque item is read as before');
  });

  /** Twelve turns that ask for a picture and get `reply`, folded by a model that notes what it's sent. */
  const summarize = async (reply: (i: number) => ContentBlock[]) => {
    const requests: ContentBlock[][] = [];
    const membrane = {
      complete: async (request: { messages: Array<{ content: ContentBlock[] }> }) => {
        requests.push(request.messages.flatMap((m) => m.content));
        return { stopReason: 'end_turn', content: [text('a memory of the drawings ' + 'x '.repeat(20))], usage: { inputTokens: 100, outputTokens: 20 } };
      },
    };
    const strategy = new AutobiographicalStrategy({
      compressionModel: 'mock', hierarchical: true, targetChunkTokens: 3000, headWindowTokens: 0, recentWindowTokens: 0, attachmentsIgnoreSize: false,
    } as never);
    const cm = await ContextManager.open({ path: fresh(), strategy: strategy as never, membrane: membrane as never });
    for (let i = 0; i < 12; i++) {
      cm.addMessage('User', [text(`Draw animal ${i}.`)]);
      cm.addMessage('Claude', reply(i));
    }
    for (let i = 0; i < 200 && !cm.isReady(); i++) await cm.tick();
    const summaries = (strategy as unknown as { summaries: SummaryEntry[] }).summaries.map((s) => s.content);
    await cm.close();
    return { requests, summaries };
  };

  it('a stretch of drawings is summarized, not stubbed as a quiet one, and the summarizer is told of each image', async () => {
    const { requests, summaries } = await summarize((i) => [call(`ig_${i}`)]);
    assert.ok(requests.length > 0, 'the model was asked');
    assert.ok(!summaries.some((s) => s.includes('quiet stretch')), summaries[0]);
    for (const blocks of requests) {
      assert.ok(blocks.some((b) => b.type === 'text' && b.text === PLACEHOLDER), 'an image shows as the placeholder');
      assert.ok(!blocks.some((b) => itemOf(b)), 'and no raw item rides the request');
    }
    const quiet = await summarize(() => [search()]);
    assert.ok(quiet.requests.length === 0, 'another opaque item is read as before');
  });

  it('is priced in a compression request as the placeholder it is sent as', () => {
    const strategy = new AutobiographicalStrategy({});
    const js = JsStore.openOrCreate({ path: fresh() });
    try {
      MessageStore.register(js);
      const messageStore = new MessageStore(js).createView();
      const sent = (content: ContentBlock[]): number =>
        (strategy as unknown as { sentTokensOf(content: ContentBlock[], ctx: unknown): number }).sentTokensOf(content, { messageStore });
      assert.equal(sent([call('ig_1'), text('hi')]), sent([text(PLACEHOLDER), text('hi')]));
    } finally {
      js.close();
    }
  });

  it('a long reply stored in parts keeps it, sends it with its reasoning, and prices what it sends', async () => {
    const strategy = new AutobiographicalStrategy({ adaptiveResolution: true, targetChunkTokens: 200, headWindowTokens: 0, recentWindowTokens: 1_000_000 } as never);
    const cm = await ContextManager.open({ path: fresh(), strategy: strategy as never });
    cm.addMessage('User', [text('ask')]);
    cm.addMessage('Claude', [reasoning('rs_1'), call('ig_1'), search(), text('a long reply. '.repeat(300))]);
    const inner = (cm as unknown as { messageStore: { getAll(): StoredMessage[]; estimateTokens(m: unknown): number } }).messageStore;
    const parts = inner.getAll().filter((m) => m.bodyGroupId);
    assert.ok(parts.length > 1, 'premise: the reply is stored in parts');
    const { messages } = await cm.compile(BUDGET);
    const sent = messages.flatMap((m) => m.content);
    assert.deepEqual(sent.map(itemOf).filter(Boolean).map((item) => item!.id), ['rs_1', 'ig_1'], 'other opaque items are left out, as before');
    const price = messages.reduce((sum, m) => sum + inner.estimateTokens({ content: m.content }), 0);
    // Each part's text is rounded up on its own.
    assert.ok(Math.abs(cm.getRenderStats()!.total.tokens - price) <= parts.length, `planned ${cm.getRenderStats()!.total.tokens}, sent ${price}`);
    await cm.close();
  });

  it('a body joined from its parts is whole only with the image', () => {
    const part = (id: string, shardIndex: number, content: ContentBlock[]): StoredMessage =>
      ({ id, sequence: shardIndex, participant: 'Claude', content, timestamp: new Date(0), bodyGroupId: 'g', shardIndex, shardCount: 2 });
    const parts = [part('a', 0, [text('one '), call('ig_1')]), part('b', 1, [text('two')])];
    const complete = (content: ContentBlock[]): boolean => {
      const entry: ContextEntry = { index: 0, sourceMessageIds: ['a', 'b'], sourceRelation: 'copy', participant: 'Claude', content };
      const source = attributeEntries([entry], parts, (id) => parts.findIndex((m) => m.id === id)).sources[0]!;
      return source.kind === 'raw' && source.bodies[0]!.complete;
    };
    assert.equal(complete([call('ig_1'), text('one two')]), true);
    assert.equal(complete([text(PLACEHOLDER), text('one two')]), false);
  });

  it('joined from a part, it is judged as stored on that part, as any image is', () => {
    const strategy = new AutobiographicalStrategy({}) as unknown as {
      joinParts(parts: Array<{ sourceMessageId: string; content: ContentBlock[] }>): ContentBlock[];
      _storedOn: WeakMap<ContentBlock, string>;
    };
    const blocks = [call('ig_1'), generated()];
    const joined = strategy.joinParts([
      { sourceMessageId: 'a', content: [text('one ')] },
      { sourceMessageId: 'b', content: [text('two'), ...blocks] },
    ]);
    assert.deepEqual(joined, [...blocks, text('one two')]);
    assert.deepEqual(blocks.map((block) => strategy._storedOn.get(block)), ['b', 'b']);
  });

  it("shows as an image in formatChunkForCompression's transcript", () => {
    const format = (content: ContentBlock[]): string =>
      (new AutobiographicalStrategy({}) as unknown as { formatChunkForCompression(chunk: unknown): string })
        .formatChunkForCompression({ messages: [{ participant: 'Claude', content }] });
    assert.equal(format([call('ig_1')]), format([generated()]));
  });

  it('a store whose kept facts are from the release before is measured again', async () => {
    const seen = placeItems();
    try {
      const path = fresh();
      const open = () => ContextManager.open({ path, strategy: new AutobiographicalStrategy({ hierarchical: true, adaptiveResolution: true } as never) });
      const inner = (cm: Awaited<ReturnType<typeof open>>) => (cm as unknown as { messageStore: { getAll(): StoredMessage[]; estimateTokens(m: StoredMessage): number } }).messageStore;
      let cm = await open();
      for (let i = 0; i < 10; i++) cm.addMessage('Claude', [call(`ig_${i}`)]);
      await cm.close();
      cm = await open();
      inner(cm).getAll();
      await cm.close();
      assert.ok(seen.derived.size > 0, 'premise: facts were kept');
      // As the release before wrote them: version 6, each call at 0 tokens and no images.
      for (const parts of seen.derived.values()) {
        parts.splice(0, parts.length, ...parts.map((part) => {
          const columns = JSON.parse(part.toString()) as { version: number; tokens: number[]; sparse: object };
          return Buffer.from(JSON.stringify({ ...columns, version: 6, tokens: columns.tokens.map(() => 0), sparse: {} }));
        }));
      }
      cm = await open();
      const oldest = inner(cm).getAll()[0]!;
      const facts = factsOf(oldest);
      assert.ok(facts, 'premise: the message is priced from its facts');
      assert.deepEqual([inner(cm).estimateTokens(oldest), facts.images], [1600, [[null, 5000, 1600]]]);
      await cm.close();
    } finally {
      unplaceItems();
    }
  });

  it('a calibration multiplier learned before the price is discarded where a store holds one, and kept elsewhere', async () => {
    const load = async (block: ContentBlock) => {
      const path = fresh();
      const open = () => ContextManager.open({ path, strategy: new AutobiographicalStrategy({ adaptiveResolution: true } as never) });
      type Inner = { strategy: { store: JsStore; calibrationStateId: string; _calibration: number } };
      let cm = await open();
      cm.addMessage('User', [text('ask')]);
      cm.addMessage('Claude', [block, text('reply')]);
      await cm.compile(BUDGET);
      const { store, calibrationStateId } = (cm as unknown as Inner).strategy;
      store.setStateJson(calibrationStateId, { multiplier: 1.4, at: 1, pricing: 7 });
      await cm.close();
      cm = await open();
      await cm.compile(BUDGET);
      const { _calibration } = (cm as unknown as Inner).strategy;
      await cm.close();
      return _calibration;
    };
    assert.deepEqual([await load(call('ig_1')), await load(search()), await load(generated())], [1, 1.4, 1.4]);
  });
});
