/**
 * A merge request gives the history before its range as one sequence by place in the store, as a compression
 * request does: a raw message no summary covers never follows a memory of something later (#320).
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { rmSync } from 'node:fs';
import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import type { SummaryEntry } from '../src/types/index.js';
import type { StrategyContext } from '../src/types/strategy.js';
import type { ContentBlock } from '@animalabs/membrane';

const paths: string[] = [];

class ProbeStrategy extends AutobiographicalStrategy {
  seed(entry: SummaryEntry): void {
    this.pushSummary(entry);
  }
  runMerge(targetLevel: number, sourceIds: string[], ctx: StrategyContext): Promise<boolean> {
    return this.executeMerge(targetLevel, sourceIds, ctx);
  }
  /** The merge as the queue sends it again after a refusal. */
  runRefusedMerge(sourceIds: string[], ctx: StrategyContext): Promise<boolean> {
    this.enqueueMerge({ level: 2, sourceIds });
    Object.assign(this.mergeQueue[0]!, { attempts: 1, hadRefusal: true });
    return this.executeMerge(2, this.mergeQueue[0]!.sourceIds, ctx);
  }
  headOfMessages(ctx: StrategyContext, count: number): void {
    const messages = ctx.messageStore.getAll();
    const sizes = messages.slice(0, count + 1).map((m) => ctx.messageStore.estimateTokens(m));
    this.config.headWindowTokens = sizes.slice(0, count).reduce((a, b) => a + b, 0) + Math.floor(sizes[count]! / 2);
  }
}

type Sent = Array<{ participant: string; content: ContentBlock[] }>;

const body = (i: number): string => `M${i} ${'word '.repeat(18)}`.slice(0, 110);

/**
 * Ten messages M0 to M9, the first three the head window. `blocks` replaces the content of some. The even ones are the
 * user's and the odd ones the assistant's, but a tool call is always the assistant's.
 */
async function build(blocks: Record<number, ContentBlock[]> = {}) {
  const sent: Sent[] = [];
  const membrane = {
    complete: async (req: { messages: Sent }) => {
      sent.push(structuredClone(req.messages));
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'a summary' }] };
    },
  };
  const strategy = new ProbeStrategy({
    compressionModel: 'test-compression-model', headWindowTokens: 1, recentWindowTokens: 0,
    targetChunkTokens: 1_000_000, autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
  });
  const path = `./test-merge-request-order-${process.pid}-${paths.length}`;
  paths.push(path);
  const manager = await ContextManager.open({ path, strategy, membrane: membrane as never });
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) {
    const calls = blocks[i]?.some((block) => block.type === 'tool_use');
    ids.push(manager.addMessage(i % 2 || calls ? 'assistant' : 'user', blocks[i] ?? [{ type: 'text', text: body(i) }]));
  }
  const ctx = (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();
  strategy.headOfMessages(ctx, 3);
  const l1 = (id: string, ...at: number[]): SummaryEntry => ({
    id, level: 1, content: `authored ${id}.`, tokens: 20, sourceLevel: 0, sourceIds: at.map((i) => ids[i]!),
    sourceRange: { first: ids[at[0]!]!, last: ids[at.at(-1)!]! }, created: at[0]!,
  });
  return { manager, strategy, ctx, sent, l1 };
}

/** What a request carries before its instruction, in order: M<i> for a raw message, the id for a recalled summary. */
function order(messages: Sent): string[] {
  return messages.slice(0, -1).flatMap((m) => m.content.flatMap((block) => {
    if (block.type === 'tool_use') return [`call ${block.id}`];
    if (block.type === 'tool_result') return [`result ${block.toolUseId}`];
    return block.type === 'text' ? [...block.text.matchAll(/\bM\d+\b|(?<=authored )L\d-\d+/g)].map((match) => match[0]) : [];
  }));
}

