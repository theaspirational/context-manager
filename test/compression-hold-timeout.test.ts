/**
 * Optional compression-hold timeouts. A hold with `timeoutMs` is released
 * automatically (through the releaseCompression path) once it expires;
 * expiry is checked lazily on tick(), compile() and hold queries. A hold
 * without a timeout is never released automatically.
 */
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import { rmSync, existsSync } from 'node:fs';
import { inspect } from 'node:util';
import { ContextManager, AutobiographicalStrategy, PassthroughStrategy } from '../src/index.js';
import type { ContextStrategy, StrategyContext } from '../src/types/index.js';

const PATH = './test-compression-hold-timeout';
const cleanup = () => { if (existsSync(PATH)) rmSync(PATH, { recursive: true, force: true }); };

async function open(clock: { t: number }, strategy?: ContextStrategy) {
  return ContextManager.open({ path: PATH, now: () => clock.t, ...(strategy ? { strategy } : {}) });
}

describe('compression hold timeouts', () => {
  beforeEach(() => cleanup());
  after(() => cleanup());

  it('a hold with timeoutMs expires lazily on hold queries', async () => {
    const clock = { t: 1_000 };
    const m = await open(clock);
    const id = m.addMessage('User', [{ type: 'text', text: 'x' }]);
    m.holdCompression([id], { timeoutMs: 500 });
    assert.deepStrictEqual(m.getCompressionHoldDetails().get(id), { heldAt: 1_000, expiresAt: 1_500 });
    clock.t = 1_499;
    assert.ok(m.getCompressionHolds().has(id));
    clock.t = 1_500;
    assert.strictEqual(m.getCompressionHolds().size, 0);
    m.close();
  });

  it('expiry is checked on tick() and compile(), notifies the strategy, and warns', async () => {
    const clock = { t: 0 };
    let notified = 0;
    const strategy = new (class extends PassthroughStrategy {
      onCompressionHoldsReleased(_ctx: StrategyContext): void { notified++; }
    })();
    const m = await open(clock, strategy);
    const a = m.addMessage('User', [{ type: 'text', text: 'a' }], undefined, undefined, { holdCompression: { timeoutMs: 100 } });
    const b = m.addMessage('User', [{ type: 'text', text: 'b' }], undefined, undefined, { holdCompression: { timeoutMs: 200 } });
    const warnings: string[] = [];
    const orig = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    try {
      clock.t = 150;
      await m.tick();
      assert.strictEqual(notified, 1);
      assert.ok(warnings.some((w) => w.includes(a) && w.includes('150ms')), warnings.join('\n'));
      // The manager's line names its namespace, the default one here (#239).
      assert.ok(warnings.some((w) => w.includes(a) && w.endsWith(' ns=default')), warnings.join('\n'));
      clock.t = 250;
      await m.compile();
      assert.strictEqual(notified, 2);
      assert.ok(warnings.some((w) => w.includes(b) && w.includes('250ms')), warnings.join('\n'));
    } finally {
      console.warn = orig;
    }
    m.close();
  });

  it('holds without a timeout are never released automatically', async () => {
    const clock = { t: 0 };
    const m = await open(clock);
    const id = m.addMessage('User', [{ type: 'text', text: 'x' }], undefined, undefined, { holdCompression: true });
    clock.t = 10 ** 12;
    await m.tick();
    await m.compile();
    assert.ok(m.getCompressionHolds().has(id));
    assert.deepStrictEqual(m.getCompressionHoldDetails().get(id), { heldAt: 0 });
    m.close();
  });

  it('re-holding replaces the timeout (refresh, extend, or make indefinite)', async () => {
    const clock = { t: 0 };
    const m = await open(clock);
    const id = m.addMessage('User', [{ type: 'text', text: 'x' }]);
    m.holdCompression([id], { timeoutMs: 100 });
    clock.t = 90;
    m.holdCompression([id], { timeoutMs: 100 }); // refresh → expires at 190
    clock.t = 150;
    assert.ok(m.getCompressionHolds().has(id));
    m.holdCompression([id]); // no timeout → indefinite
    clock.t = 10_000;
    assert.ok(m.getCompressionHolds().has(id));
    m.holdCompression([id], { timeoutMs: 1 }); // timed again
    clock.t = 10_001;
    assert.ok(!m.getCompressionHolds().has(id));
    m.close();
  });

  it('a timed hold on a sharded add expires all shards together', async () => {
    const clock = { t: 0 };
    const strategy = new AutobiographicalStrategy({
      compressionModel: 'm', targetChunkTokens: 50, adaptiveResolution: true, autoTickOnNewMessage: false,
    });
    const m = await open(clock, strategy);
    const before = m.getAllMessages().length;
    m.addMessage('Claude', [{ type: 'text', text: 'long sentence. '.repeat(200) }], undefined, undefined,
      { holdCompression: { timeoutMs: 10 } });
    const shards = m.getAllMessages().length - before;
    assert.ok(shards > 1);
    assert.strictEqual(m.getCompressionHolds().size, shards);
    clock.t = 10;
    assert.strictEqual(m.getCompressionHolds().size, 0);
    m.close();
  });

  it('timeoutMs must be a positive finite number', async () => {
    const m = await open({ t: 0 });
    const id = m.addMessage('User', [{ type: 'text', text: 'x' }]);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => m.holdCompression([id], { timeoutMs: bad }), /timeoutMs/);
    }
    m.close();
  });

  // ---- Greptile review on #141 ----

  async function shardedHeld(clock: { t: number; step?: number }, timeoutMs: number) {
    const strategy = new AutobiographicalStrategy({
      compressionModel: 'm', targetChunkTokens: 50, adaptiveResolution: true, autoTickOnNewMessage: false,
    });
    const m = await ContextManager.open({
      path: PATH, strategy, now: () => { const t = clock.t; clock.t += clock.step ?? 0; return t; },
    });
    const before = m.getAllMessages().length;
    m.addMessage('Claude', [{ type: 'text', text: 'long sentence. '.repeat(200) }], undefined, undefined,
      { holdCompression: { timeoutMs } });
    const shardIds = m.getAllMessages().slice(before).map((x) => x.id);
    assert.ok(shardIds.length > 2, 'setup: sharded');
    return { m, shardIds };
  }

  it('G1: every shard of one add shares a single deadline even if the clock advances mid-add', async () => {
    const clock = { t: 0, step: 1 };
    const { m, shardIds } = await shardedHeld(clock, 100);
    clock.step = 0;
    const details = m.getCompressionHoldDetails();
    const deadlines = new Set(shardIds.map((id) => details.get(id)?.expiresAt));
    assert.strictEqual(deadlines.size, 1, `deadlines: ${[...deadlines].join(',')}`);
    m.close();
  });

  it('G2: extending one shard keeps it held after the rest of its group expires', async () => {
    const clock = { t: 0 };
    const { m, shardIds } = await shardedHeld(clock, 100);
    clock.t = 50;
    m.holdCompression([shardIds[1]], { timeoutMs: 1_000 });
    clock.t = 100;
    const held = m.getCompressionHolds();
    assert.ok(held.has(shardIds[1]), 'extended shard still held');
    assert.ok(!held.has(shardIds[0]) && !held.has(shardIds[2]), 'unextended shards expired');
    m.close();
  });

  it('expiry is also checked on addMessage', async () => {
    const clock = { t: 0 };
    let notified = 0;
    const strategy = new (class extends PassthroughStrategy {
      onCompressionHoldsReleased(_ctx: StrategyContext): void { notified++; }
    })();
    const m = await open(clock, strategy);
    m.addMessage('User', [{ type: 'text', text: 'a' }], undefined, undefined, { holdCompression: { timeoutMs: 10 } });
    clock.t = 10;
    m.addMessage('User', [{ type: 'text', text: 'b' }]);
    assert.strictEqual(notified, 1);
    m.close();
  });

  for (const [kind, reject] of [
    ['promise', () => Promise.reject(new Error('hook failed'))],
    ['thenable', () => ({ then: (_resolve: unknown, fail: (error: unknown) => void) => fail(new Error('hook failed')) })],
  ] as const) {
    it(`an onCompressionHoldsReleased that returns a rejecting ${kind} is logged, not left unhandled`, async () => {
      let notified = 0;
      const strategy = new (class extends PassthroughStrategy {
        // `void` in the type, but TypeScript accepts an async method there.
        onCompressionHoldsReleased(_ctx: StrategyContext): unknown { notified++; return reject(); }
      })();
      const m = await ContextManager.open({ path: PATH, strategy, namespace: 'agents/zz-holds' });
      const unhandled: string[] = [];
      const onUnhandled = (err: unknown) => { unhandled.push(String(err)); };
      const errors: unknown[][] = [];
      const orig = console.error;
      process.on('unhandledRejection', onUnhandled);
      console.error = (...args: unknown[]) => { errors.push(args); };
      try {
        const id = m.addMessage('User', [{ type: 'text', text: 'a' }], undefined, undefined, { holdCompression: true });
        m.releaseCompression([id]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.strictEqual(notified, 1);
        assert.deepStrictEqual(unhandled, [], 'no unhandled rejection');
        assert.deepStrictEqual(
          // Only the hook's lines: CM_CACHE_DIAG=1 logs others to console.error.
          errors.map((args) => args.map(String)).filter(([line]) => line.startsWith('Strategy onCompressionHoldsReleased failed:')),
          [['Strategy onCompressionHoldsReleased failed: ns=agents/zz-holds', 'Error: hook failed']],
          "logged once, with the manager's namespace",
        );
      } finally {
        console.error = orig;
        process.off('unhandledRejection', onUnhandled);
        m.close();
      }
    });
  }

  for (const [kind, fail] of [
    ['throws', () => { throw new Error('hook failed'); }],
    ['rejects', () => Promise.reject(new Error('hook failed'))],
  ] as const) {
    it(`a log call that throws when onCompressionHoldsReleased ${kind} does not escape`, async () => {
      const strategy = new (class extends PassthroughStrategy {
        onCompressionHoldsReleased(_ctx: StrategyContext): unknown { return fail(); }
      })();
      const m = await ContextManager.open({ path: PATH, strategy });
      const unhandled: string[] = [];
      const onUnhandled = (err: unknown) => { unhandled.push(String(err)); };
      let attempts = 0;
      const orig = console.error;
      process.on('unhandledRejection', onUnhandled);
      console.error = (...args: unknown[]) => {
        if (!String(args[0]).startsWith('Strategy onCompressionHoldsReleased failed:')) return;
        attempts++;
        throw new Error('log failed');
      };
      try {
        const id = m.addMessage('User', [{ type: 'text', text: 'a' }], undefined, undefined, { holdCompression: true });
        assert.doesNotThrow(() => m.releaseCompression([id]));
        assert.strictEqual(m.getCompressionHolds().size, 0);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.strictEqual(attempts, 2, 'the value as it is, then its description');
        assert.deepStrictEqual(unhandled, [], 'no unhandled rejection');
      } finally {
        console.error = orig;
        process.off('unhandledRejection', onUnhandled);
        m.close();
      }
    });
  }

  for (const [kind, fail] of [
    ['throws', (value: unknown) => { throw value; }],
    ['rejects with', (value: unknown) => Promise.reject(value)],
  ] as const) {
    it(`an onCompressionHoldsReleased that ${kind} a value console cannot format is still logged`, async () => {
      const strategy = new (class extends PassthroughStrategy {
        onCompressionHoldsReleased(_ctx: StrategyContext): unknown {
          return fail({ [inspect.custom]() { throw new Error('custom inspect failed'); } });
        }
      })();
      const m = await ContextManager.open({ path: PATH, strategy, namespace: 'agents/zz-unprintable' });
      // The real console formats the value, so what it writes is captured.
      const written: string[] = [];
      const write = process.stderr.write;
      process.stderr.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
      try {
        const id = m.addMessage('User', [{ type: 'text', text: 'a' }], undefined, undefined, { holdCompression: true });
        m.releaseCompression([id]);
        await new Promise((resolve) => setTimeout(resolve, 20));
      } finally {
        process.stderr.write = write;
        m.close();
      }
      assert.deepStrictEqual(
        written.join('').split('\n').filter((line) => line.startsWith('Strategy onCompressionHoldsReleased failed:')),
        ['Strategy onCompressionHoldsReleased failed: [object Object] ns=agents/zz-unprintable'],
      );
    });
  }
});
