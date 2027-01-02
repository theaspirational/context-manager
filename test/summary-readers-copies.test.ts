/** getSummary, searchSummaries and getSummariesInRange hand out copies: what a caller does to one
 *  reaches neither memory nor, by a later write of that summary, the store (#604). */

import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextManager, AutobiographicalStrategy, type SummaryEntry, type TimeRangeSummaryEntry } from '../src/index.js';

/** Opens a store and compresses into it until some summaries are merged. With `reasoning`, each summary keeps response blocks. */
async function fixture(t: TestContext, reasoning = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-reader-copies-'));
  const text = { type: 'text', text: 'A summary of what happened.' };
  const membrane = {
    complete: async () => ({
      content: reasoning ? [{ type: 'thinking', thinking: 'Considering it.', signature: 'signed' }, text] : [text],
      stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 },
    }),
  } as never;
  let manager: ContextManager | undefined;
  const open = async (): Promise<ContextManager> => {
    manager?.close();
    const strategy = new AutobiographicalStrategy({
      compressionModel: 'test-compression-model', hierarchical: true, mergeThreshold: 3, targetChunkTokens: 100,
      headWindowTokens: 0, recentWindowTokens: 0, l1HoldbackChunks: 0, minChunkCharsForLLM: 0, autoTickOnNewMessage: false,
    });
    return (manager = await ContextManager.open({ path: join(dir, 'store'), strategy, membrane }));
  };
  t.after(() => {
    manager?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const first = await open();
  for (let i = 0; i < 40; i++) {
    first.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `message ${i}: ` + 'a considered sentence about the work at hand. '.repeat(3) }]);
  }
  for (let i = 0; i < 300 && !first.isReady(); i++) await first.tick();
  assert.ok(first.isReady(), 'premise: the queue drained');
  // A merge no higher one holds, so that a compile renders it.
  const merged = first.getSummariesInRange({}).find((s) => s.level > 1 && !s.parentId);
  assert.ok(merged, 'premise: a merge landed');
  return { manager: first, open, id: merged.id };
}

const compiled = async (manager: ContextManager): Promise<string> =>
  JSON.stringify((await manager.compile({ maxTokens: 100_000, reserveForResponse: 0 })).messages);

const found = (manager: ContextManager, id: string): SummaryEntry =>
  manager.searchSummaries({ includeMerged: true, limit: 1000 }).find((result) => result.summary.id === id)!.summary;

const listed = (manager: ContextManager, id: string): TimeRangeSummaryEntry =>
  manager.getSummariesInRange({}).find((summary) => summary.id === id)!;

type Change<T> = [what: string, change: (summary: T) => void];

const ENTRY_CHANGES: Change<SummaryEntry>[] = [
  ['content', (summary) => { summary.content = 'changed by a caller'; }],
  ['sourceIds', (summary) => { summary.sourceIds.splice(0, summary.sourceIds.length, 'gone'); }],
  ['sourceRange', (summary) => { Object.assign(summary.sourceRange, { first: 'gone', last: 'gone' }); }],
  ['id', (summary) => { summary.id = 'renamed'; }],
];

const LISTED_CHANGES: Change<TimeRangeSummaryEntry>[] = [
  ['content', (summary) => { summary.content = 'changed by a caller'; }],
  ['sourceIds', (summary) => { summary.sourceIds.splice(0, summary.sourceIds.length, 'gone'); }],
  ['range', (summary) => { Object.assign(summary, { startMs: -1, endMs: -1, firstMessageId: 'gone', lastMessageId: 'gone' }); }],
];

/** Change what `read` returns, each way in turn; then no reader, compile or reopened store shows it. */
async function changesReachNothing<T>(
  t: TestContext, read: (manager: ContextManager, id: string) => T, changes: Change<T>[],
): Promise<void> {
  const { manager, open, id } = await fixture(t);
  const all = (from: ContextManager) => structuredClone([from.getSummary(id)!, found(from, id), listed(from, id)] as const);
  const before = all(manager);
  const context = await compiled(manager);

  for (const [what, change] of changes) {
    change(read(manager, id));
    assert.deepEqual(all(manager), before, `a change to ${what} stayed with the caller`);
  }
  assert.equal(await compiled(manager), context, 'the next compile is the same');

  // An edit writes memory's entry over the stored one, so a change that had reached memory would be saved with it.
  manager.editSummaryText(id, 'Edited by an operator.', { by: 'test' }, { apply: true });
  const reopened = (await open()).getSummary(id)!;
  assert.deepEqual(
    [reopened.content, reopened.sourceIds, reopened.sourceRange],
    ['Edited by an operator.', before[0].sourceIds, before[0].sourceRange],
  );
}

describe('the summary readers return copies', () => {
  it('getSummary', (t) => changesReachNothing(t, (manager, id) => manager.getSummary(id)!, ENTRY_CHANGES));

  it('searchSummaries', (t) => changesReachNothing(t, found, ENTRY_CHANGES));

  it('getSummariesInRange', (t) => changesReachNothing(t, listed, LISTED_CHANGES));

  it('the response blocks of a summary are copied too', async (t) => {
    const { manager, id } = await fixture(t, true);
    const blocks = structuredClone(manager.getSummary(id)!.responseContent!);
    assert.equal(blocks.length, 2, 'premise: the summary keeps its reasoning and its text');
    const context = await compiled(manager);

    for (const summary of [manager.getSummary(id)!, found(manager, id)]) {
      Object.assign(summary.responseContent![1]!, { text: 'changed by a caller' });
      summary.responseContent!.length = 0;
      assert.deepEqual(manager.getSummary(id)!.responseContent, blocks);
    }
    assert.equal(await compiled(manager), context);
  });
});
