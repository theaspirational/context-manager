import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';

import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import type { Chunk } from '../src/strategies/autobiographical.js';
import type { StrategyContext, SummaryEntry } from '../src/types/index.js';
import { withoutRawForms } from '../src/raw-forms.js';

// A compression request carries every summary it recalls, and its hash, bound
// and estimate each took a serialization of it, several times over between two
// calls (#592). A request object is now measured once between two provider calls. The
// numbers are in the keys of stored quarantines and progress, so they are
// compared here with the ones worked out afresh each time.

const root = mkdtempSync(join(tmpdir(), 'compression-request-measure-'));
after(() => rmSync(root, { recursive: true, force: true }));
let sequence = 0;

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const sha = (value: unknown): string => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

type Answer = 'refusal' | 'ok' | 'outage' | 'carriers-rejected';
type Seams = Record<
  'measureCompressionRequest' | 'compressionRequestInputBoundTokens' | 'estimateCompressionRequestTokens' | 'sentBoundTokens',
  (request: NormalizedRequest) => unknown
>;

class Probe extends AutobiographicalStrategy {
  seed(entry: SummaryEntry): void { this.pushSummary(entry); }
  link(child: SummaryEntry, parentId: string): void { this.setMergedInto(child, parentId); }
  run(chunk: Chunk, ctx: StrategyContext): Promise<void> { return this.compressChunkHierarchical(chunk, ctx); }
  provenances(): unknown[] { return this.summaries.map((summary) => summary.provenance ?? null); }

  /** Work every number out from the request each time it's asked for, as before #592. */
  measureAfresh(): void {
    const bound = (request: NormalizedRequest): number =>
      Buffer.byteLength(JSON.stringify(request), 'utf8') + 512 + request.messages.length * 128;
    // A redacted_thinking block goes out as its reasoning item alone.
    const sent = (block: ContentBlock): unknown => {
      const { rawItem } = block as { rawItem?: { type?: unknown } };
      return block.type === 'redacted_thinking' && rawItem?.type === 'reasoning'
        ? { type: block.type, rawItem }
        : withoutRawForms(block);
    };
    Object.assign(this as unknown as Seams, {
      measureCompressionRequest: (request: NormalizedRequest) => ({ hash: sha(request) }),
      compressionRequestInputBoundTokens: bound,
      estimateCompressionRequestTokens: (request: NormalizedRequest) => Math.ceil(JSON.stringify(request).length / 4),
      sentBoundTokens: (request: NormalizedRequest) => bound({
        ...request,
        messages: request.messages.map((m) => ({ ...m, content: m.content.map(sent) })),
      } as NormalizedRequest),
    });
  }
}

interface Scenario {
  /** One list of answers per attempt at the chunk; a list's last answer repeats. */
  attempts: Answer[][];
  options?: ConstructorParameters<typeof Probe>[0];
  /** The chunk is a tool call whose long argument the hoist moves, with a raw form beside it. */
  toolChunk?: boolean;
  /** Recall answers carry reasoning: signed, or as a Responses item in a redacted_thinking block. */
  reasoning?: 'signed' | 'redacted';
  /** The host's hook edits the request while the call is out. */
  hookEdits?: boolean;
}

