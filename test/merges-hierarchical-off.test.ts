/**
 * With `hierarchical: false` tick runs no merge, so a queued one doesn't count
 * as pending (#397): a host that ticks until `pendingMerges` is 0 would never
 * stop. The queue itself is kept, and runs once the setting is on.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';

const membrane = { complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: '[mock]' }] }) };
const BUDGET = { maxTokens: 100_000, reserveForResponse: 1_000 };

class Probe extends AutobiographicalStrategy {
  /** The merge queue as the store holds it. */
  get stored(): unknown[] { return (this.store?.getStateJson(this.mergeQueueStateId) ?? []) as unknown[]; }
}

describe('merges with hierarchical: false (#397)', () => {
  let path: string;
  beforeEach(() => { path = mkdtempSync(join(tmpdir(), 'merges-off-')); });
  afterEach(() => { rmSync(path, { recursive: true, force: true }); });

  const open = async (hierarchical: boolean, speculativeProduction: boolean) => {
    const strategy = new Probe({
      headWindowTokens: 0, recentWindowTokens: 5, targetChunkTokens: 20, l1HoldbackChunks: 0,
      autoTickOnNewMessage: false, compressionModel: 'mock', mergeThreshold: 6, hierarchical, speculativeProduction,
    });
    const manager = await ContextManager.open({ path: join(path, 'store'), strategy, membrane: membrane as never });
    /** What each report says is pending. */
    const pending = async () => {
      await manager.compile(BUDGET);
      return {
        stats: strategy.getStats().pendingMerges,
        snapshot: strategy.getProgressSnapshot().mergeQueueLength,
        render: manager.getRenderStats()?.pending.merges,
      };
    };
    return { strategy, manager, pending };
  };
  const fill = (manager: ContextManager) => {
    for (let i = 0; i < 40; i++) manager.addMessage('user', [{ type: 'text', text: `m-${i} hello world` }] as ContentBlock[]);
  };

  // Both merge checks: checkMergeThreshold, and the recursive one adaptive hosts run.
  for (const speculativeProduction of [false, true]) {
    it(`a host that ticks until no work is pending finishes, and the queued merge runs once the setting is on${speculativeProduction ? ', under speculativeProduction' : ''}`, async () => {
      const off = await open(false, speculativeProduction);
      fill(off.manager);
      const busy = () => !off.strategy.checkReadiness().ready || off.strategy.getStats().pendingMerges > 0;
      assert.ok(busy(), 'premise: there is work to tick through');
      let ticks = 0;
      for (; ticks < 60 && busy(); ticks++) await off.manager.tick();
      assert.ok(ticks < 60, 'the host stops ticking');
      assert.equal(off.strategy.stored.length, 1, 'premise: a merge is queued');
      assert.deepEqual(await off.pending(), { stats: 0, snapshot: 0, render: 0 });
      assert.equal(off.strategy.getStats().l2, 0);
      off.manager.close();

      const on = await open(true, speculativeProduction);
      assert.deepEqual(await on.pending(), { stats: 1, snapshot: 1, render: 1 }, 'a queued merge counts with the setting on');
      await on.manager.tick();
      assert.deepEqual(await on.pending(), { stats: 0, snapshot: 0, render: 0 });
      assert.equal(on.strategy.getStats().l2, 1, 'and its merge runs');
      on.manager.close();
    });
  }

  it('a queue saved with the setting on is kept, but not counted, with it off', async () => {
    const on = await open(true, false);
    fill(on.manager);
    for (let t = 0; t < 60 && on.strategy.stored.length === 0; t++) await on.manager.tick();
    const saved = on.strategy.stored;
    assert.equal(saved.length, 1, 'premise: a merge is queued');
    on.manager.close();

    const off = await open(false, false);
    assert.deepEqual(await off.pending(), { stats: 0, snapshot: 0, render: 0 });
    for (let t = 0; t < 3; t++) await off.manager.tick();
    assert.deepEqual(off.strategy.stored, saved);
    off.manager.close();
  });
});
