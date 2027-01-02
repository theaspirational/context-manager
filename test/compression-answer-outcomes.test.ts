import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';

import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import type { Chunk } from '../src/strategies/autobiographical.js';
import type { StrategyContext, SummaryEntry } from '../src/types/index.js';

// An L1 answer that isn't kept is recorded alike whichever rung asked for it
// (issue #337). The record alone follows that assessment: which request goes
// next, on this attempt and on a resumed one, follows the answer's stopReason.

const BASE = './test-compression-answer-outcomes';
const OWN = 'same-model';
const OTHER = 'other-model';
let sequence = 0;
const paths: string[] = [];
function freshPath(): string { const p = `${BASE}-${sequence++}`; paths.push(p); return p; }
after(() => { for (const p of paths) if (existsSync(p)) rmSync(p, { recursive: true, force: true }); });

const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const usage = { inputTokens: 100, outputTokens: 20 };
const answer = (content: ContentBlock[], stopReason?: string) => ({ content, usage, ...(stopReason ? { stopReason } : {}) });
const ok = (t: string) => answer([text(t)], 'end_turn');

const REFUSAL = answer([], 'refusal');
const MALFORMED_REFUSAL = answer([{ type: 'mystery' } as unknown as ContentBlock], 'refusal');
const NO_STOP_REASON = answer([text('a whole memory')]);
const EMPTY_TRUNCATED = answer([], 'max_tokens');
const MALFORMED_END_TURN = answer([{ type: 'mystery' } as unknown as ContentBlock], 'end_turn');
const TOOL_CALL = answer([{ type: 'tool_use', id: 't1', name: 'notes', input: {} } as ContentBlock], 'tool_use');
const THOUGHT = ok('<thinking>only a thought</thinking>');
// Two pieces that are one thinking wrapper once stitched.
const HALVES = [ok('<thinking>only'), ok('a thought</thinking>')];
const OUTAGE = { throw: Object.assign(new Error('zz overloaded'), { type: 'server', retryable: true }) };

type Step = ReturnType<typeof answer> | typeof OUTAGE;

/** Which rung's request this is, by what it carries. */
function rungOf(request: NormalizedRequest): string {
  const texts = request.messages.flatMap((m) => m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])));
  if ((request.config as { model?: unknown }).model === OTHER) return 'fallback-model';
  if (texts.filter((t) => /^raw-\d+ /.test(t)).length < 4) return 'split';
  if (!texts.some((t) => t.includes('authored L1-100'))) return 'source-only';
  const last = texts.at(-1)!;
  if (last.includes('as plain prose')) return 'plain-prose';
  if (last.includes('do not call any tools')) return request.tools ? 'no-tools' : 'toolless';
  return 'canonical';
}

class ProbeStrategy extends AutobiographicalStrategy {
  seed(entry: SummaryEntry): void { this.pushSummary(entry); }
  run(chunk: Chunk, ctx: StrategyContext): Promise<void> { return this.compressChunkHierarchical(chunk, ctx); }
}
type Recorded = { curveLabel: string; requestHash: string; outcome: string; stopReason?: string; errorType?: string };
interface Records {
  readCompressionFamilyProgress(): Map<string, { outcomes: Recorded[] }>;
  writeCompressionFamilyProgress(progress: Map<string, { outcomes: Recorded[] }>, source: unknown): void;
  readCompressionQuarantineProjection(a: boolean, b: boolean): Map<string, { outcomes: Recorded[] }>;
  captureCompressionBranch(): unknown;
}
const records = (strategy: ProbeStrategy): Records => strategy as unknown as Records;

/** Every recorded answer, in ladder progress and in quarantine records. */
function recorded(strategy: ProbeStrategy): Array<[string, string, string | undefined, string | undefined]> {
  return [...records(strategy).readCompressionFamilyProgress().values(), ...records(strategy).readCompressionQuarantineProjection(true, true).values()]
    .flatMap((entry) => entry.outcomes)
    .map((o) => [o.curveLabel, o.outcome, o.errorType, o.stopReason]);
}

