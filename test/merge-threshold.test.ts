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
