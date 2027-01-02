/**
 * A compression hold placed while an L1 call is out stops the chunk there
 * (#403): no further call is made, nothing is quarantined, and the chunk is
 * compressed after the release. The hold used to be checked only on a valid
 * summary, so after a refusal the next call carried the held message, and an
 * exhaustion quarantined the chunk.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, existsSync } from 'node:fs';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { SummaryEntry } from '../src/types/index.js';

const BASE = './test-hold-during-l1-ladder';
let storeSeq = 0;
const paths: string[] = [];
function freshPath(): string {
  const path = `${BASE}-${storeSeq++}`;
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  paths.push(path);
  return path;
}
after(() => { for (const p of paths) if (existsSync(p)) rmSync(p, { recursive: true, force: true }); });

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const REFUSAL = { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 } };
const EMPTY = { content: [text('')], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 1 } };
const OK = { content: [text('a memory')], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
type Answer = { content: ContentBlock[]; stopReason: string; usage: { inputTokens: number; outputTokens: number } };

class ProbeStrategy extends AutobiographicalStrategy {
  entries(): SummaryEntry[] { return [...this.summaries]; }
  splitSlots(): number { return (this as unknown as { splitCallTimes: number[] }).splitCallTimes.length; }
}

/**
 * Twelve messages in chunks of two or more, over a provider whose answers
 * `script` gives by call number, from 1. A hold on the first message is placed
 * inside call `holdOn`, before it answers or throws. Each chunk has the
 * source-only rung after its canonical one.
 */
async function build(script: (call: number, request: NormalizedRequest) => Answer, holdOn: number, options: Record<string, unknown> = {}) {
  const calls: NormalizedRequest[] = [];
  let ids: string[] = [];
  let manager!: ContextManager;
  const membrane = {
    complete: async (request: NormalizedRequest) => {
      calls.push(structuredClone(request));
      if (calls.length === holdOn) manager.holdCompression([ids[0]!]);
      return script(calls.length, request);
    },
  } as never;
  const strategy = new ProbeStrategy({
    compressionModel: 'own-model', targetChunkTokens: 50, headWindowTokens: 0, recentWindowTokens: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, l1HoldbackChunks: 0, mergeThreshold: 99,
    compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, quarantineAlarmIntervalMs: 0,
    ...options,
  } as never);
  manager = await ContextManager.open({ path: freshPath(), strategy, membrane });
  for (let i = 0; i < 12; i++) ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`m${i} ` + 'word '.repeat(30))]));
  await manager.compile();
  return { manager, strategy, calls, ids };
}
type Fixture = Awaited<ReturnType<typeof build>>;

/** The tick stopped at the hold: `made` calls, nothing written, nothing quarantined, and no call by a later tick. */
async function assertStopped(fx: Fixture, made: number): Promise<void> {
  assert.equal(fx.calls.length, made, 'no call after the one the hold was placed in');
  assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0, 'nothing quarantined');
  assert.deepEqual(fx.strategy.entries(), [], 'no summary written');
  const lane = fx.strategy as unknown as { compressionFailureRuns: Map<string, unknown>; compressionPause: unknown };
  assert.equal(lane.compressionFailureRuns.size, 0, 'no failure counted');
  assert.equal(lane.compressionPause, null, 'and no pause');
  await fx.manager.tick();
  assert.equal(fx.calls.length, made, 'nothing is sent while the hold stands');
}

/** After the release the held chunk is compressed, by calls that carry `held`, its first message's text. */
async function assertCompressedAfterRelease(fx: Fixture, held = 'm0 '): Promise<void> {
  const made = fx.calls.length;
  fx.manager.releaseCompression([fx.ids[0]!]);
  await fx.manager.tick();
  assert.ok(fx.calls.length > made, 'the chunk is asked for again');
  assert.ok(JSON.stringify(fx.calls[made]).includes(held), 'with the released message');
  assert.ok(fx.strategy.entries().some((s) => s.sourceIds.includes(fx.ids[0]!)), 'and compressed');
  assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0);
}

