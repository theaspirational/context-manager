/**
 * A document block is priced at the `tokenEstimate` its writer gave it, and at
 * the flat 1,000 without one (#376). Every document is stored as a blob, so the
 * estimate has to be kept with the blob's reference to count once stored.
 */
import { JsStore } from '@animalabs/chronicle';
import type { ContentBlock } from '@animalabs/membrane';
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import type { StoredMessage } from '../src/index.js';
import { placeItems, unplaceItems } from './_harness/placed-store.js';

// Read once, when the store's module loads: every message but the newest two is light, however few there are.
process.env.CONTEXT_MANAGER_LIGHT_FROM = '0';
process.env.CONTEXT_MANAGER_WHOLE_TAIL = '2';
const { AutobiographicalStrategy, ContextLog, ContextManager, PassthroughStrategy } = await import('../src/index.js');
const { factsOf } = await import('../src/message-facts.js');

const PATH = './test-document-token-estimate-store';
const clean = (): void => { if (existsSync(PATH)) rmSync(PATH, { recursive: true, force: true }); };

const source = { type: 'base64', data: 'JVBERi0xLjQK', mediaType: 'application/pdf' } as const;
const document = (extra: object = {}): ContentBlock => ({ type: 'document', source, ...extra }) as ContentBlock;
const text = (t: string): ContentBlock => ({ type: 'text', text: t });
/** Not a count of tokens, so the document is priced as one without an estimate. */
const NOT_ESTIMATES: unknown[] = [undefined, null, '9000', -1, NaN, Infinity];

const open = () => ContextManager.open({ path: PATH, strategy: new PassthroughStrategy() });
type Manager = Awaited<ReturnType<typeof open>>;
type Inner = { getAll(): StoredMessage[]; estimateTokens(message: StoredMessage): number; setTokenCalibration(factor: number): void };
const inner = (manager: Manager): Inner => (manager as unknown as { messageStore: Inner }).messageStore;
const price = (manager: Manager, id: string): number => inner(manager).estimateTokens(manager.getMessage(id)!);

describe("a document block's tokenEstimate", () => {
  beforeEach(clean);
  after(() => { unplaceItems(); clean(); });

  it('prices a stored document, live and after reopening', async () => {
    let manager = await open();
    const id = manager.addMessage('user', [document({ tokenEstimate: 9000 })]);
    const free = manager.addMessage('user', [document({ tokenEstimate: 0 })]);
    const check = (when: string): void => {
      assert.equal(price(manager, id), 9000, when);
      assert.equal(price(manager, free), 0, when);
      assert.deepStrictEqual(manager.getMessage(id)!.content, [{ type: 'document', source, tokenEstimate: 9000 }], when);
    };
    check('live');
    inner(manager).setTokenCalibration(1.5);
    assert.equal(price(manager, id), 13_500, 'the calibration applies on top, as to any block');
    inner(manager).setTokenCalibration(1);
    const stored = manager.getMessageWindow(0, 1, { resolveBlobs: false }).messages[0]!.content[0] as unknown as { ref: { tokenEstimate?: number } };
    assert.equal(stored.ref.tokenEstimate, 9000, 'kept beside the reference to its bytes');
    await manager.close();
    manager = await open();
    check('after reopening');
    await manager.close();
  });

  it('is left at 1,000, and stored as before, without a finite number that is 0 or more', async () => {
    let manager = await open();
    const ids = NOT_ESTIMATES.map((tokenEstimate) => manager.addMessage('user', [document({ tokenEstimate })]));
    await manager.close();
    manager = await open();
    ids.forEach((id, i) => {
      assert.equal(price(manager, id), 1000, String(NOT_ESTIMATES[i]));
      assert.deepStrictEqual(manager.getMessage(id)!.content, [{ type: 'document', source }], String(NOT_ESTIMATES[i]));
    });
    for (const { content } of manager.getMessageWindow(0, ids.length, { resolveBlobs: false }).messages) {
      assert.deepEqual(Object.keys((content[0] as unknown as { ref: object }).ref).sort(), ['hash', 'mediaType', 'originalType']);
    }
    await manager.close();
  });

  it('prices a document in a tool result, which is stored as given, by the same rule', async () => {
    const manager = await open();
    const result = (tokenEstimate: unknown) =>
      manager.addMessage('user', [{ type: 'tool_result', toolUseId: 't', content: [document({ tokenEstimate })] } as ContentBlock]);
    assert.equal(price(manager, result(9000)), 9000);
    // A new message with NaN or Infinity in a block stored as given is refused, so they can't get this far.
    for (const stamp of [undefined, null, '9000', -1]) assert.equal(price(manager, result(stamp)), 1000, String(stamp));
    await manager.close();
  });

  it('keeps a document that does not fit the budget at its estimate out of the request', async () => {
    const manager = await open();
    manager.addMessage('user', [document({ tokenEstimate: 9000 })]);
    manager.addMessage('agent', [text('read')]);
    manager.addMessage('user', [text('thanks')]);
    const { messages } = await manager.compile({ maxTokens: 5000, reserveForResponse: 0 });
    assert.ok(!messages.some((m) => m.content.some((b) => b.type === 'document')), JSON.stringify(messages));
    await manager.close();
  });

  it('prices a context log entry', () => {
    const store = JsStore.openOrCreate({ path: PATH });
    try {
      ContextLog.register(store);
      const log = new ContextLog(store);
      const prices = [document({ tokenEstimate: 9000 }), document(), document({ tokenEstimate: -1 })]
        .map((block) => log.estimateTokens(log.get(log.append('user', [block]).index)!));
      assert.deepEqual(prices, [9000, 1000, 1000]);
    } finally {
      store.close();
    }
  });

  it('is measured again where the facts kept beside a message are of the release before', async () => {
    const seen = placeItems();
    const autobiographical = () => ContextManager.open({ path: PATH, strategy: new AutobiographicalStrategy({ hierarchical: true, adaptiveResolution: true }) });
    let manager = await autobiographical();
    manager.addMessage('user', [{ type: 'tool_result', toolUseId: 't', content: [document({ tokenEstimate: 9000 })] } as ContentBlock]);
    for (let i = 0; i < 9; i++) manager.addMessage('user', [text(`line ${i}`)]);
    await manager.close();
    manager = await autobiographical();
    inner(manager).getAll();
    await manager.close();
    // What that release saved: version 8, with the document at the flat 1,000.
    assert.ok(seen.derived.size > 0, 'premise: facts were kept');
    for (const parts of seen.derived.values()) {
      parts.splice(0, parts.length, ...parts.map((part) => Buffer.from(part.toString().replace(/"version":\d+/, '"version":8').replaceAll('9000', '1000'))));
    }
    manager = await autobiographical();
    const first = inner(manager).getAll()[0]!;
    assert.ok(factsOf(first), 'premise: the message is light');
    assert.equal(inner(manager).estimateTokens(first), 9000);
    await manager.close();
  });
});
