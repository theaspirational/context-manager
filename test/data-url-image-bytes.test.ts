/**
 * A `data:` URL image counts toward the byte limits as the base64 membrane's
 * dataUrlImage gives for it: the payload percent-decoded, and encoded as
 * base64 when the URL isn't base64 already.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import type { StoredMessage } from '../src/index.js';
import { inlineImageBytes } from '../src/inline-images.js';
import { placeItems, unplaceItems } from './_harness/placed-store.js';

// Read once, when the store's module loads: every message but the newest two is light, however few there are.
process.env.CONTEXT_MANAGER_LIGHT_FROM = '0';
process.env.CONTEXT_MANAGER_WHOLE_TAIL = '2';
const { AutobiographicalStrategy, ContextManager, WindowedPassthroughStrategy } = await import('../src/index.js');
const { factsOf } = await import('../src/message-facts.js');
// membrane doesn't export dataUrlImage, so this takes it from beside the package's entry.
const { dataUrlImage } = await import(new URL('./utils/image-media.js', import.meta.resolve('@animalabs/membrane')).href) as
  { dataUrlImage(url: string): { data: string } | undefined };

const dir = mkdtempSync(join(tmpdir(), 'data-url-image-bytes-'));
let n = 0;
const fresh = () => join(dir, `store-${n++}`);
after(() => { unplaceItems(); rmSync(dir, { recursive: true, force: true }); });

const BUDGET = { maxTokens: 1_000_000, reserveForResponse: 0 };
const urlImage = (url: string): ContentBlock => ({ type: 'image', source: { type: 'url', url } }) as unknown as ContentBlock;
const base64Image = (size: number): ContentBlock =>
  ({ type: 'image', source: { type: 'base64', data: 'A'.repeat(size), mediaType: 'image/png' } }) as ContentBlock;
/** 3,000 characters after the comma each; membrane gives 4,000 and 1,336 characters of base64. */
const raw = urlImage('data:image/png,' + 'x'.repeat(3000));
const escaped = urlImage('data:image/png,' + '%FF'.repeat(1000));

const strategies = {
  autobiographical: (limits: object) =>
    new AutobiographicalStrategy({ headWindowTokens: 0, recentWindowTokens: 1_000_000, ...limits } as never),
  'autobiographical, adaptive': (limits: object) =>
    new AutobiographicalStrategy({ adaptiveResolution: true, headWindowTokens: 0, recentWindowTokens: 1_000_000, ...limits } as never),
  'windowed passthrough': (limits: object) => new WindowedPassthroughStrategy(limits as never),
};

describe("a data: URL image's inline size", () => {
  it("is the length of the base64 membrane's dataUrlImage gives", () => {
    const count = (url: string): number => inlineImageBytes(urlImage(url));
    assert.deepEqual([raw, escaped].map(inlineImageBytes), [4000, 1336]);
    for (const url of [
      // Not base64, at each remainder of three, raw and escaped.
      ...['', 'x', 'xx', 'xxx', 'xxxx', '%FF', '%ff%0a', '%00x%7F', 'a,b%2Cc'].map((payload) => `data:image/png,${payload}`),
      // Escapes that aren't two hex digits stay as they are, at the end of the URL too.
      ...['%', '%%', '%4', '%G1', '%1G', '%%41', '%4%41', 'x%zz%20', '%E0%A4%A', '%FF%'].map((payload) => `data:image/png,${payload}`),
      // Characters past a byte.
      'data:image/png,é€😀',
      // base64, escaped or not, however the parameter is written.
      'data:image/png;base64,AAAA', 'data:image/png;base64,AA%3D%3D', 'data:image/png;base64,AAA%3d', 'data:image/png;base64,AA%2FA%',
      'DATA:image/png;BASE64,AA%3D%3D', 'data:image/png;name=a; base64 ,AA%3D%3D', 'data:;base64,AA%3D%3D',
      // Not base64, though the word is there.
      'data:base64,AAAAA', 'data:image/png;base64=1,AAAAA', 'data:image/png;x=base64,AAAAA', 'data:,x;base64,AA',
      // An escape in the type isn't the payload's.
      'data:image%2Fpng;base64,AAAA',
      // No comma, so no data.
      'data:', 'data:image/png', 'data:image/png;base64',
    ]) {
      assert.equal(count(url), dataUrlImage(url)!.data.length, url);
    }
    assert.equal(count('https://example.com/a%20b.png'), 0, 'a remote URL');
  });

  for (const [name, make] of Object.entries(strategies)) {
    it(`${name}: decides what maxLiveImageBytes keeps`, async () => {
      const live = async (images: ContentBlock[]): Promise<boolean[]> => {
        const cm = await ContextManager.open({ path: fresh(), strategy: make({ maxLiveImages: 0, maxLiveImageBytes: 3500 }) as never });
        try {
          for (const image of images) {
            cm.addMessage('User', [image]);
            cm.addMessage('Claude', [{ type: 'text', text: 'seen' }]);
          }
          const { messages } = await cm.compile(BUDGET);
          return messages.filter((m) => m.participant === 'User').map((m) => m.content.some((b) => b.type === 'image'));
        } finally {
          await cm.close();
        }
      };
      assert.deepEqual(await live([base64Image(1500), escaped]), [true, true], '1,500 + 1,336 fit in 3,500');
      assert.deepEqual(await live([raw]), [false], '4,000 do not');
    });
  }

  it("decides what a compression prompt's image budget keeps", () => {
    class Prepared extends AutobiographicalStrategy {
      kept(...images: ContentBlock[]): number {
        return this.prepareCompressionRequest({
          messages: images.map((image) => ({ participant: 'User', content: [image] })), config: { model: 'mock', maxTokens: 1000 },
        }).imagesKept;
      }
    }
    const strategy = new Prepared({ maxCompressionImageBytes: 3500 });
    assert.deepEqual([strategy.kept(base64Image(1500), escaped), strategy.kept(raw)], [2, 0]);
  });

  it('is measured again in a store whose kept facts hold the old count', async () => {
    const seen = placeItems();
    try {
      const path = fresh();
      const open = () => ContextManager.open({ path, strategy: new AutobiographicalStrategy({ hierarchical: true, adaptiveResolution: true } as never) });
      const all = (cm: Awaited<ReturnType<typeof open>>) => (cm as unknown as { messageStore: { getAll(): StoredMessage[] } }).messageStore.getAll();
      let cm = await open();
      for (let i = 0; i < 10; i++) cm.addMessage('User', [raw]);
      await cm.close();
      cm = await open();
      all(cm);
      await cm.close();
      assert.ok(seen.derived.size > 0, 'premise: facts were kept');
      // As they were written before: version 7, each image at the characters after the comma.
      for (const parts of seen.derived.values()) {
        parts.splice(0, parts.length, ...parts.map((part) => {
          const columns = JSON.parse(part.toString()) as { version: number; sparse: Record<string, { images: unknown }> };
          for (const sparse of Object.values(columns.sparse)) sparse.images = [[null, 3000, 1600]];
          return Buffer.from(JSON.stringify({ ...columns, version: 7 }));
        }));
      }
      cm = await open();
      const facts = factsOf(all(cm)[0]!);
      assert.ok(facts, 'premise: the message has facts');
      assert.deepEqual(facts.images, [[null, 4000, 1600]]);
      await cm.close();
    } finally {
      unplaceItems();
    }
  });
});
