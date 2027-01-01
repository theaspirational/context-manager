/**
 * While kv-unified refuses the stored summaries, no merge is paid for (#96).
 *
 * A store can hold a summary the load-time audit accepts and the solver's
 * forest doesn't: one minted across a message no chunk owns, before merges
 * were kept apart at one. Every compile then throws CanonicalForestError,
 * yet each tick went on calling the model for merges no compile could use.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextManager } from '../src/index.js';
import { CanonicalForestError, OverBudgetError } from '../src/adaptive/index.js';
import { AutobiographicalStrategy } from '../src/strategies/autobiographical.js';
import type { SummaryEntry } from '../src/types/strategy.js';
import { FOLDING_MODES } from './_harness/folding-modes.js';
import { snapshotStrategy } from './_harness/strategy-runner.js';

const KV_UNIFIED = FOLDING_MODES.find(([name]) => name === 'kv-unified')![1].kvUnified as Record<string, unknown>;
const ROOMY = { maxTokens: 100_000, reserveForResponse: 0 };
const REFUSED = (error: unknown): boolean =>
  error instanceof CanonicalForestError && error.issues.some((issue) => issue.summaryIds.includes('L2-across'));

class Probe extends AutobiographicalStrategy {
  /** What the host's preflight hook answers the background drain. */
  preflight = true;
  protected override shouldCompressPreflight(): boolean { return this.preflight; }
  all(): SummaryEntry[] { return this.summaries; }
  merges(): number { return this.mergeQueue.length; }
  chunksQueued(): number { return this.compressionQueue.length; }
  inFlight(): 'merge' | 'chunk' { return this.pendingCompressionWork && 'sourceIds' in this.pendingCompressionWork ? 'merge' : 'chunk'; }
  save(summaries: SummaryEntry[]): void {
    this.store!.setStateJson(this.summariesStateId, summaries);
    this.store!.setStateJson(this.mergeQueueStateId, []);
  }
  /** A branch of the store as it stands now. */
  branch(name: string): void { this.store!.createBranch(name); }
  /** What an operator sets to compile with a summary that has a gap. */
  preserveGaps(on: boolean): void { this.config.kvUnified!.preserveGapBearingSummaries = on; }
}

/** Everything the strategy logs while `work` runs. */
async function logged(work: () => Promise<unknown>): Promise<string[]> {
  const { log, warn, error } = console;
  const lines: string[] = [];
  console.log = console.warn = console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { await work(); } finally { Object.assign(console, { log, warn, error }); }
  return lines;
}

const rejections = (lines: string[]): string[] => lines.filter((line) => line.includes('[kv-unified] a live compile refused'));

