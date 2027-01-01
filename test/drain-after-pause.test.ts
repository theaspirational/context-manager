/**
 * The background drain (`autoTickOnNewMessage`) goes on by itself once the
 * compression lane's pause ends (#494): a host that never calls tick() would
 * otherwise keep the backlog until its next message. One tick is scheduled
 * for the pause's end, by a timer that doesn't keep the process alive and
 * does nothing once the strategy is let go of or the branch has changed.
 *
 * The timers and the clock are the test's, so each wait is exact.
 */

import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager, AutobiographicalStrategy } from '../src/index.js';

const held = () => Object.assign(new Error('zz held'), { type: 'rate_limit', retryable: true, providerAdmission: 'deferred' });

const rateLimited = (retryAfterMs?: number) =>
  Object.assign(new Error('zz rate limited'), { type: 'rate_limit', httpStatus: 429, retryable: true, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });

/** What the drain does once its promises have settled; setImmediate isn't mocked. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** A manager whose provider throws each of `failures` in turn (a promise, once it resolves; it answers for null), then answers. */
async function open(t: TestContext, failures: unknown[], options: { auto?: boolean; merges?: boolean } = {}) {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  t.mock.method(console, 'warn', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  const dir = mkdtempSync(join(tmpdir(), 'cm-drain-after-pause-'));
  const store = JsStore.openOrCreate({ path: join(dir, 'store') });
  const strategy = new AutobiographicalStrategy({
    compressionModel: 'test-compression-model',
    targetChunkTokens: 50,
    headWindowTokens: 0,
    recentWindowTokens: 0,
    minChunkCharsForLLM: 0,
    l1HoldbackChunks: 0,
    hierarchical: options.merges ?? false,
    mergeThreshold: 2,
    autoTickOnNewMessage: options.auto ?? true,
  });
  const left = [...failures];
  const calls: number[] = [];
  const membrane = {
    complete: async () => {
      calls.push(Date.now());
      const failure = await left.shift();
      if (failure) throw failure;
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'A summary of the chunk.' }] };
    },
  };
  const manager = await ContextManager.open({ store, strategy, membrane: membrane as never });
  t.after(() => {
    manager.close();
    if (!store.isClosed()) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let n = 0;
  const add = (count: number) => {
    for (let i = 0; i < count; i++, n++) {
      manager.addMessage(n % 2 === 0 ? 'User' : 'Claude', [{ type: 'text', text: `message ${n}: ${'word '.repeat(30)}` }]);
    }
  };
  /** Move the clock on, and let what came due run to its end. */
  const pass = async (ms: number) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 20; i++) {
      await settle();
      t.mock.timers.tick(0);
    }
  };
  const queued = () => (strategy as unknown as { compressionQueue: number[] }).compressionQueue.length;
  /** Whether the drain's timer for the pause's end is set. */
  const waiting = () => Boolean((strategy as unknown as { drainAfterPause?: unknown }).drainAfterPause);
  return { store, strategy, manager, calls, logged, add, pass, queued, waiting };
}

/** As `open`, with the drain's first call failed by `failure` and work left. */
async function pausedDrain(t: TestContext, failure: unknown, ...later: unknown[]) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const fx = await open(t, [failure, ...later]);
  fx.add(12);
  await fx.pass(0);
  assert.equal(fx.calls.length, 1, 'premise: the first call failed, and the drain stopped');
  assert.ok(fx.queued() > 1, 'premise: chunks still wait');
  return fx;
}

/** After `act`, the timer fires with no call and nothing logged, and isn't set again, whether the pause has ended or not. */
async function endsQuietly(t: TestContext, act: (fx: Awaited<ReturnType<typeof open>>) => unknown): Promise<void> {
  for (const stated of [60_000, Infinity]) {
    await t.test(`a stated wait of ${stated} ms`, async (t) => {
      const fx = await pausedDrain(t, rateLimited(stated));
      assert.ok(fx.waiting(), 'premise: the drain waits for the pause to end');
      await act(fx);
      fx.logged.length = 0;
      await fx.pass(2 ** 31 - 1);
      assert.equal(fx.calls.length, 1);
      assert.deepEqual(fx.logged, []);
      assert.equal(fx.waiting(), false, 'no timer holds the strategy and its store');
    });
  }
}