async function ladder(steps: Step[], opts: { sourceOnly?: boolean; split?: boolean; fallbackModel?: string } = {}) {
  const calls: NormalizedRequest[] = [];
  const membrane = {
    complete: async (request: NormalizedRequest) => {
      const step = steps[Math.min(calls.length, steps.length - 1)]!;
      calls.push(structuredClone(request));
      if ('throw' in step) throw step.throw;
      return step;
    },
  } as never;
  const strategy = new ProbeStrategy({
    compressionModel: OWN, targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, quarantineAlarmIntervalMs: 0,
    compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: opts.sourceOnly ?? false,
    compressionSplitFallback: opts.split ?? false,
    ...(opts.fallbackModel ? { compressionFallbackModel: opts.fallbackModel } : {}),
  } as never);
  const manager = await ContextManager.open({ path: freshPath(), strategy, membrane });
  const context = (): StrategyContext => ({
    ...(manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext(),
    tools: [{ name: 'notes', description: 'notes', inputSchema: { type: 'object', properties: {} } }],
  });
  // An earlier span with its L1, so the canonical request carries a recall
  // pair that source-only-final's doesn't.
  const earlier = [0, 1].map((i) => manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`earlier-${i} ` + 'substantive '.repeat(12))]));
  strategy.seed({ id: 'L1-100', level: 1, content: 'authored L1-100', tokens: 20, sourceLevel: 0, sourceIds: earlier, sourceRange: { first: earlier[0]!, last: earlier[1]! }, created: 100 });
  const ids = [0, 1, 2, 3].map((i) => manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(12))]));
  const chunk: Chunk = { index: 7, startIndex: 2, endIndex: 6, messages: context().messageStore.getAll().filter((m) => ids.includes(m.id)), tokens: 100, compressed: false };
  let seen = 0;
  return {
    manager, strategy, chunk,
    /** Run the ladder, and say which rungs were asked this time. */
    async attempt(): Promise<string[]> {
      await strategy.run(chunk, context()).catch((error) => { if (error !== OUTAGE.throw) throw error; });
      const asked = calls.slice(seen).map(rungOf);
      seen = calls.length;
      return asked;
    },
    quarantined: () => strategy.getCompressionQuarantineStatus().count,
  };
}

const FULL = { sourceOnly: true, split: true };