/** Runs a scenario over two L2s, each over two L1s, and a two-message chunk. */
async function play(scenario: Scenario, afresh = false) {
  const strategy = new Probe({
    compressionModel: 'model', targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, ...scenario.options,
  });
  if (afresh) strategy.measureAfresh();
  const sentHashes: string[] = [];
  /** How often each request object was serialized, in each stretch between two calls. */
  const stretches: Array<Map<object, number>> = [new Map()];
  let answers: Answer[] = [];
  let answered = 0;
  let counting = false;
  const membrane = {
    complete: async (request: NormalizedRequest) => {
      counting = false;
      sentHashes.push(sha(request));
      const answer = answers[Math.min(answered++, answers.length - 1)]!;
      await Promise.resolve();
      if (scenario.hookEdits) {
        for (const block of request.messages.flatMap((m) => m.content)) if (block.type === 'text') block.text += ' (edited)';
      }
      stretches.push(new Map());
      counting = true;
      if (answer === 'outage') throw Object.assign(new Error('outage'), { type: 'server_error' });
      if (answer === 'carriers-rejected') {
        throw Object.assign(new Error('thinking blocks cannot be modified'), { type: 'invalid_request', httpStatus: 400, retryable: false });
      }
      return {
        content: answer === 'ok' ? [text('a memory')] : [],
        stopReason: answer === 'ok' ? 'end_turn' : 'refusal',
        usage: { inputTokens: 1000, outputTokens: 5 }, raw: { response: {} },
      };
    },
  };
  const manager = await ContextManager.open({ path: join(root, `${sequence++}`), strategy, membrane: membrane as never });
  const stringify = JSON.stringify;
  try {
    const ids: string[] = [];
    // Text whose characters, UTF-8 bytes and JSON escapes all differ in number.
    for (let i = 0; i < 12; i++) ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} "é" 😀 ` + 'words '.repeat(20))]));
    const entry = (id: string, level: number, sourceIds: string[], first: string, last: string): SummaryEntry => ({
      id, level, content: `authored ${id} é`, tokens: 20, sourceLevel: level - 1, sourceIds, sourceRange: { first, last }, created: 1,
      ...(scenario.reasoning
        ? { responseContent: [(scenario.reasoning === 'signed'
          ? { type: 'thinking', thinking: `private ${id}`, signature: 'sig' }
          : {
            type: 'redacted_thinking', data: 'E'.repeat(900),
            rawItem: { type: 'reasoning', id: `rs_${id}`, summary: [{ type: 'summary_text', text: `private ${id} é` }], encrypted_content: 'E'.repeat(900) },
          }) as ContentBlock, text(`authored ${id} é`)] }
        : {}),
    });
    for (const at of [0, 4]) {
      const children = [0, 2].map((i) => entry(`L1-${100 + at + i}`, 1, ids.slice(at + i, at + i + 2), ids[at + i]!, ids[at + i + 1]!));
      for (const child of children) strategy.seed(child);
      strategy.seed(entry(`L2-${200 + at}`, 2, children.map((child) => child.id), ids[at]!, ids[at + 3]!));
      for (const child of children) strategy.link(child, `L2-${200 + at}`);
    }
    if (scenario.toolChunk) {
      manager.setToolDefinitions(['journal', 'skip_reply'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })));
    }
    const ctx = (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();
    const messages = ctx.messageStore.getAll().slice(10, 12).map((message, i) => !scenario.toolChunk ? message : {
      ...message,
      participant: i ? 'User' : 'Claude',
      content: [i
        ? { type: 'tool_result', toolUseId: 'call', content: 'ok' }
        : { type: 'tool_use', id: 'call', name: 'skip_reply', input: { reason: 'quiet "é" '.repeat(30) }, rawXml: `<call>é"${'x'.repeat(900)}</call>` },
      ] as ContentBlock[],
    });
    const chunk: Chunk = { index: 999, startIndex: 10, endIndex: 12, messages, tokens: 100, compressed: false };
    JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
      const request = value as Partial<NormalizedRequest> | null | undefined;
      if (counting && typeof request === 'object' && request?.config && Array.isArray(request.messages)) {
        const stretch = stretches.at(-1)!;
        stretch.set(request, (stretch.get(request) ?? 0) + 1);
      }
      return (stringify as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify;
    for (answers of scenario.attempts) {
      answered = 0;
      counting = true;
      await strategy.run(chunk, ctx).catch((error: Error) => assert.equal(error.message, 'outage'));
      counting = false;
    }
    JSON.stringify = stringify;
    const stored = (id: string) => JSON.parse(stringify(
      manager.getStore().getStateJson(`default/autobio:${id}`) ?? null,
      (key, value: unknown) => key === 'created' || key === 'updated' ? undefined : value,
    )) as unknown;
    return {
      kept: {
        compressed: chunk.compressed, sentHashes, provenances: strategy.provenances(),
        quarantine: stored('compression-refusal-quarantine-events') as Array<{
          record?: { canonicalRequestHash: string; plan: unknown[] };
        }> | null,
        progress: stored('compression-family-progress') as unknown[] | null,
      },
      serialized: stretches.map((stretch) => [...stretch.values()].reduce((sum, n) => sum + n, 0)),
      mostForOneRequest: Math.max(...stretches.flatMap((stretch) => [...stretch.values()])),
    };
  } finally {
    JSON.stringify = stringify;
    await manager.close();
  }
}

