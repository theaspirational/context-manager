/**
 * A branch deleted and made again under its name directly in Chronicle is
 * another branch (#399): its id differs, though its name doesn't. What was
 * begun or loaded on the old one isn't the new one's, so a compression in
 * flight writes nothing there, the strategy's loaded state isn't used there
 * until the manager initializes it again, another strategy doesn't wait on
 * the old branch's call, and the windowed strategy reads the new branch's
 * anchor.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import type { Membrane } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager, WindowedPassthroughStrategy } from '../src/index.js';
import type { ContextStrategy } from '../src/index.js';
import { observeStoreBranch } from '../src/branch-generation.js';

const SUMMARIES = 'default/autobio:summaries';
const CHUNKS = 'default/autobio:chunks';

/** Compression calls that wait until the test answers them. */
function heldMembrane() {
  const calls: Array<() => void> = [];
  const membrane = {
    complete: () => new Promise((resolve) => {
      calls.push(() => resolve({ stopReason: 'end_turn', content: [{ type: 'text', text: 'A summary.' }] }));
    }),
  } as unknown as Membrane;
  return { calls, membrane };
}

const compressing = () => new AutobiographicalStrategy({
  compressionModel: 'test-compression-model',
  targetChunkTokens: 50,
  headWindowTokens: 0,
  recentWindowTokens: 0,
  autoTickOnNewMessage: false,
  minChunkCharsForLLM: 0,
  l1HoldbackChunks: 0,
});

function seed(manager: ContextManager) {
  for (let i = 0; i < 12; i++) {
    manager.addMessage(i % 2 === 0 ? 'User' : 'Claude', [{ type: 'text', text: `${i} ${'word '.repeat(30)}` }]);
  }
}

/** Switch away, delete `reused`, make it again and switch back, with nothing but Chronicle told. */
function recreate(store: JsStore) {
  const before = store.currentBranch();
  store.switchBranch('main');
  store.deleteBranch('reused');
  store.createBranch('reused');
  store.switchBranch('reused');
  const after = store.currentBranch();
  assert.equal(after.name, before.name);
  assert.notEqual(after.id, before.id, 'Chronicle made another branch');
}

const stored = (store: JsStore, id: string) => (store.getStateJson(id) as unknown[] | null) ?? [];

async function until(condition: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function fixture<S extends ContextStrategy>(
  strategy: S,
  run: (fx: { manager: ContextManager; store: JsStore; strategy: S } & ReturnType<typeof heldMembrane>) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), 'branch-recreated-fence-'));
  const store = JsStore.openOrCreate({ path: join(directory, 'store') });
  const held = heldMembrane();
  const manager = await ContextManager.open({ store, strategy, membrane: held.membrane });
  try {
    await run({ manager, store, strategy, ...held });
  } finally {
    manager.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('a branch deleted and made again under its name directly in Chronicle', () => {
  it('starts a new generation, once', async () => {
    await fixture(compressing(), async ({ manager, store }) => {
      await manager.fork('reused');
      const before = observeStoreBranch(store);
      assert.equal(observeStoreBranch(store), before);
      recreate(store);
      const after = observeStoreBranch(store);
      assert.equal(after.generation, before.generation + 1);
      assert.equal(observeStoreBranch(store), after);
    });
  });

  it('gets nothing of a compression begun on the old one', async () => {
    await fixture(compressing(), async ({ manager, store, calls }) => {
      await manager.fork('reused');
      seed(manager);
      const ticking = manager.tick();
      await until(() => calls.length === 1, 'the compression call');
      recreate(store);
      const sequence = store.currentSequence();
      calls[0]!();
      await ticking;
      assert.deepEqual(stored(store, SUMMARIES), [], 'no summary of messages this branch never had');
      assert.deepEqual(stored(store, CHUNKS), []);
      assert.equal(store.currentSequence(), sequence, 'nothing at all is written');
    });
  });

  it('control: on a branch left alone, the same compression writes its summary', async () => {
    await fixture(compressing(), async ({ manager, store, calls }) => {
      await manager.fork('reused');
      seed(manager);
      const ticking = manager.tick();
      await until(() => calls.length === 1, 'the compression call');
      calls[0]!();
      await ticking;
      assert.equal(stored(store, SUMMARIES).length, 1);
    });
  });

  it('isn\'t served from the state loaded on the old one, until the strategy is initialized again', async () => {
    await fixture(compressing(), async ({ manager, store, strategy }) => {
      await manager.fork('reused');
      seed(manager);
      await manager.compile();
      const [chunk] = stored(store, CHUNKS) as Array<{ id: string }>;
      const { item } = await manager.exportMemoryRequest({ chunkRecordId: chunk!.id });
      recreate(store);
      const sequence = store.currentSequence();
      const refused = /requires reinitialization for the current branch generation/;
      await assert.rejects(
        async () => manager.importExternalMemory(item, 'Written for the old branch.', { by: 'operator' }, { apply: true }),
        refused,
      );
      await assert.rejects(manager.compile(), refused);
      await assert.rejects(manager.tick(), refused);
      assert.throws(() => strategy.getStats(), refused);
      assert.equal(store.currentSequence(), sequence, 'nothing is written');
      await manager.setStrategy(strategy);
      await manager.compile();
      await manager.tick();
      strategy.getStats();
    });
  });

  it('has its own compression call, where the old one\'s of the same messages is still out', async () => {
    await fixture(compressing(), async ({ manager, store, calls, membrane }) => {
      seed(manager);
      await manager.fork('reused');
      const old = manager.tick();
      await until(() => calls.length === 1, 'the old branch\'s call');
      recreate(store);
      const second = await ContextManager.open({ store, strategy: compressing(), membrane });
      try {
        const own = second.tick();
        await until(() => calls.length === 2, 'the new branch\'s own call');
        calls[0]!();
        await old;
        assert.deepEqual(stored(store, SUMMARIES), [], 'the old call writes nothing');
        calls[1]!();
        await own;
        assert.equal(stored(store, SUMMARIES).length, 1, 'the new one writes its summary');
      } finally {
        second.close();
      }
    });
  });

  it('has its own anchor in the windowed strategy', async () => {
    await fixture(new WindowedPassthroughStrategy(), async ({ manager, store, strategy }) => {
      seed(manager);
      await manager.fork('reused');
      const anchor = manager.getAllMessages()[6]!.sequence;
      strategy.setAnchor(anchor);
      assert.equal(strategy.getAnchor(), anchor);
      recreate(store);
      assert.equal(strategy.getAnchor(), 0, 'the anchor was set on the old branch only');
    });
  });
});
