/**
 * A pin on part of a folded chunk, and its unpin, under the greedy solvers
 * (flat-profile, oldest-first), driven through the strategy. The pin saves its
 * messages' level as raw and leaves the others folded, so once it is gone the
 * memory is saved for part of the messages it holds. With room for all of them
 * raw, a compile sends each once (#393). Without, or where that would cost
 * tool blocks or thinking, it sends the plan the saved levels give. What it
 * saves is that plan's levels either way, so that a compile with room changes
 * nothing for the ones after it, a restart between them or not.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { SelectOptions } from '../src/types/strategy.js';

const dir = mkdtempSync(join(tmpdir(), 'greedy-partial-group-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const text = (i: number, tokens: number): ContentBlock[] => [{ type: 'text', text: `M${i} ${'abc '.repeat(tokens)}` }];
const call = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'look', input: {} });
const result = (toolUseId: string, tokens: number): ContentBlock => ({ type: 'tool_result', toolUseId, content: 'abc '.repeat(tokens) });

describe('an unpin over part of a folded chunk, under the greedy solvers', () => {
  for (const foldingStrategy of ['flat-profile', 'oldest-first'] as const) {
    type Store = {
      manager: ContextManager; strategy: AutobiographicalStrategy; ids: string[];
      send: (maxTokens: number, opts?: SelectOptions) => Promise<{ sent: string; tokens: number }>;
      /** Closes the store and opens it again, as a restart does. */
      restart: () => Promise<ContextManager>;
      /** The saved level of each message. */
      saved: () => string;
    };
    /** Runs `use` on a store of these messages with its memories made. */
    const withStore = async (
      name: string, contents: ContentBlock[][], recentWindowTokens: number,
      use: (store: Store) => Promise<void>,
      headWindowTokens = 0,
    ) => {
      const membrane = {
        complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'remember '.repeat(50) }] }),
      } as never;
      const open = async () => {
        const strategy = new AutobiographicalStrategy({
          compressionModel: 'any', adaptiveResolution: true, foldingStrategy, headWindowTokens,
          recentWindowTokens, targetChunkTokens: 1_000, l1HoldbackChunks: 0,
        });
        const manager = await ContextManager.open({ path: join(dir, `${foldingStrategy}-${name}`), strategy, membrane });
        manager.setToolDefinitions([{ name: 'look', description: 'look', inputSchema: { type: 'object', properties: {} } }]);
        return { strategy, manager };
      };
      let { strategy, manager } = await open();
      try {
        const ids = contents.map((content, i) =>
          manager.addMessage(i % 2 === 0 || content[0]!.type === 'tool_result' ? 'User' : 'Claude', content));
        for (let i = 0; i < 20; i++) await manager.tick();
        // The first word of each block sent, without the question before a memory.
        const send = async (maxTokens: number, opts?: SelectOptions) => {
          const { messages, renderStats } = await manager.compile({ maxTokens, reserveForResponse: 0 }, undefined, opts);
          const words = messages.flatMap((m) => m.content.map((b) =>
            b.type === 'text' ? b.text.split(' ')[0]! : b.type === 'tool_result' ? `result:${String(b.content).slice(0, 3)}` : b.type));
          return { sent: words.filter((w) => w !== 'What').join(' '), tokens: renderStats!.total.tokens };
        };
        const restart = async () => {
          await manager.close();
          ({ strategy, manager } = await open());
          return manager;
        };
        const saved = () => {
          const { resolutions } = strategy as unknown as { resolutions: Map<string, number> };
          return manager.getAllMessages().map((m) => resolutions.get(m.id) ?? 0).join('');
        };
        await use({ manager, strategy, ids, send, restart, saved });
      } finally {
        await manager.close();
      }
    };
    const plain = [300, 300, 300, 300, 600, 600, 600].map((n, i) => text(i, n)); // one memory over messages 0 to 3

    it(`${foldingStrategy}: with room, a compile sends the chunk's messages and not its memory`, () =>
      withStore('room', plain, 1_000, async ({ manager, ids, send, restart, saved }) => {
        const raw = await send(9_000);
        assert.equal(raw.sent, 'M0 M1 M2 M3 M4 M5 M6');
        const folded = await send(3_200);
        assert.equal(folded.sent, 'remember M4 M5 M6', 'premise: the memory is sent');
        const pin = manager.pinRange(ids[1]!, ids[2]!);
        assert.equal((await send(9_000)).sent, 'remember M1 M2 M4 M5 M6', 'the pinned messages are sent beside the memory');

        manager.unpin(pin);
        assert.deepEqual(await send(9_000), raw, 'with room, all four are sent raw');
        assert.equal(saved(), '1001000', 'which is not saved');
        assert.equal(manager.getRenderStats()?.planVsActual?.moves, 0);
        await restart();
        assert.deepEqual(await send(9_000), raw, 'and stay so');
        assert.deepEqual(await send(3_200), folded, 'without, the memory stands for all four');
        assert.equal(saved(), '1111000');
      }));

    it(`${foldingStrategy}: a compile that begins or stops sending the chunk raw says why its layout changed`, () =>
      withStore('cause', plain, 1_000, async ({ manager, ids }) => {
        const cause = async (maxTokens: number, dryRun = false) => {
          const { provenance } = await manager.compile({ maxTokens, reserveForResponse: 0 }, undefined, { dryRun });
          return provenance!.layout!.cause;
        };
        await cause(3_200);
        const pin = manager.pinRange(ids[1]!, ids[2]!);
        await cause(9_000);
        manager.unpin(pin);
        assert.deepEqual([await cause(9_000, true), await cause(9_000), await cause(9_000)], [undefined, 'budget-fit', undefined]);
        // 3,401 tokens with the memory beside M1 and M2, 4,147 without it.
        assert.deepEqual([await cause(4_200), await cause(4_200)], ['budget-fit', undefined]);
      }));

    it(`${foldingStrategy}: a compile with no earlier one on its branch to compare with names no cause`, () =>
      withStore('cause-reset', plain, 1_000, async ({ manager, strategy, ids, saved }) => {
        const cause = async (maxTokens: number) =>
          (await manager.compile({ maxTokens, reserveForResponse: 0 })).provenance!.layout!.cause;
        const home = manager.currentBranch().name;
        await manager.fork('unfolded');
        await manager.switchBranch(home);
        await cause(3_200);
        const pin = manager.pinRange(ids[1]!, ids[2]!);
        await cause(9_000);
        manager.unpin(pin);
        assert.equal(await cause(9_000), 'budget-fit', 'premise: the chunk is sent raw');
        await manager.switchBranch('unfolded');
        assert.equal(saved(), '0000000', 'premise: nothing is folded here');
        assert.equal(await cause(9_000), undefined, 'on a branch with nothing to lower');
        await manager.switchBranch(home);
        assert.equal(saved(), '1001000');
        assert.equal(await cause(9_000), undefined, 'back where the chunk was already sent raw');
        strategy.discardRenderingFrontier();
        assert.equal(await cause(9_000), undefined, 'after the frontier is discarded');
      }));

    it(`${foldingStrategy}: the fold diff names the levels saved, not those sent`, () =>
      withStore('diff', plain, 1_000, async ({ manager, ids, send, saved }) => {
        await send(3_200);
        const pin = manager.pinRange(ids[1]!, ids[2]!);
        await send(9_000);
        manager.unpin(pin);
        manager.pinRange(ids[0]!, ids[0]!);
        assert.equal((await send(9_000)).sent, 'M0 M1 M2 M3 M4 M5 M6');
        assert.equal(saved(), '0001000');
        const { runs } = manager.getRenderStats()!.planVsActual!.foldDiff!;
        assert.deepEqual(runs, [], 'the saved change is the new pin\'s, and M3 is still saved folded');
      }));

    // Locked raw, they would leave no plan for 3,200.
    it(`${foldingStrategy}: a lock after a compile with room holds the saved levels, not the sent ones`, () =>
      withStore('later-lock', plain, 1_000, async ({ manager, strategy, ids, send, restart }) => {
        const folded = await send(3_200);
        const pin = manager.pinRange(ids[1]!, ids[2]!);
        await send(9_000);
        manager.unpin(pin);
        assert.equal((await send(9_000)).sent, 'M0 M1 M2 M3 M4 M5 M6');
        for (const i of [0, 3]) strategy.lockChunk(ids[i]!);
        await restart();
        assert.deepEqual(await send(3_200), folded);
      }));

    it(`${foldingStrategy}: a lock that keeps the memory keeps the messages folded into it`, () =>
      withStore('lock', plain, 1_000, async ({ manager, strategy, ids, send }) => {
        await send(3_200);
        strategy.lockChunk(ids[0]!);
        const pin = manager.pinRange(ids[1]!, ids[2]!);
        const pinned = await send(9_000);
        assert.equal(pinned.sent, 'remember M1 M2 M4 M5 M6');
        manager.unpin(pin);
        assert.deepEqual(await send(9_000), pinned, 'M3 is not sent beside the memory too');
      }));

    // The two below fit raw within the budget, but not within its soft target.
    // Folded again from raw, the chunk would take along what it kept raw.
    it(`${foldingStrategy}: without room, the call of a pinned result stays beside it`, () => {
      const contents = [300, 300, 300, 150, 300, 600, 600, 600].map((n, i) => text(i, n));
      contents[3]!.push(call('xx'));
      contents[4] = [result('xx', 300)];
      return withStore('call', contents, 1_000, async ({ manager, ids, send, restart, saved }) => {
        const pin = manager.pinRange(ids[3]!, ids[3]!);
        manager.pinRange(ids[4]!, ids[4]!);
        const pinned = await send(3_900);
        assert.equal(pinned.sent, 'remember M3 tool_use result:abc M5 M6 M7');
        manager.unpin(pin);
        assert.deepEqual(await send(4_600), pinned);

        // The same after compiles that had the room to send all of it raw,
        // whether the budget shrinks or the history grows.
        const raw = 'M0 M1 M2 M3 tool_use result:abc M5 M6 M7';
        assert.equal((await send(9_000)).sent, raw);
        assert.equal(saved(), '11100000');
        manager = await restart();
        assert.deepEqual(await send(4_600), pinned);
        assert.equal((await send(5_000)).sent, raw);
        manager.addMessage('User', text(8, 150));
        assert.equal((await send(5_000)).sent, `${pinned.sent} M8`);
        assert.equal((await send(9_000)).sent, `${raw} M8`);
      });
    });

    it(`${foldingStrategy}: without room, the newest message stays raw`, () =>
      withStore('newest', [165, 165, 165, 165, 420].map((n, i) => text(i, n)), 100, async ({ manager, ids, send, restart }) => {
        const pin = manager.pinRange(ids[4]!, ids[4]!);
        const pinned = await send(950);
        assert.equal(pinned.sent, 'remember M4');
        manager.unpin(pin);
        assert.deepEqual(await send(1_550), pinned);
        assert.equal((await send(1_700)).sent, 'M0 M1 M2 M3 M4', 'with room, all five are sent raw');
        await restart();
        for (let i = 0; i < 2; i++) assert.deepEqual(await send(1_550), pinned, 'and without it again, as before');
      }));

    // Raw, the pairing repair would drop the result, whose call is folded.
    it(`${foldingStrategy}: with room, a tool result stays in its memory while its call is folded`, () => {
      const contents = [250, 250, 250, 200, 0, 0, 250, 250, 250, 600, 600].map((n, i) => text(i, n));
      contents[3]!.push(call('a'), call('b'));
      contents[4] = [result('a', 200)];
      contents[5] = [result('b', 250)];
      return withStore('split', contents, 1_000, async ({ manager, ids, send }) => {
        assert.equal((await send(2_200)).sent, 'remember remember M9 M10', 'premise: one memory up to the first result, one from the second');
        const pin = manager.pinRange(ids[7]!, ids[7]!);
        const pinned = await send(2_600);
        assert.equal(pinned.sent, 'remember remember M7 M9 M10');
        manager.unpin(pin);
        assert.deepEqual(await send(9_000), pinned);
      });
    });

    // The pairing repair answers M5's call with a stub, which nothing has
    // counted, and drops a result without a call. It keeps one result for a call, and looks only a few entries ahead.
    for (const [name, contents] of [
      ['a call without a result', plain.map((content, i) => (i === 5 ? [...content, call('a')] : content))],
      ['a result without a call', plain.map((content, i) => (i === 1 ? [...content, result('a', 5)] : content))],
      ['a call far from its result', [100, 100, 100, 100, 100, 100, 100, 100, 100, 0, 100, 600, 600, 600].map((n, i) =>
        i === 1 ? [...text(i, n), call('a')] : i === 9 ? [result('a', 100)] : text(i, n))],
      ['a call with two results', [250, 250, 250, 250, 600, 600, 600].map((n, i) =>
        i === 1 ? [...text(i, n), call('a')] : i === 2 ? [...text(i, n), result('a', 5), result('a', 9)] : text(i, n))],
    ] as const) {
      it(`${foldingStrategy}: with room, ${name} keeps the plan`, () =>
        withStore(name.replaceAll(' ', '-'), contents as ContentBlock[][], 1_000, async ({ manager, ids, send }) => {
          assert.match((await send(3_200)).sent, /^remember M(4|10) /, 'premise: the memory is sent');
          const pin = manager.pinRange(ids[3]!, ids[3]!);
          const pinned = await send(9_000);
          assert.match(pinned.sent, /^remember M3 M(4|10) /);
          manager.unpin(pin);
          assert.deepEqual(await send(9_000), pinned);
        }));
    }

    // The pin keeps one of M3's call and M4's result raw and the lock the other
    // folded, so the repair stubs or drops it. The second memory, over M5 to
    // M8, is the one folded in part.
    for (const [name, raw, folded, sent] of [
      ['a raw call whose result is folded', 3, 4, /^remember M3 tool_use result:\[th remember M7 M9 M10$/],
      ['a raw result whose call is folded', 4, 3, /^remember \[tool remember M7 M9 M10$/],
    ] as const) {
      it(`${foldingStrategy}: with room, ${name} keeps the plan`, () => {
        const contents = [250, 250, 250, 200, 0, 300, 300, 300, 300, 600, 600].map((n, i) => text(i, n));
        contents[3]!.push(call('a'));
        contents[4] = [result('a', 200)];
        return withStore(name.replaceAll(' ', '-'), contents, 1_000, async ({ manager, strategy, ids, send }) => {
          assert.equal((await send(2_200)).sent, 'remember remember M9 M10', 'premise: both memories are sent');
          strategy.lockChunk(ids[folded]!);
          manager.pinRange(ids[raw]!, ids[raw]!);
          const pin = manager.pinRange(ids[7]!, ids[7]!);
          const pinned = await send(9_000);
          assert.match(pinned.sent, sent);
          manager.unpin(pin);
          assert.deepEqual(await send(9_000), pinned);
        });
      });
    }

    // The memory holds M1 to M4, since M0 was the head window when it was made.
    // Then that starts at M8, the result of M7's call, and is sent first.
    it(`${foldingStrategy}: with room, a pair the head window parts keeps the plan`, () => {
      const contents = [500, 500, 300, 300, 300, 300, 300, 300, 0, 600, 600, 600].map((n, i) => text(i, n));
      contents[7]!.push(call('a'));
      contents[8] = [result('a', 300)];
      return withStore('head', contents, 1_000, async ({ manager, strategy, ids, send }) => {
        strategy.resetHeadWindow(ids[8]!);
        assert.equal((await send(5_600)).sent, '[tool M0 remember M5 M6 M7 tool_use result:[th M9 M10 M11', 'premise: the memory is sent');
        const pin = manager.pinRange(ids[3]!, ids[3]!);
        const pinned = await send(9_000);
        assert.equal(pinned.sent, '[tool M0 remember M3 M5 M6 M7 tool_use result:[th M9 M10 M11');
        manager.unpin(pin);
        assert.deepEqual(await send(9_000), pinned);
      }, 1_000);
    });

    it(`${foldingStrategy}: with room, a compile that binds thinking keeps the plan, whose prompt holds it`, () =>
      withStore('bound', plain, 1_000, async ({ manager, ids, send }) => {
        await send(3_200);
        const pin = manager.pinRange(ids[1]!, ids[2]!);
        const pinned = await send(9_000);
        manager.unpin(pin);
        assert.deepEqual(await send(9_000, {
          thinkingBinding: { binds: true, participant: 'Claude' },
          identity: { system: 'z', tools: 'z', model: 'z', request: 'z' },
        }), pinned);
        assert.equal((await send(9_000)).sent, 'M0 M1 M2 M3 M4 M5 M6', 'one that does not sends them raw');
      }));

    // A noted reply keeps its thinking while the prompt before it is the one
    // it was written on, so a compile in between must not change the next one's.
    it(`${foldingStrategy}: with room, a compile that does not bind thinking costs a noted reply none`, () =>
      withStore('noted', plain, 1_000, async ({ manager, ids, send, restart }) => {
        await send(3_200);
        const pin = manager.pinRange(ids[1]!, ids[2]!);
        await send(9_000);
        manager.unpin(pin);
        const budget = { maxTokens: 9_000, reserveForResponse: 0 };
        const identity = { system: 'z', tools: 'z', model: 'z', request: 'z' };
        const bound: SelectOptions = { thinkingBinding: { binds: true, participant: 'Claude' }, identity };
        const { provenance } = await manager.compile(budget, undefined, bound);
        const thinking = { type: 'thinking', thinking: 'because '.repeat(20), signature: 'zz-sig-0123456789abcdef' } as ContentBlock;
        const reply = manager.addMessage('Claude', [thinking, ...text(7, 20)]);
        assert.equal(manager.noteRequestSent([reply], identity, provenance!.compileId), true);

        assert.equal((await send(9_000)).sent, 'M0 M1 M2 M3 M4 M5 M6 thinking M7');
        manager = await restart();
        for (let i = 0; i < 2; i++) {
          const { messages, thinkingStrip } = await manager.compile(budget, undefined, bound);
          assert.deepEqual(messages.at(-1)!.content.map((b) => b.type), ['thinking', 'text']);
          assert.equal(thinkingStrip, undefined);
        }
      }));

    it(`${foldingStrategy}: with room, calls and results that stay together are sent raw`, () => {
      const contents = plain.map((content) => [...content]);
      contents[1]!.push(call('a'), call('b'));
      contents[2] = [result('a', 200), result('b', 200)];
      return withStore('whole', contents, 1_000, async ({ manager, ids, send }) => {
        const raw = await send(9_000);
        assert.match(raw.sent, /^M0 M1 tool_use tool_use result:abc result:abc M3 /);
        assert.equal((await send(3_200)).sent, 'remember M4 M5 M6');
        const pin = manager.pinRange(ids[0]!, ids[0]!);
        assert.equal((await send(9_000)).sent, 'M0 remember M4 M5 M6');
        manager.unpin(pin);
        assert.deepEqual(await send(9_000), raw);
      });
    });
  }
});
