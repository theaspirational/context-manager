import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import type { CompileResult } from '../src/index.js';
import type { ContextEntry, MessageId } from '../src/types/index.js';
import { ContextManager, AutobiographicalStrategy, OverBudgetError } from '../src/index.js';

// A select that refuses its first attempt and runs again has placed markers for
// a request it never returned (#551). The attempt that is returned must be
// compared with the last request returned, not with that one.

const dir = mkdtempSync(join(tmpdir(), 'retry-cache-baseline-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const BUDGET = { maxTokens: 6_000, reserveForResponse: 600 };

const summarizer = {
  complete: async () => ({
    stopReason: 'end_turn',
    content: [{ type: 'text', text: 'A memory of this stretch, kept brief.' }],
    usage: { input_tokens: 1000, output_tokens: 20 },
  }),
};

/** Records what each marker placement found changed, and can refuse an attempt
 *  after it placed its markers. */
class Watched extends AutobiographicalStrategy {
  changes: Array<number | null> = [];
  /** Tokens of each entry at the last marker placement. */
  prices: number[] = [];
  refuseAfterMarkers = false;

  protected placeCacheMarkers(
    entries: ContextEntry[],
    head: ReadonlySet<MessageId>,
    tail: ReadonlySet<MessageId>,
    immutablePrefixHash?: string,
  ): number | null {
    const firstChanged = super.placeCacheMarkers(entries, head, tail, immutablePrefixHash);
    this.changes.push(firstChanged);
    this.prices = entries.map((e) => this.estimateTokens(e.content));
    return firstChanged;
  }

  protected assertMiddleCoverage(): void {
    super.assertMiddleCoverage();
    if (!this.refuseAfterMarkers) return;
    this.refuseAfterMarkers = false;
    throw new OverBudgetError({
      budget: 1,
      actual: 2,
      diagnostics: { headTokens: 0, tailTokens: 0, middleTokens: 0, middleChunkCount: 0, deepestLevel: 0 },
    });
  }
}

/** A new store whose calibration record holds `multiplier`, learned or still
 *  provisional. */
async function open(name: string, multiplier: number, provisional = false) {
  const strategy = new Watched({
    compressionModel: 'zz-model',
    targetChunkTokens: 120,
    headWindowTokens: 0,
    recentWindowTokens: 400,
    hierarchical: true,
    mergeThreshold: 3,
    adaptiveResolution: true,
  });
  const cm = await ContextManager.open({ path: join(dir, name), strategy, membrane: summarizer as never });
  const internals = strategy as unknown as { calibrationStateId: string; store: { setStateJson(id: string, value: unknown): void } };
  internals.store.setStateJson(internals.calibrationStateId,
    { multiplier, at: 1, pricing: AutobiographicalStrategy.CALIBRATION_PRICING_EPOCH, provisional });
  return { cm, strategy };
}

function say(cm: ContextManager, who: string, text: string) {
  cm.addMessage(who, [{ type: 'text', text }]);
}

function call(cm: ContextManager, id: string) {
  cm.addMessage('Claude', [{ type: 'text', text: `Looking ${id}.` }, { type: 'tool_use', id, name: 'look', input: { at: id } }] as ContentBlock[]);
}

async function settle(cm: ContextManager) {
  for (let k = 0; k < 200 && !cm.isReady(); k++) await cm.tick();
}

const bytes = (m: CompileResult['messages'][number]) => `${m.participant}\0${JSON.stringify(m.content)}`;

/** The attempt that was returned compares itself with `previous`, and marks
 *  where what it left unchanged ends, so that it can read that from cache. */
function assertComparedWith(strategy: Watched, previous: CompileResult, next: CompileResult) {
  let kept = 0;
  while (kept < previous.messages.length && kept < next.messages.length
    && bytes(previous.messages[kept]!) === bytes(next.messages[kept]!)) kept++;
  assert.ok(kept > 0, 'premise: the two requests start alike');
  assert.equal(strategy.changes.length, 2, 'premise: the select placed markers, was refused and ran again');
  assert.equal(strategy.changes[1], kept, 'the retry compares with the last request returned, not the refused attempt');
  assert.equal(next.messages[kept - 1]!.cacheBreakpoint, true, 'and marks where the unchanged part ends');
  return kept;
}

describe('a select that runs again compares its cache markers with the last request returned', () => {
  for (const dryRun of [false, true]) {
    it(`after the tool-result stubs take it past the request limit (${dryRun ? 'dry run' : 'live'})`, async () => {
      const { cm, strategy } = await open(`stubs-${dryRun}`, 1);
      for (let i = 0; i < 60; i++) {
        say(cm, i % 2 ? 'Claude' : 'User', `turn ${i}: steady traffic about the ongoing work, with specifics `.repeat(4));
        if (i % 2 === 1 && i > 30) {
          call(cm, `m${i}`);
          say(cm, 'User', `turn ${i}b: and then?`);
        }
        await settle(cm);
      }
      for (let i = 0; i < 20; i++) {
        call(cm, `o${i}`);
        say(cm, 'User', `And ${i}?`);
      }
      const previous = await cm.compile(BUDGET);

      // A limit under what that window needs: the first attempt folds to fit
      // it, the stubs for the unanswered calls take it past, and the retry
      // folds further.
      const uncapped = (await cm.compile(BUDGET, undefined, { requestOverhead: {}, dryRun: true })).renderStats!;
      const requestLimitTokens = uncapped.total.tokens + BUDGET.reserveForResponse - 600;
      strategy.changes = [];
      const next = await cm.compile(BUDGET, undefined, { requestOverhead: {}, requestLimitTokens, dryRun });
      const kept = assertComparedWith(strategy, previous, next);
      // A dry run saves no levels, so it has no fold diff.
      if (!dryRun) {
        assert.equal(next.renderStats!.planVsActual!.foldDiff!.divergenceOffset,
          strategy.prices.slice(0, kept).reduce((sum, t) => sum + t, 0), 'and the fold diff diverges there');
      }
      cm.close();
    });
  }

  // No refusal of this strategy's that drops a provisional multiplier comes
  // after its markers are placed, so the test raises one there.
  for (const dryRun of [false, true]) {
    it(`after a provisional calibration is dropped (${dryRun ? 'dry run' : 'live'})`, async () => {
      const { cm, strategy } = await open(`calibration-${dryRun}`, 1.5, true);
      for (let i = 0; i < 6; i++) say(cm, i % 2 ? 'Claude' : 'User', `turn ${i}`);
      const previous = await cm.compile(BUDGET);

      say(cm, 'User', 'turn 6');
      strategy.changes = [];
      strategy.refuseAfterMarkers = true;
      const next = await cm.compile(BUDGET, undefined, { dryRun });
      assert.equal(next.renderStats!.calibration!.multiplier, 1, 'premise: the multiplier was dropped');
      assertComparedWith(strategy, previous, next);
      cm.close();
    });
  }
});
