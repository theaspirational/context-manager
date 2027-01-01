/**
 * OpenAI caches nothing at a breakpoint on a reply or a tool call, so membrane
 * sends such a mark on an earlier message, and its receipt says so in
 * `movedTo`. kv-unified's cache reference must then not count as cached what
 * comes after the message that carried the mark. Each case compiles a store,
 * accepts it with the receipt membrane gives on GPT-5.6 and later
 * (_harness/responses-receipt.ts), and compares the tokens each marker counts
 * with the end of the message that carried it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import { DEFAULT_KV_UNIFIED_WELFARE_POLICY, type ProviderCacheReference } from '../src/adaptive/kv-unified-policy.js';
import { evaluateCacheHit } from '../src/adaptive/kv-cache-sim.js';
import type { StoredMessage } from '../src/types/index.js';
import { responsesReceipt } from './_harness/responses-receipt.js';

const text = (value: string): ContentBlock[] => [{ type: 'text', text: value }];
const prose = (chars: number): string => 'lorem ipsum dolor sit amet '.repeat(Math.ceil(chars / 27)).slice(0, chars);
const call = (id: string): ContentBlock[] => [{ type: 'tool_use', id, name: 'write', input: { body: prose(3_000) } }];
const result = (toolUseId: string): ContentBlock[] => [{ type: 'tool_result', toolUseId, content: prose(2_000) }];
/** Priced from its stamp, and sent nowhere on Responses. */
const thinking = (tokenEstimate: number): ContentBlock =>
  ({ type: 'thinking', thinking: '', signature: 'sig', tokenEstimate }) as ContentBlock;

const CONFIG = {
  adaptiveResolution: true, foldingStrategy: 'kv-unified' as const, autoTickOnNewMessage: false,
  headWindowTokens: 0, recentWindowTokens: 300,
  kvUnified: {
    policy: DEFAULT_KV_UNIFIED_WELFARE_POLICY, tokenBucketSize: 100, continuityBucketSize: 100,
    fidelityBucketSize: 100, labelCeiling: 100_000, adoptEpsilon: 0,
    treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
  },
};