describe('a compression hold placed while an L1 call is out', () => {
  it('stops a refused chunk before its next rung', async () => {
    const fx = await build((n) => (n === 1 ? REFUSAL : OK), 1);
    await fx.manager.tick();
    await assertStopped(fx, 1);
    await assertCompressedAfterRelease(fx);
    await fx.manager.close();
  });

  it('quarantines nothing when it is placed in the last call, which is refused', async () => {
    const control = await build(() => REFUSAL, 0);
    await control.manager.tick();
    assert.equal(control.calls.length, 2, 'premise: canonical and source-only');
    assert.equal(control.strategy.getCompressionQuarantineStatus().count, 1, 'premise: without a hold the chunk is quarantined');
    await control.manager.close();

    const fx = await build((n) => (n <= 2 ? REFUSAL : OK), 2);
    await fx.manager.tick();
    await assertStopped(fx, 2);
    // The edit a hold is for: the released chunk is a new request.
    fx.manager.editMessage(fx.ids[0]!, [text('m0 edited ' + 'word '.repeat(30))]);
    await assertCompressedAfterRelease(fx, 'm0 edited');
    await fx.manager.close();
  });

  it('quarantines nothing when it is placed while the exhaustion waits for the ledger lock', async () => {
    const fx = await build(() => REFUSAL, 0);
    const self = fx.strategy as unknown as { spanLeftWindowMidRequest: (chunk: unknown) => boolean };
    const check = self.spanLeftWindowMidRequest;
    self.spanLeftWindowMidRequest = function (this: unknown, chunk: unknown) {
      queueMicrotask(() => fx.manager.holdCompression([fx.ids[0]!]));
      return check.call(this, chunk);
    };
    await fx.manager.tick();
    assert.equal(fx.manager.getCompressionHolds().size, 1, 'premise: the hold was placed');
    await assertStopped(fx, 2);
    await fx.manager.close();
  });

  for (const [when, holdOn] of [['before the plain-prose retry', 1], ['during the plain-prose retry', 2]] as const) {
    it(`stops a chunk whose answer is empty, placed ${when}`, async () => {
      const fx = await build((n) => (n <= 2 ? EMPTY : OK), holdOn);
      await fx.manager.tick();
      await assertStopped(fx, holdOn);
      await fx.manager.close();
    });
  }

  it('sends no carrier-stripped copy of a rejected request', async () => {
    const signed = { type: 'thinking', thinking: 'how it went', signature: 'sig' } as unknown as ContentBlock;
    const fx = await build((n) => {
      if (n === 2) throw Object.assign(new Error('thinking blocks rejected'), { type: 'invalid_request', httpStatus: 400 });
      return n === 1 ? { ...OK, content: [signed, text('a memory')] } : OK;
    }, 2);
    await fx.manager.tick(); // the first chunk's memory, with its carrier
    fx.manager.releaseCompression([fx.ids[0]!]);
    await fx.manager.tick(); // the second, whose recall pair carries it
    assert.ok(fx.calls[1]!.messages.some((m) => m.content.some((b) => b.type === 'thinking')), 'premise: the request carries reasoning');
    assert.equal(fx.calls.length, 2, 'no stripped copy follows');
    assert.equal(fx.strategy.entries().length, 1);
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0);
    await fx.manager.close();
  });

  it('sends the chunk to no fallback model after a policy block', async () => {
    const fx = await build(() => {
      throw Object.assign(new Error('blocked'), { type: 'invalid_request', providerErrorCode: 'cyber_policy', httpStatus: 400 });
    }, 1, { compressionFallbackModel: 'other-model' });
    await fx.manager.tick();
    await assertStopped(fx, 1);
    await fx.manager.close();
  });

  it('sends no further split piece, and gives its window slot back', async () => {
    // Canonical and source-only are refused; the hold lands in the first piece's call.
    const fx = await build((n) => (n <= 2 ? REFUSAL : OK), 3, { compressionSplitFallback: true });
    await fx.manager.tick();
    assert.equal(fx.strategy.splitSlots(), 1, 'only the piece that was sent takes a slot');
    await assertStopped(fx, 3);
    await assertCompressedAfterRelease(fx);
    await fx.manager.close();
  });

  it('still exports a held chunk\'s request, which sends nothing', async () => {
    const fx = await build(() => OK, 0);
    fx.manager.holdCompression([fx.ids[0]!]);
    const chunk = (fx.strategy as unknown as { chunkRecords: Array<{ id: string }> }).chunkRecords[0]!;
    const context = (fx.manager as unknown as { createStrategyContext(): never }).createStrategyContext();
    const { request } = await fx.strategy.exportMemoryRequest({ chunkRecordId: chunk.id }, context);
    assert.ok(request.messages.length > 0);
    assert.equal(fx.calls.length, 0);
    await fx.manager.close();
  });
});