const everyRung = {
  compressionSourceOnlyFallback: true, compressionSplitFallback: true, compressionFallbackModel: 'other-model',
  compressionToolProseFallback: { intoTool: 'journal', field: 'content', minChars: 50, fromTools: ['skip_reply'] },
};

const scenarios: Record<string, Scenario> = {
  'an accepted chunk': { attempts: [['ok']] },
  'a chunk refused, then accepted on a recall variant': { attempts: [['refusal', 'ok']] },
  'a chunk refused on every rung': { attempts: [['refusal']], options: everyRung, toolChunk: true },
  'a refused chunk whose variants are over the budget': { attempts: [['refusal']], options: { compressionContextBudgetTokens: 17_000 } },
  'a refused chunk whose hoist, without its raw form, is over the budget': {
    attempts: [['refusal']], options: { ...everyRung, compressionContextBudgetTokens: 17_000 }, toolChunk: true,
  },
  'a refused chunk resumed after outages': {
    attempts: [['refusal', 'outage'], ['outage'], ['refusal', 'refusal', 'outage'], ['refusal']], options: everyRung, toolChunk: true,
  },
  'a refused chunk whose reasoning is rejected': { attempts: [['carriers-rejected', 'refusal']], options: everyRung, reasoning: 'signed' },
  'a refused chunk whose recall carries redacted reasoning': { attempts: [['refusal']], reasoning: 'redacted' },
  'a refused chunk whose requests a hook edits': { attempts: [['refusal']], options: everyRung, toolChunk: true, hookEdits: true },
  'an accepted chunk whose request a hook edits': { attempts: [['ok']], hookEdits: true },
};

describe('a compression request is measured once between two calls (#592)', () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(`${name}: hashes, keys and plans are those worked out afresh`, async () => {
      const { kept, mostForOneRequest } = await play(scenario);
      const { kept: afresh } = await play(scenario, true);
      assert.deepEqual(kept, afresh);
      assert.equal(mostForOneRequest, 1, 'no request object is serialized twice between two calls');
      if (kept.compressed) return;
      const record = kept.quarantine?.find((event) => event.record)?.record;
      assert.ok(record, 'premise: the chunk was quarantined');
      assert.equal(record.canonicalRequestHash, kept.sentHashes[0]);
      assert.equal(record.plan.length, 2);
    });
  }

  it('an accepted chunk serializes its request once before the call and once after it', async () => {
    // Both variants are in the family's key, so they are hashed before the call too.
    assert.deepEqual((await play({ attempts: [['ok']] })).serialized, [3, 1]);
    assert.deepEqual((await play({ attempts: [['ok']], options: { compressionSourceOnly: true } })).serialized, [1, 1], 'with no recall there is no variant');
  });

  it('a refused chunk serializes each request at most once between two calls', async () => {
    // Before the canonical: it and both variants. After its refusal: the
    // same three, which the plan prices again. After the first variant's: it,
    // for its trace, and the second, to be sent. After the second's: it.
    assert.deepEqual((await play({ attempts: [['refusal']] })).serialized, [3, 3, 2, 1]);
  });
});
