/**
 * A merge takes two summaries or more, so a `mergeThreshold` below 2, or one
 * that is no whole number, is refused when the strategy is made (#285).
 * Accepted, 0 and 1 queued a merge that was refused as crossed, and the store
 * then read critical.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutobiographicalStrategy, ContextManager, KnowledgeStrategy } from '../src/index.js';

class Probe extends AutobiographicalStrategy {
  get l1Ids(): string[] { return this.summaries.filter((s) => s.level === 1).map((s) => s.id); }
  storeRefusals(groups: string[][]): void {
    this.store!.setStateJson(this.mergeQuarantineStateId, groups.map((sourceIds) => ({
      key: sourceIds.join('+') || 'empty', level: 2, sourceIds, attempts: 0, quarantinedAt: 1,
      lastOutcome: 'topology_violation', lastErrorType: `${sourceIds.length} source(s); a merge needs at least two`,
    })));
  }
}

describe('mergeThreshold is a whole number of at least 2 (#285)', () => {
  for (const Strategy of [AutobiographicalStrategy, KnowledgeStrategy]) {
    it(`${Strategy.name} refuses anything else`, () => {
      for (const value of [0, 1, -6, 2.5, NaN, Infinity, '6', true]) {
        // Merges queue with hierarchical off too, and run once it is on.
        for (const hierarchical of [true, false]) {
          assert.throws(
            () => new Strategy({ mergeThreshold: value as number, hierarchical }),
            { name: 'TypeError', message: /^mergeThreshold must be a whole number of at least 2, got / },
            `${JSON.stringify(value) ?? String(value)}, hierarchical: ${hierarchical}`,
          );
        }
      }
    });

    it(`${Strategy.name} takes 2 or more, or none`, () => {
      for (const value of [2, 6, 999, undefined, null]) {
        for (const hierarchical of [true, false]) {
          new Strategy({ mergeThreshold: value as number | undefined, hierarchical });
        }
      }
    });
  }

  for (const ran of [0, 1]) {
    it(`a store an earlier release ran at ${ran} reads healthy when opened again`, async () => {
      const path = mkdtempSync(join(tmpdir(), 'merge-threshold-'));
      const membrane = { complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: '[mock]' }] }) };
      const open = async () => {
        const strategy = new Probe({
          headWindowTokens: 0, recentWindowTokens: 5, targetChunkTokens: 20, l1HoldbackChunks: 0,
          autoTickOnNewMessage: false, compressionModel: 'mock',
        });
        const manager = await ContextManager.open({ path: join(path, 'store'), strategy, membrane: membrane as never });
        return { strategy, manager };
      };
      try {
        const before = await open();
        for (let i = 0; i < 12; i++) before.manager.addMessage('user', [{ type: 'text', text: `m-${i} hello world` }]);
        for (let t = 0; t < 30; t++) await before.manager.tick();
        const ids = before.strategy.l1Ids;
        assert.ok(ids.length >= 2, 'premise: there are summaries to merge');
        // The records that release stored: one over no summary at 0, and one over each lone summary at 1.
        before.strategy.storeRefusals(ran === 0 ? [[]] : ids.map((id) => [id]));
        before.manager.close();

        const after = await open();
        const debt = after.strategy.getCompressionDebt();
        assert.deepEqual([debt.state, debt.topologyRefusals], ['healthy', 0]);
        assert.deepEqual(after.strategy.getMergeQuarantineStatus().records, []);
        after.manager.close();
      } finally {
        rmSync(path, { recursive: true, force: true });
      }
    });
  }

  it('previewContext refuses such an override, and previews one of 2 or more', async () => {
    const path = mkdtempSync(join(tmpdir(), 'merge-threshold-'));
    const strategy = new AutobiographicalStrategy({ adaptiveResolution: true, autoTickOnNewMessage: false, compressionModel: 'mock' });
    const manager = await ContextManager.open({ path: join(path, 'store'), strategy, membrane: {} as never });
    try {
      manager.addMessage('user', [{ type: 'text', text: 'hello' }]);
      const budget = { maxTokens: 100_000, reserveForResponse: 1_000 };
      for (const value of [0, 1, 2.5]) {
        assert.throws(() => manager.previewContext(budget, { mergeThreshold: value }), {
          name: 'TypeError', message: `mergeThreshold must be a whole number of at least 2, got ${value}`,
        });
      }
      // The refusals left no preview marked as running.
      assert.equal(manager.previewContext(budget, { mergeThreshold: 2 })?.fits, true);
    } finally {
      manager.close();
      rmSync(path, { recursive: true, force: true });
    }
  });
});