describe('the background drain after a pause of the lane', () => {
  it('goes on at the end of the provider\'s stated wait, with no new message', async (t) => {
    const fx = await pausedDrain(t, rateLimited(60_000));
    assert.equal(fx.strategy.compressionPausedUntil(), fx.calls[0]! + 60_000);
    await fx.pass(59_999);
    assert.equal(fx.calls.length, 1, 'no call inside the wait');
    await fx.pass(1);
    assert.equal(fx.queued(), 0, 'the backlog is drained');
    assert.equal(fx.calls[1], fx.calls[0]! + 60_000);
    assert.equal(fx.strategy.compressionPausedUntil(), null);
  });

  it('waits again after each failure, as long as the backoff says', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const fx = await open(t, [rateLimited(), rateLimited(), rateLimited()]);
    fx.add(12);
    await settle();
    await fx.pass(5_000);
    await fx.pass(10_000);
    await fx.pass(20_000);
    assert.deepEqual(fx.calls.slice(0, 4).map((at) => at - fx.calls[0]!), [0, 5_000, 15_000, 35_000]);
    assert.equal(fx.queued(), 0);
  });

  it('goes on after a pause another tick met, once a message finds it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const fx = await open(t, [rateLimited(60_000)], { auto: false });
    fx.add(12);
    await assert.rejects(fx.manager.tick(), /zz rate limited/);
    (fx.strategy as unknown as { config: { autoTickOnNewMessage: boolean } }).config.autoTickOnNewMessage = true;
    fx.add(1);
    await settle();
    assert.equal(fx.calls.length, 1, 'the message\'s tick makes no call inside the pause');
    await fx.pass(60_000);
    assert.equal(fx.queued(), 0);
  });

  it('keeps one timer however many messages come during the pause', async (t) => {
    const fx = await pausedDrain(t, rateLimited(60_000));
    let armed = 0;
    let cleared = 0;
    const set = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    t.mock.method(globalThis, 'setTimeout', ((...args: Parameters<typeof setTimeout>) => { armed++; return set(...args); }) as never);
    t.mock.method(globalThis, 'clearTimeout', ((timer: never) => { cleared++; clear(timer); }) as never);
    for (let i = 0; i < 3; i++) {
      fx.add(1);
      await fx.pass(0);
    }
    assert.ok(armed > 0, 'premise: a message\'s tick looks at the pause');
    assert.equal(armed, cleared, 'each timer takes the place of the one before');
    assert.equal(fx.calls.length, 1);
    await fx.pass(60_000);
    assert.equal(fx.queued(), 0);
  });

  it('goes on at the new end when the stated wait is released', async (t) => {
    for (const stated of [3_600_000, Infinity]) {
      await t.test(`a stated wait of ${stated} ms`, async (t) => {
        const fx = await pausedDrain(t, rateLimited(stated));
        await fx.pass(1_000);
        assert.equal(fx.strategy.releaseCompressionPause(), true);
        await fx.pass(3_999);
        assert.equal(fx.calls.length, 1, 'the lane\'s own backoff stands');
        await fx.pass(1);
        assert.equal(fx.queued(), 0);
      });
    }
    await t.test('after the backoff, at once', async (t) => {
      const fx = await pausedDrain(t, rateLimited(3_600_000));
      await fx.pass(10_000);
      assert.equal(fx.strategy.releaseCompressionPause(), true);
      await fx.pass(0);
      assert.equal(fx.queued(), 0);
    });
  });

  it('a hold with no end makes no call, and doesn\'t fire at once for being too long for a timer', async (t) => {
    const fx = await pausedDrain(t, rateLimited(Infinity));
    assert.equal(fx.strategy.compressionPausedUntil(), Infinity);
    let armed = 0;
    const set = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((...args: Parameters<typeof setTimeout>) => { armed++; return set(...args); }) as never);
    await fx.pass(60_000);
    assert.equal(armed, 0);
    await fx.pass(2 ** 31 - 1 - 60_000);
    assert.equal(armed, 1, 'it looks again when the longest timer ends');
    assert.equal(fx.calls.length, 1);
  });

  it('goes on after a host\'s own tick that was in flight at the pause\'s end, and failed', async (t) => {
    let fail!: (error: unknown) => void;
    const fx = await pausedDrain(t, rateLimited(60_000), new Promise((resolve) => { fail = resolve; }));
    t.mock.timers.setTime(fx.calls[0]! + 60_000);
    const own = assert.rejects(fx.manager.tick(), /zz rate limited/);
    await settle();
    await fx.pass(0);
    assert.equal(fx.calls.length, 2, 'premise: the host\'s call is out when the drain\'s timer fires');
    fail(rateLimited(60_000));
    await own;
    await fx.pass(59_999);
    assert.equal(fx.calls.length, 2, 'no call inside the new wait');
    await fx.pass(1);
    assert.equal(fx.queued(), 0);
  });

  it('makes no call after the host cancels one, however many messages came at once', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    let cancel!: (error: unknown) => void;
    const fx = await open(t, [new Promise((resolve) => { cancel = resolve; })]);
    fx.add(12);
    await fx.pass(0);
    assert.equal(fx.calls.length, 1, 'premise: the call is out');
    cancel(Object.assign(new Error('zz cancelled'), { name: 'AbortError' }));
    await fx.pass(0);
    await fx.pass(60_000);
    assert.equal(fx.calls.length, 1);
    assert.ok(fx.queued() > 1, 'premise: chunks still wait');
  });

  it('logs a provider admission\'s hold once, however often it asks again', async (t) => {
    const fx = await pausedDrain(t, held(), held(), held());
    await fx.pass(30_000);
    await fx.pass(30_000);
    assert.equal(fx.calls.length, 3, 'premise: it asked again twice');
    assert.equal(fx.logged.filter((line) => line.includes('zz held')).length, 1, fx.logged.join('\n'));
    await fx.pass(30_000);
    assert.equal(fx.queued(), 0);
  });

  it('logs the hold of a merge once too', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    // Two chunks are summarized, then their merge is held.
    const fx = await open(t, [null, null, held(), held(), held()], { merges: true });
    fx.add(8);
    await fx.pass(0);
    assert.deepEqual([fx.calls.length, fx.queued()], [3, 0], 'premise: both chunks are summarized, and the merge was tried');
    await fx.pass(30_000);
    await fx.pass(30_000);
    assert.equal(fx.calls.length, 5, 'premise: it asked again twice');
    assert.equal(fx.logged.filter((line) => line.includes('zz held')).length, 1, fx.logged.join('\n'));
    await fx.pass(30_000);
    assert.equal(fx.calls.length, 6, 'the merge goes on');
  });

  it('does nothing after the strategy is let go of', (t) => endsQuietly(t, (fx) => {
    fx.strategy.detach();
    assert.equal(fx.waiting(), false, 'its timer is cleared at once');
  }));

  it('does nothing on a store closed meanwhile', (t) => endsQuietly(t, (fx) => fx.store.close()));

  it('does nothing once the manager is on another branch', (t) => endsQuietly(t, async (fx) => {
    fx.store.createBranch('other');
    await fx.manager.switchBranch('other');
  }));

  it('does nothing once the store has moved to another branch under the manager', (t) => endsQuietly(t, (fx) => {
    fx.store.createBranch('other');
    fx.store.switchBranch('other');
  }));

  it('doesn\'t keep the process alive', async (t) => {
    const timers: NodeJS.Timeout[] = [];
    const set = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((...args: Parameters<typeof setTimeout>) => {
      const timer = set(...args);
      if (args[1]! > 1_000) timers.push(timer);
      return timer;
    }) as never);
    const fx = await open(t, [rateLimited(60_000)]);
    fx.add(12);
    await settle();
    assert.ok(timers.length > 0, 'premise: a timer for the pause\'s end is set');
    assert.ok(timers.every((timer) => !timer.hasRef()));
  });
});