describe('merges while kv-unified refuses the stored summaries', () => {
  let root: string;
  before(() => { root = mkdtempSync(join(tmpdir(), 'forest-rejection-')); });
  after(() => rmSync(root, { recursive: true, force: true }));

  let calls: Array<'merge' | 'chunk'> = [];

  async function open(path: string, settings: Record<string, unknown>): Promise<{ manager: ContextManager; strategy: Probe }> {
    const strategy: Probe = new Probe({
      adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified: { ...KV_UNIFIED },
      targetChunkTokens: 200, headWindowTokens: 0, recentWindowTokens: 400, l1HoldbackChunks: 0,
      autoTickOnNewMessage: false, compressionModel: 'test-compression-model', ...settings,
    } as never);
    const membrane = {
      complete: async () => {
        calls.push(strategy.inFlight());
        // Long enough that a merge of three takes more off the floor than a
        // chunk does, so tick would take the merge before a queued chunk.
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'a summary of it '.repeat(25) }] };
      },
    };
    return { manager: await ContextManager.open({ path, strategy, membrane: membrane as never }), strategy };
  }

  const say = (manager: ContextManager, count: number): string[] => Array.from({ length: count }, (_, i) =>
    manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `message ${i} ${'word '.repeat(40)}` }]));
  const tick = async (manager: ContextManager, times = 1): Promise<void> => { for (let i = 0; i < times; i++) await manager.tick(); };
  const dry = (manager: ContextManager) => manager.compile(ROOMY, undefined, { dryRun: true });

  /** A store reopened with `L2-across` in it, over the L1s on both sides of a
   *  raw pin, and an ordinary merge queued over the L1s after them. */
  async function damaged(name: string, settings: Record<string, unknown> = {}): Promise<{ manager: ContextManager; strategy: Probe }> {
    const path = join(root, name);
    await logged(async () => {
      const { manager, strategy } = await open(path, { hierarchical: false });
      say(manager, 12);
      const pinned = manager.addMessage('User', [{ type: 'text', text: 'kept raw' }]);
      manager.pinRange(pinned, pinned);
      say(manager, 40);
      await manager.compile(ROOMY);
      await tick(manager, 40);
      assert.ok(strategy.all().every((s) => s.level === 1), 'nothing has merged yet');
      const at = new Map(manager.getAllMessages().map((m, i) => [m.id, i]));
      const l1s = [...strategy.all()].sort((a, b) => at.get(a.sourceRange.first)! - at.get(b.sourceRange.first)!);
      const next = l1s.findIndex((s) => at.get(s.sourceRange.first)! > at.get(pinned)!);
      assert.ok(next > 0 && l1s.length - next > 4, 'L1s stand on both sides of the pin');
      const pair = [l1s[next - 1]!, l1s[next]!];
      strategy.save([
        ...strategy.all().map((s) => pair.some((p) => p.id === s.id) ? { ...s, mergedInto: 'L2-across', parentId: 'L2-across' } : s),
        {
          id: 'L2-across', level: 2, content: 'both sides of the pin', tokens: 20, sourceLevel: 1, sourceIds: pair.map((s) => s.id),
          sourceRange: { first: pair[0]!.sourceRange.first, last: pair[1]!.sourceRange.last }, created: Date.now(),
        } as SummaryEntry,
      ]);
      manager.close();
    });
    calls = [];
    // topologyPolicy is the default, 'reject': the load audit takes the store.
    const opened = await open(path, { mergeThreshold: 3, ...settings });
    assert.deepEqual(opened.strategy.getTopologyViolations(), []);
    assert.ok(opened.strategy.merges() > 0, 'a merge is queued');
    return opened;
  }

  test('a live rejection holds the merges, not the chunks, and names the summary once', async () => {
    const { manager, strategy } = await damaged('held');
    const lines = await logged(async () => {
      await assert.rejects(manager.compile(ROOMY), REFUSED);
      say(manager, 12);
      assert.ok(strategy.chunksQueued() > 0, 'new chunks are queued beside the merge');
      for (let heartbeat = 0; heartbeat < 4; heartbeat++) {
        await tick(manager, 5);
        await assert.rejects(manager.compile(ROOMY), REFUSED);
      }
    });
    assert.ok(calls.length > 0 && calls.every((call) => call === 'chunk'), `only chunks were sent: ${calls}`);
    assert.equal(strategy.chunksQueued(), 0);
    assert.ok(strategy.merges() > 0, 'the merge still waits');
    assert.equal(snapshotStrategy(strategy).mergesHeld, true, 'the sweep sees the hold');
    assert.equal(manager.isReady(), true, 'a host that ticks until ready ends');
    assert.equal(rejections(lines).length, 1, lines.join('\n'));
    assert.match(rejections(lines)[0]!, /L2-across/);
    manager.close();
  });

  test('chunks past the speculative cap are still compressed: the merge that would relieve it is held', async () => {
    const { manager, strategy } = await damaged('cap', { maxSpeculativeL1s: 1 });
    await logged(async () => {
      await assert.rejects(manager.compile(ROOMY), REFUSED);
      say(manager, 12);
      await tick(manager, 20);
    });
    assert.ok(calls.length > 0 && calls.every((call) => call === 'chunk'), `only chunks were sent: ${calls}`);
    assert.equal(strategy.chunksQueued(), 0);
    manager.close();
  });

  test('a failed chunk does not give its turn to a held merge', async () => {
    const { manager, strategy } = await damaged('failed-chunk');
    await logged(async () => {
      await assert.rejects(manager.compile(ROOMY), REFUSED);
      say(manager, 12);
      const internals = strategy as unknown as {
        compressionFailureOrder: Map<string, number>; chunks: unknown[]; compressionQueue: number[]; chunkKey(chunk: unknown): string;
      };
      for (const index of internals.compressionQueue) internals.compressionFailureOrder.set(internals.chunkKey(internals.chunks[index]), 1);
      await tick(manager);
    });
    assert.deepEqual(calls, ['chunk']);
    manager.close();
  });

  test('a dry compile or a preview that is refused holds nothing', async () => {
    const { manager } = await damaged('dry');
    const lines = await logged(async () => {
      await assert.rejects(dry(manager), REFUSED);
      assert.throws(() => manager.previewContext(ROOMY), REFUSED);
      await tick(manager);
    });
    assert.deepEqual(calls, ['merge']);
    assert.deepEqual(rejections(lines), []);
    manager.close();
  });

  test('a live compile that succeeds releases the merges, a dry one does not, and a later rejection is logged again', async () => {
    const { manager, strategy } = await damaged('released');
    const lines = await logged(async () => {
      await assert.rejects(manager.compile(ROOMY), REFUSED);
      strategy.preserveGaps(true);
      await dry(manager);
      await tick(manager, 3);
      assert.deepEqual(calls, [], 'a preview releases nothing');
      await manager.compile(ROOMY);
      await tick(manager);
      assert.deepEqual(calls, ['merge']);
      strategy.preserveGaps(false);
      await assert.rejects(manager.compile(ROOMY), REFUSED);
    });
    assert.equal(rejections(lines).length, 2, lines.join('\n'));
    manager.close();
  });

  test('a compile over the budget, whose summaries the solver takes, releases the merges', async () => {
    const { manager, strategy } = await damaged('over-budget');
    await logged(async () => {
      await assert.rejects(manager.compile(ROOMY), REFUSED);
      strategy.preserveGaps(true);
      await assert.rejects(manager.compile({ maxTokens: 500, reserveForResponse: 0 }), OverBudgetError);
      assert.equal(snapshotStrategy(strategy).mergesHeld, false);
      await tick(manager);
    });
    assert.deepEqual(calls, ['merge']);
    manager.close();
  });

  test('merges still make room where the solver takes the summaries without the one across the head window', async () => {
    // L2-across reaches out of the head window, so a compile plans without it
    // first. The solver takes that, and only the budget refuses it; the plan
    // with every summary, tried next, is the one whose refusal is thrown.
    const { manager, strategy } = await damaged('window-edge', { headWindowTokens: 700 });
    const tight = { maxTokens: 2_300, reserveForResponse: 0 };
    await logged(async () => {
      await assert.rejects(manager.compile(tight), REFUSED);
      assert.equal(snapshotStrategy(strategy).mergesHeld, false);
      for (let i = 0; i < 20 && !manager.isReady(); i++) await manager.tick();
      assert.ok(calls.includes('merge'));
      await manager.compile(tight);
    });
    manager.close();
  });

  test('loading a branch releases the merges until a compile there is refused', async () => {
    const { manager, strategy } = await damaged('branch');
    await logged(async () => {
      await assert.rejects(manager.compile(ROOMY), REFUSED);
      await tick(manager);
      assert.deepEqual(calls, []);
      strategy.branch('other');
      await manager.switchBranch('other');
      assert.equal(snapshotStrategy(strategy).mergesHeld, false);
      await tick(manager);
      assert.deepEqual(calls, ['merge']);
      await assert.rejects(manager.compile(ROOMY), REFUSED);
      await tick(manager);
      assert.deepEqual(calls, ['merge']);
    });
    manager.close();
  });

  test('held merges do not take the background drain past a preflight that forbids chunks', async () => {
    const { manager, strategy } = await damaged('preflight', { autoTickOnNewMessage: true });
    await logged(async () => {
      await assert.rejects(manager.compile(ROOMY), REFUSED);
      strategy.preflight = false;
      say(manager, 12);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    assert.ok(strategy.chunksQueued() > 0);
    assert.deepEqual(calls, []);
    manager.close();
  });

  test('the background drain runs the chunks and stops at the held merges', async () => {
    const { manager, strategy } = await damaged('drain', { autoTickOnNewMessage: true });
    await logged(async () => {
      await assert.rejects(manager.compile(ROOMY), REFUSED);
      say(manager, 12);
      for (let i = 0; i < 200 && (strategy.chunksQueued() > 0 || i < 20); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    });
    assert.ok(calls.length > 0 && calls.every((call) => call === 'chunk'), `only chunks were sent: ${calls}`);
    assert.equal(strategy.chunksQueued(), 0);
    manager.close();
  });
});
