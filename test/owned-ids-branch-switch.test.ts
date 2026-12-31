/**
 * The ids chunks own are cached under three counts: the chunks, the last
 * chunk's messages and the summaries (issue #405). Two branches chunked to
 * the same counts share that key, so a switch between them has to drop the
 * cache: the head window ends where the loaded branch's coverage begins, and
 * the other branch's ids say nothing about that.
 *
 * The first read after each switch comes with nothing added in between:
 * chunking new messages changes the counts, which refreshes the cache by
 * itself.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import type { StrategyContext } from '../src/types/strategy.js';

const HEAD = 8;
const FILLER = 24;

class Probe extends AutobiographicalStrategy {
  chunked(): string[] {
    return this.chunks.flatMap((chunk) => chunk.messages.map((m) => m.id));
  }
  counts(): string {
    return `${this.chunks.length}:${this.chunks.at(-1)?.messages.length ?? 0}:${this.summaries.length}`;
  }
  owned(): string[] {
    return [...(this as unknown as { ownedMessageIds(): Set<string> }).ownedMessageIds()];
  }
  headEnd(ctx: StrategyContext): number {
    return this.getHeadWindowEnd(ctx.messageStore);
  }
  /** The counts at each end of the head window worked out. */
  readonly keysRead = new Set<string>();
  protected override getHeadWindowEnd(...args: Parameters<AutobiographicalStrategy['getHeadWindowEnd']>): number {
    const end = super.getHeadWindowEnd(...args);
    this.keysRead.add(this.counts());
    return end;
  }
  setRecentWindow(tokens: number): void {
    this.config.recentWindowTokens = tokens;
  }
  setHeadWindow(tokens: number): void {
    this.config.headWindowTokens = tokens;
  }
}

const contextOf = (manager: ContextManager): StrategyContext =>
  (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();

const directories: string[] = [];
after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/** Branches `main` and `other`, each with its own messages, chunked to the same counts. `other` is loaded. */
async function twoBranches() {
  const directory = mkdtempSync(join(tmpdir(), 'owned-ids-branch-switch-'));
  directories.push(directory);
  const strategy = new Probe({
    targetChunkTokens: 80,
    headWindowTokens: 1e9, // nothing chunks until the head is measured
    recentWindowTokens: 0,
    autoTickOnNewMessage: false,
  });
  const manager = await ContextManager.open({ path: join(directory, 'store'), strategy });
  manager.getStore().createBranch('other');

  const fill = () => {
    const add = (i: number) =>
      manager.addMessage(i % 2 === 0 ? 'user' : 'agent', [{ type: 'text', text: `event ${i} ` + 'words about happenings '.repeat(8) }]);
    strategy.setHeadWindow(1e9);
    for (let i = 0; i < HEAD; i++) add(i);
    const { messageStore } = contextOf(manager);
    strategy.setHeadWindow(messageStore.getAll().reduce((sum, m) => sum + messageStore.estimateTokens(m), 0));
    for (let i = HEAD; i < HEAD + FILLER; i++) add(i);
    return { ids: strategy.chunked(), counts: strategy.counts() };
  };
  const main = fill();
  await manager.switchBranch('other');
  const other = fill();

  assert.ok(main.ids.length > 0, 'premise: main has chunks');
  assert.equal(other.counts, main.counts, 'premise: both branches chunked to the same counts');
  assert.ok(!other.ids.some((id) => main.ids.includes(id)), 'premise: the branches chunked different messages');
  assert.deepEqual(strategy.owned(), other.ids, 'premise: the cache holds the loaded branch\'s ids');
  return { manager, strategy, main, other };
}

describe('the ids chunks own, after a switch between branches chunked to the same counts', () => {
  it('are the loaded branch\'s, with nothing added after the switch', async () => {
    const { manager, strategy, main, other } = await twoBranches();
    try {
      await manager.switchBranch('main');
      assert.equal(strategy.counts(), main.counts, 'premise: the switch loaded main\'s chunks');
      assert.deepEqual(strategy.owned(), main.ids);
      await manager.switchBranch('other');
      assert.deepEqual(strategy.owned(), other.ids);
    } finally {
      await manager.close();
    }
  });

  it('keep the head window at the loaded branch\'s coverage when the multiplier rises, and its messages out of new chunks', async () => {
    const { manager, strategy, main } = await twoBranches();
    try {
      await manager.switchBranch('main');
      const ctx = contextOf(manager);
      const head = ctx.messageStore.getAll().slice(0, HEAD).map((m) => m.id);
      assert.equal(ctx.messageStore.getAll()[HEAD]!.id, main.ids[0], 'premise: coverage begins right after the head');
      ctx.messageStore.setTokenCalibration!(1.6);
      assert.equal(strategy.headEnd(ctx), HEAD);
      // The next message rebuilds the chunks. A message the head let go of
      // would get a chunk of its own there, for good (issue #122).
      manager.addMessage('user', [{ type: 'text', text: 'one more' }]);
      assert.deepEqual(strategy.chunked().filter((id) => head.includes(id)), []);
    } finally {
      await manager.close();
    }
  });

  it('are put back after a dry compile that cut chunks of its own', async () => {
    const { manager, strategy, main } = await twoBranches();
    const cache = () => (strategy as unknown as { _ownedIdsCache: { key: string } | null })._ownedIdsCache;
    try {
      await manager.switchBranch('main');
      // Messages the recent window holds until it closes: the dry compile chunks them, and records nothing.
      strategy.setRecentWindow(1e9);
      for (let i = 0; i < 8; i++) manager.addMessage('user', [{ type: 'text', text: `late ${i} ` + 'words about happenings '.repeat(8) }]);
      strategy.setRecentWindow(0);
      assert.deepEqual(strategy.owned(), main.ids);
      const before = cache();
      strategy.keysRead.clear();
      await manager.compile({ maxTokens: 100_000, reserveForResponse: 0 }, undefined, { dryRun: true });
      assert.ok([...strategy.keysRead].some((key) => key !== before!.key), 'premise: the dry compile read ids at other counts');
      assert.strictEqual(cache(), before);
      assert.deepEqual(strategy.owned(), main.ids);
    } finally {
      await manager.close();
    }
  });
});