describe('the order of a merge request (#320)', () => {
  after(() => {
    for (const path of paths) rmSync(path, { recursive: true, force: true });
  });

  it('a raw message no summary covers comes between the memories of what was before and after it', async () => {
    const { manager, strategy, ctx, sent, l1 } = await build();
    for (const s of [l1('L1-1', 3), l1('L1-2', 5), l1('L1-3', 6, 7), l1('L1-4', 8, 9)]) strategy.seed(s);
    assert.equal(await strategy.runMerge(2, ['L1-3', 'L1-4'], ctx), true);
    assert.deepEqual(order(sent[0]!), ['M0', 'M1', 'M2', 'L1-1', 'M4', 'L1-2', 'M6', 'M7', 'M8', 'M9']);
    await manager.close();
  });

  it('a memory of a message between raw tool calls and their results comes after the last result', async () => {
    const { manager, strategy, ctx, sent, l1 } = await build({
      3: ['c1', 'c2'].map((id) => ({ type: 'tool_use', id, name: 'read', input: {} })),
      5: [{ type: 'tool_result', toolUseId: 'c1', content: 'found' }],
      7: [{ type: 'tool_result', toolUseId: 'c2', content: 'found' }],
    });
    for (const s of [l1('L1-1', 4), l1('L1-2', 6), l1('L1-3', 8), l1('L1-4', 9)]) strategy.seed(s);
    assert.equal(await strategy.runMerge(2, ['L1-3', 'L1-4'], ctx), true);
    assert.deepEqual(order(sent[0]!), ['M0', 'M1', 'M2', 'call c1', 'call c2', 'result c1', 'result c2', 'L1-1', 'L1-2', 'M8', 'M9']);
    const call = sent[0]!.findIndex((m) => m.content.some((b) => b.type === 'tool_use'));
    assert.ok(sent[0]![call + 1]!.content.some((b) => b.type === 'tool_result'), 'the result is in the message right after the call');
    await manager.close();
  });

  it('a memory of a message between a raw tool call and its result in the merged history comes before the call', async () => {
    const { manager, strategy, ctx, sent, l1 } = await build({
      5: [{ type: 'tool_use', id: 'c1', name: 'read', input: {} }],
      7: [{ type: 'tool_result', toolUseId: 'c1', content: 'found' }],
    });
    for (const s of [l1('L1-1', 3), l1('L1-2', 6), l1('L1-3', 7), l1('L1-4', 8, 9)]) strategy.seed(s);
    assert.equal(await strategy.runMerge(2, ['L1-3', 'L1-4'], ctx), true);
    assert.deepEqual(order(sent[0]!), ['M0', 'M1', 'M2', 'L1-1', 'M4', 'L1-2', 'call c1', 'result c1', 'M8', 'M9']);
    await manager.close();
  });

  it('a memory stays out of a call and its result where only the rest of the call\'s turn or an emptied message is between them', async () => {
    const call: ContentBlock[] = [{ type: 'tool_use', id: 'c1', name: 'read', input: {} }];
    const result: ContentBlock[] = [{ type: 'tool_result', toolUseId: 'c1', content: 'found' }];
    const thinking = [{ type: 'thinking', thinking: 'hm', signature: 's' }] as ContentBlock[];
    const sends = async (blocks: Record<number, ContentBlock[]>, covered: number[]): Promise<string[]> => {
      const { manager, strategy, ctx, sent, l1 } = await build(blocks);
      for (const at of covered) strategy.seed(l1(`L1-${at}`, at));
      for (const s of [l1('L1-8', 8), l1('L1-9', 9)]) strategy.seed(s);
      assert.equal(await strategy.runMerge(2, ['L1-8', 'L1-9'], ctx), true);
      await manager.close();
      return order(sent[0]!).slice(3); // after the head window
    };
    // Text of the call's turn, with the memory after it and before it.
    assert.deepEqual(await sends({ 3: call, 7: result }, [4, 6]), ['call c1', 'M5', 'result c1', 'L1-4', 'L1-6', 'M8', 'M9']);
    // The same, with the result in the merged history.
    assert.deepEqual(await sends({ 4: call, 8: result }, [3, 6, 7]), ['L1-3', 'L1-6', 'L1-7', 'call c1', 'M5', 'result c1', 'M9']);
    // Messages the request drops: thinking alone, and blank text of the other participant.
    for (const emptied of [thinking, [{ type: 'text', text: ' ' }] as ContentBlock[]]) {
      assert.deepEqual(await sends({ 3: call, 4: emptied, 6: result }, [5, 7]), ['call c1', 'result c1', 'L1-5', 'L1-7', 'M8', 'M9']);
    }
  });

  it('a retry that shows the merged summaries themselves has no result to keep with the call, so the memory stays in its place', async () => {
    const { manager, strategy, ctx, sent, l1 } = await build({
      5: [{ type: 'text', text: body(5) }, { type: 'tool_use', id: 'c1', name: 'read', input: {} }],
      7: [{ type: 'tool_result', toolUseId: 'c1', content: 'found' }],
    });
    for (const s of [l1('L1-1', 3), l1('L1-2', 6), l1('L1-3', 7), l1('L1-4', 8, 9)]) strategy.seed(s);
    assert.equal(await strategy.runRefusedMerge(['L1-3', 'L1-4'], ctx), true);
    assert.deepEqual(order(sent[0]!), ['M0', 'M1', 'M2', 'L1-1', 'M4', 'M5', 'L1-2', 'L1-3', 'L1-4']);
    await manager.close();
  });

  it('where raw messages already stand between a call and its result, every memory stays in its place', async () => {
    const call: ContentBlock[] = [{ type: 'tool_use', id: 'c1', name: 'read', input: {} }];
    const result: ContentBlock[] = [{ type: 'tool_result', toolUseId: 'c1', content: 'found' }];
    // The call in the head window, then in the raw middle; the result in the merged history both times.
    for (const [at, before] of [[1, ['M0', 'call c1', 'M2', 'L1-1', 'M4']], [4, ['M0', 'M1', 'M2', 'L1-1', 'call c1']]] as const) {
      const { manager, strategy, ctx, sent, l1 } = await build({ [at]: call, 8: result });
      for (const s of [l1('L1-1', 3), l1('L1-2', 5), l1('L1-3', 7), l1('L1-4', 8), l1('L1-5', 9)]) strategy.seed(s);
      assert.equal(await strategy.runMerge(2, ['L1-4', 'L1-5'], ctx), true);
      assert.deepEqual(order(sent[0]!), [...before, 'L1-2', 'M6', 'L1-3', 'result c1', 'M9']);
      await manager.close();
    }
  });

  it('the memories under a merged summary come in store order, though it lists them in another', async () => {
    const { manager, strategy, ctx, sent, l1 } = await build();
    const l2 = (id: string, listed: SummaryEntry[], first: SummaryEntry, last: SummaryEntry): SummaryEntry => ({
      id, level: 2, content: `authored ${id}.`, tokens: 20, sourceLevel: 1, sourceIds: listed.map((s) => s.id),
      sourceRange: { first: first.sourceRange.first, last: last.sourceRange.last }, created: 20,
    });
    const [a, b, c, d] = [l1('L1-1', 3), l1('L1-2', 4, 5), l1('L1-3', 6, 7), l1('L1-4', 8, 9)];
    for (const s of [a, b]) strategy.seed({ ...s, mergedInto: 'L2-5' });
    for (const s of [c, d]) strategy.seed({ ...s, mergedInto: 'L2-6' });
    strategy.seed(l2('L2-5', [b, a], a, b));
    strategy.seed(l2('L2-6', [c, d], c, d));
    assert.equal(await strategy.runMerge(3, ['L2-5', 'L2-6'], ctx), true);
    assert.deepEqual(order(sent[0]!), ['M0', 'M1', 'M2', 'L1-1', 'L1-2', 'L1-3', 'L1-4']);
    await manager.close();
  });
});