async function open(messages: Array<[string, ContentBlock[]]>, calibration = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-kv-moved-markers-'));
  const strategy = new AutobiographicalStrategy(CONFIG);
  const manager = await ContextManager.open({ path: join(dir, 'store'), strategy });
  const store = (manager as unknown as {
    messageStore: {
      getAll(): StoredMessage[]; estimateTokens(message: StoredMessage): number; setTokenCalibration(factor: number): void;
    };
  }).messageStore;
  store.setTokenCalibration(calibration);
  for (const [participant, content] of messages) manager.addMessage(participant, content);
  const compiled = await manager.compile(
    { maxTokens: 1_000_000, reserveForResponse: 0 }, undefined, { kvUnifiedImmutablePrefixHash: 'v1' });
  return {
    compiled,
    accept(receipt: ReturnType<typeof responsesReceipt>['receipt']): ProviderCacheReference | null {
      strategy.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: receipt.requestHash, layoutHash: 'l1' });
      strategy.reportKvUnifiedAccepted({ submissionId: 's1', acceptedAt: 1, wireReceipt: receipt });
      return (strategy as unknown as { kvUnifiedReceipts: { cache: ProviderCacheReference | null } }).kvUnifiedReceipts.cache;
    },
    /** Where each message on the wire ends, in the layout's tokens. */
    ends(): number[] {
      const size = (content: readonly ContentBlock[]): number => content.reduce((sum, block) => sum + JSON.stringify(
        block.type === 'text' ? block.text : block.type === 'tool_use' ? block.input : block.type === 'tool_result' ? block.content : '',
      ).length - 2, 0);
      const stored = store.getAll();
      let next = 0;
      let tokens = 0;
      return compiled.messages.map((message) => {
        let left = size(message.content);
        while (left > 0) {
          left -= size(stored[next]!.content);
          tokens += store.estimateTokens(stored[next++]!);
        }
        assert.equal(left, 0, 'premise: each message on the wire holds whole stored messages');
        return tokens;
      });
    },
    async close() {
      await manager.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const CASES: Record<string, { messages: Array<[string, ContentBlock[]]>; calibration?: number }> = {
  'replies between user messages': {
    messages: Array.from({ length: 12 }, (_, i) => [i % 2 ? 'agent' : 'user', text(`${i} ${prose(4_000)}`)]),
  },
  'tool calls and their results': {
    messages: Array.from({ length: 6 }, (_, i): Array<[string, ContentBlock[]]> => [
      ['user', text(`${i} ${prose(3_000)}`)], ['agent', call(`c${i}`)], ['user', result(`c${i}`)],
      ['agent', text(`${i} ${prose(5_000)}`)],
    ]).flat(),
  },
  // Each stored part of a long reply is a layout unit, priced at 2.5 tokens
  // for each one the receipt counts: a distance taken as layout tokens, or a
  // boundary between two parts, would be inside the reply.
  'a long reply, stored in parts, at a high calibration': {
    messages: [0, 1, 2].flatMap((i): Array<[string, ContentBlock[]]> => [
      ['user', text(`${i} ${prose(5_000)}`)], ['agent', text(`${i} ${prose(60_000)}`)],
    ]),
    calibration: 1.8,
  },
  'replies in a row, with thinking that is priced and not sent': {
    messages: [0, 1, 2, 3].flatMap((i): Array<[string, ContentBlock[]]> => [
      ['user', text(`${i} ${prose(5_000)}`)], ['user', text(`${i} ${prose(5_000)}`)],
      ['agent', [thinking(4_000), ...text(`${i} ${prose(2_000)}`)]],
      ['agent', [thinking(4_000), ...text(`${i} more ${prose(2_000)}`)]],
    ]),
  },
};

describe('kv-unified counts no more as cached than the message that carried a mark ends', () => {
  for (const [name, c] of Object.entries(CASES)) {
    it(name, async () => {
      const o = await open([...c.messages, ['user', text('next')]], c.calibration);
      try {
        const marked = o.compiled.messages.flatMap((message, i) => (message.cacheBreakpoint ? [i] : []));
        const { receipt, carriers } = responsesReceipt(o.compiled.messages, 'agent');
        assert.equal(carriers.length, marked.length, 'premise: every mark is sent');
        const moved = receipt.markers.map((marker) => marker.movedTo !== undefined);
        assert.ok(moved.includes(true) && moved.includes(false), 'premise: a mark is moved and another is not');

        const markers = o.accept(receipt)!.markers;
        const ends = o.ends();
        const offsets = markers.map((marker) => marker.offset);
        markers.forEach((marker, i) => {
          const carried = ends[carriers[i]!]!;
          if (!moved[i]) {
            assert.equal(marker.offset, carried, 'a mark sent where it stands is recorded there');
            assert.ok(!('cachedUnitIndex' in marker));
          } else {
            assert.ok(marker.offset <= carried,
              `marker ${i} counts ${marker.offset} tokens as cached, and the provider was asked to cache ${carried}`);
          }
        });
        assert.ok(moved.some((m, i) => m && offsets[i]! > 0), `a moved mark still counts for something: ${offsets}`);
      } finally {
        await o.close();
      }
    });
  }

  it('a receipt without movedTo is taken as before', async () => {
    const o = await open([...CASES['replies between user messages']!.messages, ['user', text('next')]]);
    try {
      const marked = o.compiled.messages.flatMap((message, i) => (message.cacheBreakpoint ? [i] : []));
      const { receipt } = responsesReceipt(o.compiled.messages, 'agent');
      const markers = o.accept({
        ...receipt, markers: receipt.markers.map(({ movedTo: _, ...marker }) => marker),
      })!.markers;
      const ends = o.ends();
      assert.deepEqual(markers.map((marker) => marker.offset), marked.map((i) => ends[i]));
      assert.ok(markers.every((marker) => !('cachedUnitIndex' in marker)));
    } finally {
      await o.close();
    }
  });

  it('a mark moved ahead of every boundary counts nothing as cached', async () => {
    const reply = (): [string, ContentBlock[]] => ['agent', text(prose(4_000))];
    const o = await open([['user', text('hi')], reply(), reply(), reply(), ['user', text('next')]]);
    try {
      const { receipt } = responsesReceipt(o.compiled.messages, 'agent');
      assert.ok(receipt.markers[0]!.movedTo, 'premise: the first mark is on a reply, and moved');
      const { cachedUnitIndex, offset } = o.accept(receipt)!.markers[0]!;
      assert.deepEqual({ cachedUnitIndex, offset }, { cachedUnitIndex: 0, offset: 0 });
    } finally {
      await o.close();
    }
  });

  it('a layout that changes before the marked reply gets nothing for its mark', async () => {
    // The provider cached up to a message after the units counted, so a change
    // between the two misses what it cached.
    const o = await open([...CASES['replies between user messages']!.messages, ['user', text('next')]]);
    try {
      const { receipt } = responsesReceipt(o.compiled.messages, 'agent');
      const { layout, markers } = o.accept(receipt)!;
      const at = markers.findIndex((marker) => marker.cachedUnitIndex);
      const { unitIndex, cachedUnitIndex, offset } = markers[at]!;
      const changedAt = (unit: number) => ({
        ...layout, units: layout.units.map((u, i) => (i === unit ? { ...u, key: 'changed' } : u)),
      });
      assert.equal(evaluateCacheHit(layout, markers, changedAt(unitIndex)).cachedTokens, offset,
        'a change after the mark leaves the tokens it counts');
      for (let unit = cachedUnitIndex!; unit < unitIndex; unit++) {
        assert.equal(evaluateCacheHit(layout, markers, changedAt(unit)).cachedTokens, markers[at - 1]?.offset ?? 0,
          'a change at or before it leaves only what the mark before it counts');
      }
    } finally {
      await o.close();
    }
  });

  it('counts nothing where a marked message that sends nothing can shift the receipt', async () => {
    // Responses has no form for thinking, so the mark of a reply that is only
    // thinking goes to an earlier item without one. That is the third of these
    // messages, as the fourth has its own, and the receipt's first entry is
    // then the second mark's.
    const o = await open([
      ['user', text(prose(1_450))], ['agent', text(prose(800))], ['agent', text(prose(1_450))],
      ['agent', text(prose(2_000))], ['agent', [thinking(1_000)]], ['user', text('next')],
    ]);
    try {
      const marked = o.compiled.messages.flatMap((message, i) => (message.cacheBreakpoint ? [i] : []));
      assert.ok(marked.includes(3) && marked.includes(4), `premise: the last two replies are marked, as in ${marked}`);
      const { receipt } = responsesReceipt(o.compiled.messages, 'agent');
      assert.equal(receipt.markers.length, marked.length, 'premise: every mark is sent');
      assert.deepEqual(o.accept(receipt)!.markers.map((marker) => marker.offset), marked.map(() => 0));
    } finally {
      await o.close();
    }
  });

  it('a provider that takes no marks leaves no reference and logs nothing', async () => {
    const o = await open([...CASES['replies between user messages']!.messages, ['user', text('next')]]);
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      assert.equal(o.accept({ requestHash: 'r', markers: [] }), null);
      assert.deepEqual(logged.filter((line) => line.includes('[kv-unified]')), []);
    } finally {
      console.error = original;
      await o.close();
    }
  });
});