describe('an answer that is not kept is recorded alike on the canonical rung and on source-only-final', () => {
  const cases = [
    { name: 'text with no stopReason', given: NO_STOP_REASON, as: ['provider_error', 'malformed_response', undefined] },
    { name: 'max_tokens with no content', given: EMPTY_TRUNCATED, as: ['unusable_empty', undefined, 'max_tokens'] },
  ] as const;
  for (const { name, given, as } of cases) {
    it(`the canonical request answers ${name}`, async () => {
      const alone = await ladder([given]);
      assert.deepEqual(await alone.attempt(), ['canonical']);
      assert.deepEqual(recorded(alone.strategy), [['canonical', ...as]]);
      assert.equal(alone.quarantined(), 1);
      assert.deepEqual(await alone.attempt(), [], 'quarantined: nothing more is sent');
      await alone.manager.close();

      // The rest of the ladder still follows: this is no rejected request.
      const full = await ladder([given, REFUSAL], FULL);
      assert.deepEqual(await full.attempt(), ['canonical', 'source-only', 'split', 'split']);
      assert.equal(full.quarantined(), 1);
      await full.manager.close();
    });

    it(`the canonical request is refused and source-only answers ${name}`, async () => {
      const fx = await ladder([REFUSAL, given], { sourceOnly: true });
      assert.deepEqual(await fx.attempt(), ['canonical', 'source-only']);
      assert.deepEqual(recorded(fx.strategy), [
        ['canonical', 'refusal', undefined, 'refusal'],
        ['source-only-final', ...as],
      ]);
      assert.equal(fx.quarantined(), 1);
      await fx.manager.close();
    });

    it(`the retries record ${name} the same way`, async () => {
      const noTools = await ladder([TOOL_CALL, given]);
      assert.deepEqual(await noTools.attempt(), ['canonical', 'no-tools']);
      assert.deepEqual(recorded(noTools.strategy), [
        ['canonical', 'unusable_empty', undefined, 'tool_use'],
        ['canonical-no-tools', ...as],
      ]);
      await noTools.manager.close();

      const toolless = await ladder([TOOL_CALL, TOOL_CALL, given]);
      assert.deepEqual(await toolless.attempt(), ['canonical', 'no-tools', 'toolless']);
      assert.deepEqual(recorded(toolless.strategy).at(-1), ['canonical-toolless', ...as]);
      await toolless.manager.close();

      const prose = await ladder([THOUGHT, given]);
      assert.deepEqual(await prose.attempt(), ['canonical', 'plain-prose']);
      assert.deepEqual(recorded(prose.strategy).at(-1), ['canonical-plain-prose', ...as]);
      assert.equal(prose.quarantined(), 1);
      await prose.manager.close();
    });
  }

  it('an end_turn answer of a malformed block alone is recorded the same way, and still gets the plain-prose retry', async () => {
    const as = ['provider_error', 'malformed_content_block', 'end_turn'] as const;
    const sourceOnly = await ladder([REFUSAL, MALFORMED_END_TURN], { sourceOnly: true });
    assert.deepEqual(await sourceOnly.attempt(), ['canonical', 'source-only']);
    assert.deepEqual(recorded(sourceOnly.strategy).at(-1), ['source-only-final', ...as]);
    await sourceOnly.manager.close();

    const canonical = await ladder([MALFORMED_END_TURN]);
    assert.deepEqual(await canonical.attempt(), ['canonical', 'plain-prose']);
    assert.deepEqual(recorded(canonical.strategy), [['canonical', ...as], ['canonical-plain-prose', ...as]]);
    assert.equal(canonical.quarantined(), 1);
    await canonical.manager.close();

    for (const [before, first] of [[[], ['canonical']], [[TOOL_CALL], ['canonical', 'no-tools']]] as const) {
      const resumed = await ladder([...before, MALFORMED_END_TURN, OUTAGE, ok('plain memory')]);
      assert.deepEqual(await resumed.attempt(), [...first, 'plain-prose']);
      assert.deepEqual(await resumed.attempt(), ['plain-prose']);
      assert.equal(resumed.chunk.compressed, true);
      await resumed.manager.close();
    }
  });

  it("the compression log's attempt lines say the same", async () => {
    const logPath = `${freshPath()}-trace.jsonl`;
    paths.push(logPath);
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
    try {
      // An end_turn answer's lines are settled only once its text is read.
      for (const given of [NO_STOP_REASON, MALFORMED_END_TURN]) {
        const fx = await ladder([given]);
        await fx.attempt();
        await fx.manager.close();
      }
      const attempts = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
        .filter((entry) => entry.event === 'compression:attempt')
        .map(({ metadata }) => [metadata.curveLabel, metadata.outcome, metadata.errorType]);
      assert.deepEqual(attempts, [
        ['canonical', 'provider_error', 'malformed_response'],
        ['canonical', 'provider_error', 'malformed_content_block'],
        ['canonical-plain-prose', 'provider_error', 'malformed_content_block'],
      ]);
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
    }
  });
});

