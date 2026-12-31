/**
 * A merge source whose own parent pointer was cleared, while a stored
 * summary one level up still lists it, has a parent (#591). A second merge
 * over it pointed it at the new parent, and the next open dropped the first,
 * a text a model was paid for.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { SummaryEntry } from '../src/types/strategy.js';

const SUMMARIES = 'default/autobio:summaries';

let dir: string;
let warn: typeof console.warn;
let warned: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cm-merge-listed-'));
  warned = [];
  warn = console.warn;
  console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
});
afterEach(() => {
  console.warn = warn;
  rmSync(dir, { recursive: true, force: true });
});

interface Lane {
  summaries: SummaryEntry[];
  mergeQueue: Array<{ level: number; sourceIds: string[] }>;
  chunks: Array<{ compressed: boolean; summaryId?: string }>;
  checkMergeThreshold(): void;
  writeStoredSummary(entry: SummaryEntry, operation: string, what: string): void;
}

async function open(store: JsStore, answer: (n: number) => void = () => {}) {
  let calls = 0;
  const strategy = new AutobiographicalStrategy({
    compressionModel: 'mock', targetChunkTokens: 50, headWindowTokens: 0, recentWindowTokens: 0, autoTickOnNewMessage: false,
    minChunkCharsForLLM: 0, l1HoldbackChunks: 0, mergeThreshold: 2, maxSpeculativeL1s: 1,
  });
  const manager = await ContextManager.open({
    store, strategy,
    membrane: { complete: async () => {
      calls++;
      answer(calls);
      return { stopReason: 'end_turn', content: [{ type: 'text', text: `paid text ${calls}` }] };
    } } as never,
  });
  return { manager, lane: strategy as unknown as Lane, calls: () => calls };
}

const stored = (store: JsStore) => store.getStateJson(SUMMARIES) as SummaryEntry[];
const l2s = (summaries: readonly SummaryEntry[]) => summaries.filter((s) => s.level === 2).map(({ id, content, sourceIds }) => ({ id, content, sourceIds }));

function say(manager: ContextManager, count: number): void {
  for (let i = 0; i < count; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `${i} ${'word '.repeat(30)}` }]);
}

describe('a merge source a stored parent still lists', () => {
  it('is not merged a second time where its pointer was cleared, and the parent outlives the next open', async () => {
    const store = JsStore.openOrCreate({ path: join(dir, 'store') });
    try {
      const run = await open(store);
      say(run.manager, 24);
      await run.manager.compile();
      // Two L1s, the L2 over them, and an L1 after them.
      for (let i = 0; i < 4; i++) await run.manager.tick();
      const paid = l2s(stored(store));
      assert.deepEqual(paid.map((s) => s.sourceIds), [['L1-0', 'L1-1']], 'premise: one merge');
      const next = run.lane.summaries.filter((s) => s.level === 1).at(-1)!;
      assert.deepEqual([run.lane.summaries.length, next.mergedInto], [4, undefined], 'premise: an unmerged L1 after it');

      // As a removal that landed on the child and not on its parent leaves them.
      const child = run.lane.summaries.find((s) => s.id === 'L1-1')!;
      delete child.mergedInto;
      run.lane.writeStoredSummary(child, 'test', 'cleared pointer');
      assert.equal(stored(store).find((s) => s.id === 'L1-1')!.mergedInto, undefined, 'premise: cleared in the store');
      run.lane.checkMergeThreshold();
      assert.deepEqual(run.lane.mergeQueue.map((m) => m.sourceIds), [['L1-1', next.id]], 'premise: the child is offered to a merge');

      const before = run.calls();
      await run.manager.tick();
      assert.ok(warned.some((line) => line.includes('already parented (L1-1)')), `the skip is said: ${JSON.stringify(warned)}`);
      assert.deepEqual(l2s(stored(store)), paid, 'no second parent is written');
      assert.equal(run.calls(), before, 'and no call is made for one');
      assert.equal(stored(store).find((s) => s.id === 'L1-1')!.mergedInto, paid[0]!.id, 'the child has its pointer back');
      // The store's queue, taken up with its summaries, still held the entry: it goes at its next merge turn.
      for (let i = 0; i < 2; i++) await run.manager.tick();
      assert.deepEqual(run.lane.mergeQueue.filter((m) => m.sourceIds.includes('L1-1')), [], 'and is not offered again');
      assert.deepEqual(l2s(stored(store)), paid);
      run.manager.close();

      const again = await open(store);
      assert.deepEqual(l2s(again.lane.summaries), paid, 'the next open keeps the paid text');
      again.manager.close();
    } finally { store.close(); }
  });

  it('is not merged where the parent that lists it landed while the call was out', async () => {
    const store = JsStore.openOrCreate({ path: join(dir, 'store') });
    try {
      const run = await open(store, (n) => {
        // The third call is the merge of the two L1s. A parent lands meanwhile, its sources not marked.
        if (n !== 3) return;
        const [first, second] = stored(store);
        store.appendToStateJson(SUMMARIES, {
          ...first!, id: 'L2-90', level: 2, sourceLevel: 1, content: 'their paid text', sourceIds: [first!.id, second!.id],
          sourceRange: { first: first!.sourceRange.first, last: second!.sourceRange.last },
        });
      });
      say(run.manager, 24);
      await run.manager.compile();
      for (let i = 0; i < 3; i++) await run.manager.tick();
      assert.equal(run.calls(), 3, 'premise: the merge call was made');
      const theirs = [{ id: 'L2-90', content: 'their paid text', sourceIds: ['L1-0', 'L1-1'] }];
      assert.deepEqual(l2s(stored(store)), theirs, 'the merge writes nothing beside it');
      run.manager.close();

      const again = await open(store);
      assert.deepEqual(l2s(again.lane.summaries), theirs, 'the next open keeps it');
      again.manager.close();
    } finally { store.close(); }
  });

  it('is dropped, not parented, where the store lost it and kept the parent: its chunk is compressed again', async () => {
    const store = JsStore.openOrCreate({ path: join(dir, 'store') });
    try {
      const run = await open(store);
      say(run.manager, 24);
      await run.manager.compile();
      for (let i = 0; i < 4; i++) await run.manager.tick();
      const child = run.lane.summaries.find((s) => s.id === 'L1-1')!;
      delete child.mergedInto;
      run.lane.checkMergeThreshold();
      assert.equal(run.lane.mergeQueue[0]?.sourceIds[0], 'L1-1', 'premise: the child is offered to a merge');
      assert.ok(run.lane.chunks.some((c) => c.summaryId === 'L1-1'), 'premise: its chunk is compressed');
      store.setStateJson(SUMMARIES, stored(store).filter((s) => s.id !== 'L1-1'));

      await run.manager.tick();
      assert.ok(warned.some((line) => line.includes('missing from the store') && line.includes('(L1-1)')), `the skip is said: ${JSON.stringify(warned)}`);
      assert.deepEqual(run.lane.chunks.filter((c) => c.summaryId === 'L1-1'), [], 'its chunk is no longer held as compressed');
      run.manager.close();
    } finally { store.close(); }
  });
});
