/**
 * A pin on part of a folded chunk, and its unpin, under the greedy solvers
 * (flat-profile, oldest-first), driven through the strategy. The pin saves its
 * messages' level as raw and leaves the others folded, so once it is gone the
 * memory is saved for part of the messages it holds. A compile sends each of
 * them once, raw or in the memory (#393).
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'greedy-partial-group-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('an unpin over part of a folded chunk, under the greedy solvers', () => {
  for (const foldingStrategy of ['flat-profile', 'oldest-first'] as const) {
    it(`${foldingStrategy}: a compile sends the chunk's messages or its memory, not both`, async () => {
      const strategy = new AutobiographicalStrategy({
        compressionModel: 'any', adaptiveResolution: true, foldingStrategy, headWindowTokens: 0,
        recentWindowTokens: 1_000, targetChunkTokens: 1_000, l1HoldbackChunks: 0,
      });
      const membrane = {
        complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'remember '.repeat(50) }] }),
      } as never;
      const manager = await ContextManager.open({ path: join(dir, foldingStrategy), strategy, membrane });
      try {
        // The first word of each message sent, without the question before a memory.
        const send = async (maxTokens: number) => {
          const { messages, renderStats } = await manager.compile({ maxTokens, reserveForResponse: 0 });
          const words = messages.flatMap((m) => m.content.map((b) => (b.type === 'text' ? b.text.split(' ')[0]! : '')));
          return { words: words.filter((w) => w === 'remember' || /^M\d$/.test(w)).join(' '), tokens: renderStats!.total.tokens };
        };
        const ids = [300, 300, 300, 300, 600, 600, 600].map((n, i) =>
          manager.addMessage(i % 2 === 0 ? 'User' : 'Claude', [{ type: 'text', text: `M${i} ${'abc '.repeat(n)}` }]));
        const raw = await send(9_000);
        assert.equal(raw.words, 'M0 M1 M2 M3 M4 M5 M6');
        for (let i = 0; i < 20; i++) await manager.tick(); // one memory over messages 0 to 3

        const folded = await send(3_200);
        assert.equal(folded.words, 'remember M4 M5 M6', 'premise: the memory is sent');
        const pin = manager.pinRange(ids[1]!, ids[2]!);
        assert.equal((await send(9_000)).words, 'remember M1 M2 M4 M5 M6', 'the pinned messages are sent beside the memory');

        manager.unpin(pin);
        assert.deepEqual(await send(9_000), raw, 'with room, all four are sent raw');
        assert.deepEqual(await send(9_000), raw, 'and stay so');
        assert.deepEqual(await send(3_200), folded, 'without, the memory stands for all four');
      } finally {
        await manager.close();
      }
    });
  }
});