describe('the ladder goes on as before', () => {
  it('a canonical refusal with malformed content still counts as a refusal for the fallback model', async () => {
    const fx = await ladder([MALFORMED_REFUSAL, REFUSAL, ok('memory by the other model')], { sourceOnly: true, fallbackModel: OTHER });
    assert.deepEqual(await fx.attempt(), ['canonical', 'source-only', 'fallback-model']);
    assert.equal(fx.chunk.compressed, true);
    assert.equal(fx.quarantined(), 0);
    await fx.manager.close();
  });

  it('a resumed ladder does not take a malformed canonical answer for a rejected request', async () => {
    const fx = await ladder([NO_STOP_REASON, OUTAGE, REFUSAL], FULL);
    assert.deepEqual(await fx.attempt(), ['canonical', 'source-only']);
    assert.deepEqual(await fx.attempt(), ['source-only', 'split', 'split'], 'a rejected canonical request would skip the split');
    assert.equal(fx.quarantined(), 1);
    await fx.manager.close();
  });

  for (const [rung, before, first] of [
    ['no-tools', [TOOL_CALL], ['canonical', 'no-tools']],
    ['toolless', [TOOL_CALL, TOOL_CALL], ['canonical', 'no-tools', 'toolless']],
  ] as const) {
    for (const [name, given] of [['truncated empty', EMPTY_TRUNCATED], ['malformed', NO_STOP_REASON]] as const) {
      it(`a resumed ladder goes on from a ${name} ${rung} answer to the rest of the ladder`, async () => {
        const fx = await ladder([...before, given, OUTAGE, REFUSAL], FULL);
        assert.deepEqual(await fx.attempt(), [...first, 'source-only']);
        assert.deepEqual(await fx.attempt(), ['source-only', 'split', 'split'], 'no plain prose, and the split still runs');
        assert.equal(fx.quarantined(), 1);
        await fx.manager.close();
      });
    }
  }

  it('a resumed ladder escalates from a no-tools retry that answered with a tool call alone', async () => {
    const fx = await ladder([TOOL_CALL, TOOL_CALL, OUTAGE, REFUSAL], FULL);
    assert.deepEqual(await fx.attempt(), ['canonical', 'no-tools', 'toolless']);
    assert.deepEqual(await fx.attempt(), ['toolless', 'source-only', 'split', 'split']);
    await fx.manager.close();
  });

  it('after a truncated empty canonical answer, a resumed ladder still records which later rung stripped to empty', async () => {
    const fx = await ladder([EMPTY_TRUNCATED, OUTAGE, REFUSAL, ...HALVES, REFUSAL], FULL);
    assert.deepEqual(await fx.attempt(), ['canonical', 'source-only']);
    assert.deepEqual(await fx.attempt(), ['source-only', 'split', 'split', 'plain-prose']);
    assert.ok(recorded(fx.strategy).some(([label, outcome]) => label === 'split-stitch' && outcome === 'unusable_empty'));
    assert.equal(fx.quarantined(), 1);
    await fx.manager.close();
  });

  it('progress written before resumes: an empty retry answer with no stopReason goes to plain prose', async () => {
    const fx = await ladder([TOOL_CALL, THOUGHT, OUTAGE, ok('plain memory')]);
    assert.deepEqual(await fx.attempt(), ['canonical', 'no-tools', 'plain-prose']);
    const progress = records(fx.strategy).readCompressionFamilyProgress();
    for (const entry of progress.values()) {
      for (const o of entry.outcomes) if (o.curveLabel === 'canonical-no-tools') delete o.stopReason;
    }
    records(fx.strategy).writeCompressionFamilyProgress(progress, records(fx.strategy).captureCompressionBranch());

    assert.deepEqual(await fx.attempt(), ['plain-prose']);
    assert.equal(fx.chunk.compressed, true);
    await fx.manager.close();
  });

  for (const stopReason of ['max_tokens', undefined]) {
    it(`progress written before resumes: incomplete, stopReason ${stopReason}`, async () => {
      const fx = await ladder([EMPTY_TRUNCATED, OUTAGE, REFUSAL], FULL);
      await fx.attempt();
      // The canonical record as earlier releases wrote it.
      const progress = records(fx.strategy).readCompressionFamilyProgress();
      for (const entry of progress.values()) {
        entry.outcomes = entry.outcomes.map((o) => ({
          curveLabel: o.curveLabel, requestHash: o.requestHash, outcome: 'incomplete', ...(stopReason ? { stopReason } : {}),
        }));
      }
      records(fx.strategy).writeCompressionFamilyProgress(progress, records(fx.strategy).captureCompressionBranch());

      assert.deepEqual(await fx.attempt(), ['source-only', 'split', 'split']);
      assert.deepEqual(recorded(fx.strategy)[0], ['canonical', 'incomplete', undefined, stopReason]);
      assert.equal(fx.quarantined(), 1);
      await fx.manager.close();
    });
  }
});
