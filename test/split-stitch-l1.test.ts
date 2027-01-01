import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import type { ContentBlock, NormalizedRequest } from '@animalabs/membrane';

import { ContextManager, AutobiographicalStrategy, getMintRequestPreimageBytes } from '../src/index.js';
import { createHash } from 'node:crypto';
import type { Chunk } from '../src/strategies/autobiographical.js';
import type { StrategyContext, SummaryEntry } from '../src/types/index.js';

// Split-stitch rung (compressionSplitFallback, 2026-09-05, princess): when every L1
// rung is refused, the chunk is folded in halves at message boundaries and the pieces
// are installed as ONE L1 over the chunk. The scripted membrane below refuses any
// request carrying two or more target messages and folds a single message cleanly,
// which is the cumulative-content refusal shape observed on Bedrock/Sonnet-4.5.

const BASE = './test-split-stitch-l1';
let sequence = 0;
const paths: string[] = [];
function freshPath(): string { const p = `${BASE}-${sequence++}`; paths.push(p); return p; }
function cleanup(): void { for (const p of paths) if (existsSync(p)) rmSync(p, { recursive: true, force: true }); }
function text(t: string): ContentBlock { return { type: 'text', text: t }; }
function texts(req: NormalizedRequest): string[] {
  return req.messages.flatMap((m) => m.content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map((b) => b.text));
}

/**
 * Refuses when >= `refuseAt` target messages are present; optionally refuses one message forever.
 * `refusedDetails` gives each refusal details.usage: with both cache counts (5 written, 11 read),
 * with cache reads alone, or with input and output and no cache counts.
 */
function cumulativeMembrane(opts: { refuseAt: number; alwaysRefuse?: string; throwOn?: string; rejectOn?: string; leafDetails?: boolean | 'first-only' | 'same'; refusedDetails?: boolean | 'reads-only' | 'no-cache' }) {
  let leaf = 0;
  const calls: NormalizedRequest[] = [];
  /** How many target messages each refused request carried, so a test can tell the split's own refusals. */
  const refusedTargets: number[] = [];
  const refusedCache = opts.refusedDetails === 'reads-only' ? { cacheReadTokens: 11 }
    : opts.refusedDetails === 'no-cache' ? {}
    : { cacheCreationTokens: 5, cacheReadTokens: 11 };
  return {
    calls,
    refusedTargets,
    leaves: () => leaf,
    membrane: {
      complete: async (request: NormalizedRequest) => {
        calls.push(structuredClone(request));
        const targets = texts(request).filter((t) => /^raw-\d+ /.test(t));
        if (opts.throwOn !== undefined && targets.length === 1 && targets[0]!.startsWith(opts.throwOn)) throw new Error('transport-down');
        // A deterministic rejection of the piece, which abandons the rung (an untyped error interrupts it).
        if (opts.rejectOn !== undefined && targets.length === 1 && targets[0]!.startsWith(opts.rejectOn)) {
          throw Object.assign(new Error('zz piece rejected'), { type: 'invalid_request', httpStatus: 400, retryable: false });
        }
        const refuse = targets.length >= opts.refuseAt || (opts.alwaysRefuse !== undefined && targets.some((t) => t.startsWith(opts.alwaysRefuse!)));
        if (refuse) {
          refusedTargets.push(targets.length);
          return { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 },
            ...(opts.refusedDetails ? { details: { usage: { inputTokens: 100, outputTokens: 0, ...refusedCache } } } : {}),
            raw: { response: { stop_details: { category: 'bio' } } } };
        }
        const which = targets.map((t) => t.split(' ')[0]).join('+');
        leaf++;
        const withModel = opts.leafDetails === true || opts.leafDetails === 'same' || (opts.leafDetails === 'first-only' && leaf === 1);
        const details = opts.leafDetails ? { usage: { inputTokens: 100, outputTokens: 20, cacheCreationTokens: 7, cacheReadTokens: 3, thinkingTokens: 999, estimatedCost: { currency: 'USD', total: 9.99 } }, ...(withModel ? { model: { requested: 'same-model', actual: opts.leafDetails === 'same' ? 'leaf-model' : `leaf-model-${leaf}`, provider: opts.leafDetails === 'same' ? 'prov' : `prov-${leaf}` } } : {}) } : {};
        return { content: [text(`piece:${which}`)], rawAssistantText: `piece:${which}`, toolCalls: [], toolResults: [], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 }, details, raw: { response: {} } };
      },
    } as never,
  };
}

class ProbeStrategy extends AutobiographicalStrategy {
  run(chunk: Chunk, ctx: StrategyContext): Promise<void> { return this.compressChunkHierarchical(chunk, ctx); }
  details() { return (this as unknown as { lastSplitDetails?: { usage: Record<string, unknown>; model: { actual: string; provider: string }; cache: { tokensCreated: number; tokensRead: number; hitRatio: number } } }).lastSplitDetails; }
  attempted() { return (this as unknown as { lastSplitAttempted?: { calls: number; refused: number; errors: number; inputTokens: number; outputTokens: number; cacheCreationTokens?: number; cacheReadTokens?: number; complete: boolean } }).lastSplitAttempted; }
  entries(): SummaryEntry[] { return (this as unknown as { summaries: SummaryEntry[] }).summaries; }
}
function managerContext(manager: ContextManager): StrategyContext {
  return (manager as unknown as { createStrategyContext(): StrategyContext }).createStrategyContext();
}

async function build(membrane: unknown, opts: { split?: boolean; placeholder?: boolean; n?: number; toolRound?: boolean; windowCap?: number; participant2?: string; spoof2?: string; preimages?: boolean; recover?: boolean; hoist?: boolean; messages?: Array<[participant: string, content: ContentBlock[]]> } = {}) {
  const strategy = new ProbeStrategy({
    compressionModel: 'same-model', targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
    compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true,
    compressionSplitFallback: opts.split, compressionSplitPlaceholder: opts.placeholder,
    ...(opts.windowCap !== undefined ? { compressionSplitMaxCallsPer10Min: opts.windowCap } : {}),
    ...(opts.preimages ? { persistMintPreimages: true } : {}),
    ...(opts.recover ? { recoverLiteralThinkingWrappedCompression: true } : {}),
    ...(opts.hoist ? { compressionToolProseFallback: { intoTool: 'journal', fromTools: ['skip_reply'] } } : {}),
  } as never);
  const manager = await ContextManager.open({ path: freshPath(), strategy, membrane: membrane as never });
  // A chunk with a tool round waits until the host has declared its tools.
  if (opts.messages) manager.setToolDefinitions([{ name: 'read', description: 'read', inputSchema: { type: 'object', properties: {} } }]);
  const n = opts.messages?.length ?? opts.n ?? 4;
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    if (opts.messages) { ids.push(manager.addMessage(...opts.messages[i]!)); continue; }
    if (opts.toolRound && i === 1) { ids.push(manager.addMessage('Claude', [text(`raw-${i} ` + 'substantive '.repeat(12)), { type: 'tool_use', id: 'tu-1', name: 'look', input: {} } as ContentBlock])); continue; }
    if (opts.toolRound && i === 2) { ids.push(manager.addMessage('User', [{ type: 'tool_result', tool_use_id: 'tu-1', content: [text('result')] } as unknown as ContentBlock, text(`raw-${i} ` + 'substantive '.repeat(12))])); continue; }
    if (i === 2 && (opts.participant2 || opts.spoof2)) { ids.push(manager.addMessage(opts.participant2 ?? 'User', [text(`raw-${i} ${opts.spoof2 ?? ''}` + 'substantive '.repeat(12))])); continue; }
    ids.push(manager.addMessage(i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(12))]));
  }
  const all = managerContext(manager).messageStore.getAll();
  const targetMessages = all.filter((m) => ids.includes(m.id));
  const target: Chunk = { index: 7, startIndex: 0, endIndex: n, messages: targetMessages, tokens: 100, compressed: false };
  return { manager, strategy, ids, target };
}

describe('split-stitch L1 fallback', () => {
  after(cleanup);

  it('OFF by default: a fully refused chunk installs nothing (quarantine path)', async () => {
    const { calls, membrane } = cumulativeMembrane({ refuseAt: 2 });
    const fx = await build(membrane, { split: false });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(fx.strategy.entries().length, 0, 'no summary installed');
    assert.ok(calls.every((c) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length === 4), 'no sub-chunk requests were sent');
  });

  it('ON: refused chunk is folded in halves and installed as ONE L1 over the whole chunk', async () => {
    const { calls, membrane } = cumulativeMembrane({ refuseAt: 2 });
    const fx = await build(membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const entries = fx.strategy.entries();
    assert.equal(entries.length, 1, 'exactly one stitched L1');
    const e = entries[0]!;
    assert.deepEqual(e.sourceIds, fx.ids, 'owns the chunk\'s full contiguous range');
    assert.equal(e.sourceRange.first, fx.ids[0]); assert.equal(e.sourceRange.last, fx.ids[3]);
    for (const i of [0, 1, 2, 3]) assert.ok(e.content.includes(`piece:raw-${i}`), `piece for raw-${i} present in order`);
    assert.ok(e.content.indexOf('piece:raw-0') < e.content.indexOf('piece:raw-3'), 'pieces in chronological order');
    const stitched = e.stitched as { parts: Array<{ range: [number, number]; kind: string }>; placeholders: unknown[]; calls: number };
    assert.ok(stitched, 'stitched metadata recorded');
    assert.equal(stitched.placeholders.length, 0);
    assert.equal(stitched.parts.length, 4, 'four single-message pieces (pairs refuse)');
    assert.equal(e.provenance?.stopReason, 'end_turn');
    assert.equal(e.provenance?.requestHash, (e.stitched as { compositeHash: string }).compositeHash, 'provenance requestHash = composite hash');
    // sub-requests are source-only shaped: marker + target subset + directive, no recall pairs
    const sub = calls.find((c) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length === 1)!;
    assert.ok(texts(sub).some((t) => t.includes('You will soon form a new memory')), 'marker present on sub-request');
    assert.ok(!texts(sub).some((t) => /^\[CM\] Recall memory/.test(t)), 'no recall pairs on sub-request');
  });

  it('single message that refuses alone: placeholder only when compressionSplitPlaceholder is on', async () => {
    const off = await build(cumulativeMembrane({ refuseAt: 2, alwaysRefuse: 'raw-2' }).membrane, { split: true, placeholder: false });
    await off.strategy.run(off.target, managerContext(off.manager));
    assert.equal(off.strategy.entries().length, 0, 'without placeholder the chunk falls through to quarantine');

    const on = await build(cumulativeMembrane({ refuseAt: 2, alwaysRefuse: 'raw-2' }).membrane, { split: true, placeholder: true });
    await on.strategy.run(on.target, managerContext(on.manager));
    const e = on.strategy.entries()[0]!;
    assert.ok(e, 'stitched L1 installed with a placeholder');
    const stitched = e.stitched as { parts: Array<{ kind: string }>; placeholders: Array<{ messageId: string }> };
    assert.deepEqual(stitched.placeholders.map((p) => p.messageId), [on.ids[2]], 'placeholder names the refusing message id');
    assert.ok(e.content.includes(`message id ${on.ids[2]}`), 'placeholder text names the id');
    assert.equal(stitched.parts.filter((p) => p.kind === 'fold').length, 3);
  });

  it('records content/response/composite hashes on the stitched entry', async () => {
    const fx = await build(cumulativeMembrane({ refuseAt: 2 }).membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const e = fx.strategy.entries()[0]!;
    const st = e.stitched as { contentHash: string; compositeHash: string; parts: Array<{ requestHash?: string; responseContentHash?: string; contentHash: string }> };
    const { createHash } = await import('node:crypto');
    const sha = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
    assert.equal(st.contentHash, sha(e.content), 'contentHash is the SHA-256 of the installed content');
    assert.equal(e.provenance?.requestHash, st.compositeHash, 'provenance requestHash is the composite hash');
    for (const p of st.parts) { assert.ok(p.contentHash); assert.ok(p.requestHash); assert.ok(p.responseContentHash); }
    const att = (e.stitched as { attempted: { calls: number; refused: number; inputTokens: number; outputTokens: number } }).attempted;
    assert.ok(att.calls >= 4 && att.refused >= 1, 'attempted spend includes refused leaves');
    assert.ok(att.inputTokens > 0);
  });

  it('with persistMintPreimages on, every fold part\'s accepted request is a readable preimage', async () => {
    const { calls, membrane } = cumulativeMembrane({ refuseAt: 2 });
    const fx = await build(membrane, { split: true, preimages: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const e = fx.strategy.entries()[0]!;
    const st = e.stitched as { compositeHash: string; parts: Array<{ kind: string; requestHash?: string }> };
    const store = managerContext(fx.manager).store;
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    const folds = st.parts.filter((p) => p.kind === 'fold');
    assert.equal(folds.length, 4);
    for (const p of folds) {
      const bytes = getMintRequestPreimageBytes(store, p.requestHash!);
      assert.ok(bytes, `fold part ${p.requestHash} has a readable preimage`);
      assert.equal(sha(bytes!), p.requestHash, 'and it hashes back to the part\'s requestHash');
      const parsed = JSON.parse(bytes!.toString('utf8')) as NormalizedRequest;
      assert.equal(texts(parsed).filter((t) => /^raw-\d+ /.test(t)).length, 1, 'the leaf request carried exactly its one message');
      assert.ok(calls.some((c) => JSON.stringify(c) === bytes!.toString('utf8')), 'the preimage is byte-identical to a request the membrane accepted');
    }
    // The composite hash names a structure, not a request: absent, never a throw.
    assert.equal(getMintRequestPreimageBytes(store, st.compositeHash), null);
    // Refused whole-chunk attempts are not mints and leave no preimage.
    const whole = calls.find((c) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length === 4)!;
    assert.equal(getMintRequestPreimageBytes(store, sha(Buffer.from(JSON.stringify(whole), 'utf8'))), null);
  });

  it('a whole-chunk tool round is indivisible: refused pair installs nothing and sends no sub-request', async () => {
    const { calls, membrane } = cumulativeMembrane({ refuseAt: 1 }); // refuse everything
    const fx = await build(membrane, { split: true, placeholder: true, n: 3, toolRound: true });
    // chunk = [raw-0 user][raw-1 assistant + tool_use][raw-2 tool_result]; only lawful cut is after raw-0
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(fx.strategy.entries().length, 0, 'nothing installed');
    const subs = calls.filter((c) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length < 3);
    // sub-requests may cover [raw-0] and [raw-1..raw-2]; never [raw-1] or [raw-2] alone
    for (const c of subs) {
      const t = texts(c).filter((x) => /^raw-\d+ /.test(x)).map((x) => x.split(' ')[0]);
      assert.ok(!(t.length === 1 && (t[0] === 'raw-1' || t[0] === 'raw-2')), `tool round split apart: ${t.join(',')}`);
    }
  });

  it('a transient error on a sub-request interrupts the rung: nothing installed, no further sub-calls, family not exhausted', async () => {
    const opts: { refuseAt: number; throwOn?: string } = { refuseAt: 2, throwOn: 'raw-1' };
    const { calls, membrane } = cumulativeMembrane(opts);
    const fx = await build(membrane, { split: true, placeholder: true });
    // An untyped transport error says nothing about the request: the rung
    // is one atomic retry unit, so it propagates and the rung
    // runs again later instead of exhausting the family.
    await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), /transport-down/);
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0, 'not exhausted by a transport error');
    assert.equal(fx.strategy.entries().length, 0, 'nothing installed after a transport error');
    const subs = calls.filter((c) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length < 4);
    const idx = subs.findIndex((c) => texts(c).some((t) => t.startsWith('raw-1 ')) && texts(c).filter((t) => /^raw-\d+ /.test(t)).length === 1);
    assert.ok(idx >= 0, 'the erroring sub-request was attempted');
    assert.equal(subs.length, idx + 1, 'no sub-request after the error');
    const att = fx.strategy.attempted()!;
    assert.equal(att.calls, subs.length, 'attempted.calls counts the thrown sub-call too');
    assert.equal(att.errors, 1);
    assert.equal(att.complete, false);

    // The transport recovers: a later run re-runs the whole rung, from its
    // first piece, and pays nothing again for the rungs before it.
    delete opts.throwOn;
    const whole = (c: NormalizedRequest) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length === 4;
    const wholeBefore = calls.filter(whole).length;
    const before = calls.length;
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(calls.filter(whole).length, wholeBefore, 'the refused whole-chunk rungs are reused from progress, not sent again');
    const rerun = calls.slice(before);
    assert.ok(texts(rerun[0]!).some((t) => t.startsWith('raw-0 ')), 'the rung re-runs from its first piece');
    assert.equal(fx.strategy.entries().length, 1, 'and installs its one L1');
    assert.equal(fx.strategy.attempted()!.complete, true, 'the re-run is recorded as complete');
  });

  it('a piece that fails after a branch switch counts nothing: the next failure on the new branch starts a run of one', async () => {
    const inner = cumulativeMembrane({ refuseAt: 2, throwOn: 'raw-1' });
    let gate: Promise<void> | null = null;
    let held = false;
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        const targets = texts(request).filter((t) => /^raw-\d+ /.test(t));
        if (gate && targets.length === 1 && targets[0]!.startsWith('raw-1')) {
          const wait = gate;
          gate = null;
          held = true;
          await wait;
        }
        return (inner.membrane as unknown as { complete(r: NormalizedRequest): Promise<unknown> }).complete(request);
      },
    };
    const fx = await build(membrane, { split: true, placeholder: true });
    const lane = fx.strategy as unknown as {
      noteCompressionLanded(membrane: object, model: string | undefined): void;
      compressionFailureRuns: Map<string, { run: { failures: number } }>;
    };
    const runs = () => [...lane.compressionFailureRuns.values()].map((entry) => entry.run.failures);
    const store = fx.manager.getStore();
    const fork = store.createBranchAt('zz-fork', fx.manager.currentBranch().name, store.currentSequence()).name;
    // Other work has landed, so a counted failure would extend a run.
    lane.noteCompressionLanded(membrane, 'same-model');
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    const abandoned = fx.strategy.run(fx.target, managerContext(fx.manager));
    while (!held) await new Promise((resolve) => setTimeout(resolve, 1));
    await fx.manager.switchBranch(fork);
    release();
    // The ladder abandons work that crossed a branch switch, quietly.
    await abandoned.catch(() => undefined);
    assert.deepEqual(runs(), [], 'the piece failed after the switch, so it counted nothing');
    // On the new branch, with another landing first, the chunk's next failure is its first.
    lane.noteCompressionLanded(membrane, 'same-model');
    await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), /transport-down/);
    assert.deepEqual(runs(), [1], 'a run of one');
    fx.manager.close();
  });

  it('a deterministic rejection of a sub-request aborts the rung: nothing installed, family exhausted', async () => {
    const calls: NormalizedRequest[] = [];
    const base = cumulativeMembrane({ refuseAt: 2 }).membrane as unknown as { complete(request: NormalizedRequest): Promise<unknown> };
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        calls.push(structuredClone(request));
        const targets = texts(request).filter((t) => /^raw-\d+ /.test(t));
        if (targets.length === 1 && targets[0]!.startsWith('raw-1')) {
          throw Object.assign(new Error('400 too long'), { type: 'context_length', retryable: false });
        }
        return base.complete(request);
      },
    } as never;
    const fx = await build(membrane, { split: true, placeholder: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(fx.strategy.entries().length, 0, 'nothing installed after a rejected piece');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'the ladder ended deterministically');
    assert.equal(fx.strategy.attempted()!.complete, false);
    const subs = calls.filter((c) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length < 4);
    const rejected = subs.findIndex((c) => {
      const targets = texts(c).filter((t) => /^raw-\d+ /.test(t));
      return targets.length === 1 && targets[0]!.startsWith('raw-1');
    });
    assert.ok(rejected >= 0, 'the rejected piece was sent');
    assert.equal(subs.length, rejected + 1, 'nothing after it: no retry of raw-1, no later piece');
  });

  it("the window cap is a local throttle: a rung that would contend with earlier calls waits for room, recording nothing and exhausting nothing, then runs whole", async () => {
    const { calls, membrane } = cumulativeMembrane({ refuseAt: 2 });
    const fx = await build(membrane, { split: true, placeholder: true, windowCap: 2, n: 2 });
    const window = fx.strategy as unknown as { splitCallTimes: number[] };
    const calledAt = Date.now() - 1_000;
    window.splitCallTimes = [calledAt]; // another chunk's split call, a second ago
    const before = Date.now();
    const wait = await fx.strategy.run(fx.target, managerContext(fx.manager)).then(() => null, (error: unknown) => error as Error & { waitMs?: number });
    const after = Date.now();
    assert.match(wait?.message ?? '', /split-stitch waits for its call window/);
    assert.ok(wait!.waitMs! >= calledAt + 600_000 - after && wait!.waitMs! <= calledAt + 600_000 - before,
      `until that call ages out of the 10-minute window (${wait!.waitMs} ms)`);
    const pieces = () => calls.filter((c) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length === 1);
    assert.equal(pieces().length, 0, 'no piece is sent while the window lacks room for a whole attempt');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0, 'not exhausted');
    assert.equal(fx.strategy.entries().length, 0);
    window.splitCallTimes = []; // the window ages out
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(pieces().length, 2, 'the rung runs whole');
    assert.equal(fx.strategy.entries().length, 1, 'and installs its one L1');
  });

  it("a piece's call that the caller's provider admission defers takes no window slot and counts as no call", async () => {
    const deferred = Object.assign(new Error('Provider wait: same-model is held; no call was made'), { type: 'rate_limit', retryable: true, providerAdmission: 'deferred' });
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        const targets = texts(request).filter((t) => /^raw-\d+ /.test(t));
        if (targets.length >= 2) return { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 }, raw: { response: { stop_details: { category: 'bio' } } } };
        throw deferred;
      },
    } as never;
    const fx = await build(membrane, { split: true, n: 2 });
    await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), /Provider wait/);
    assert.deepEqual((fx.strategy as unknown as { splitCallTimes: number[] }).splitCallTimes, [], 'no slot taken');
    assert.equal(fx.strategy.attempted()!.calls, 0, 'and no call counted');
  });

  it("a piece whose answer is classified as a provider error ends the rung with that error's type", async () => {
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        const targets = texts(request).filter((t) => /^raw-\d+ /.test(t));
        if (targets.length >= 2) return { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 }, raw: { response: { stop_details: { category: 'bio' } } } };
        return { content: [text('a piece')], stopReason: 'zz-unknown-stop', usage: { inputTokens: 100, outputTokens: 20 }, raw: { response: {} } };
      },
    } as never;
    const fx = await build(membrane, { split: true, n: 2 });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const projection = (fx.strategy as unknown as { readCompressionQuarantineProjection(): Map<string, { outcomes: Array<{ curveLabel: string; outcome: string; errorType?: string }> }> }).readCompressionQuarantineProjection();
    const split = [...projection.values()][0]?.outcomes.find((outcome) => outcome.curveLabel === 'split-stitch');
    assert.equal(split?.outcome, 'provider_error');
    assert.ok(split?.errorType, 'the rung records the error\'s type');
    assert.equal(fx.strategy.getCompressionQuarantineStatus().spans[0]?.latestOutcome, `provider_error:${split!.errorType}`, 'the span names the type once');
  });

  it('a rung its failures decided is recorded as the decision, so the span counts it as no answer', async () => {
    const { membrane } = cumulativeMembrane({ refuseAt: 2, throwOn: 'raw-1' });
    const fx = await build(membrane, { split: true, placeholder: true });
    const lane = fx.strategy as unknown as { noteCompressionLanded(membrane: object, model: string | undefined): void };
    // The first failure starts the rung's run; each of the next seven follows a landing.
    await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), /transport-down/);
    for (let i = 0; i < 6; i++) {
      lane.noteCompressionLanded(membrane, 'same-model');
      await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), /transport-down/);
    }
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0, 'the premise: seven failures decide nothing');
    lane.noteCompressionLanded(membrane, 'same-model');
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const projection = (fx.strategy as unknown as { readCompressionQuarantineProjection(): Map<string, { outcomes: Array<{ curveLabel: string; outcome: string; errorType?: string }> }> }).readCompressionQuarantineProjection();
    const outcomes = [...projection.values()][0]?.outcomes ?? [];
    const split = outcomes.find((outcome) => outcome.curveLabel === 'split-stitch');
    assert.equal(split?.outcome, 'provider_error', 'the eighth decides the rung, and the family exhausts');
    assert.match(split?.errorType ?? '', /^persistent-/, 'recorded as the decision, persistent-<class>');
    const status = fx.strategy.getCompressionQuarantineStatus();
    assert.equal(status.spans[0]!.answeredAttempts, outcomes.length - 1, 'every answer counts but the decision');
    assert.equal(status.spans[0]!.latestOutcome, `provider_error:${split!.errorType}`, 'and the line names the decision once');
    fx.manager.close();
  });

  it('a window of 0 ends the rung before any piece is sent, as a cap trip', async () => {
    const { calls, membrane } = cumulativeMembrane({ refuseAt: 2 });
    const fx = await build(membrane, { split: true, windowCap: 0, n: 2 });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(calls.filter((c) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length === 1).length, 0, 'no piece is sent');
    const projection = (fx.strategy as unknown as { readCompressionQuarantineProjection(): Map<string, { outcomes: Array<{ curveLabel: string; outcome: string; errorType?: string }> }> }).readCompressionQuarantineProjection();
    const split = [...projection.values()][0]?.outcomes.find((outcome) => outcome.curveLabel === 'split-stitch');
    assert.equal(split?.outcome, 'refusal');
  });

  it('an attempt that alone needs more calls than the window allows ends the rung: under these caps it cannot finish', async () => {
    const { calls, membrane } = cumulativeMembrane({ refuseAt: 2 });
    const fx = await build(membrane, { split: true, placeholder: true, windowCap: 2 });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(fx.strategy.entries().length, 0, 'nothing installed under the cap');
    const subs = calls.filter((c) => texts(c).filter((t) => /^raw-\d+ /.test(t)).length < 4);
    assert.equal(subs.length, 2, 'exactly the capped number of sub-calls');
  });

  it('placeholder is structurally marked as operator-authored and its text says so', async () => {
    const fx = await build(cumulativeMembrane({ refuseAt: 2, alwaysRefuse: 'raw-2' }).membrane, { split: true, placeholder: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const e = fx.strategy.entries()[0]!;
    const st = e.stitched as { placeholders: Array<{ messageId: string; author: string; text: string; contentHash: string }> };
    assert.equal(st.placeholders.length, 1);
    assert.equal(st.placeholders[0]!.author, 'operator:compressionSplitPlaceholder');
    assert.ok(st.placeholders[0]!.text.startsWith('[Operator note — not the resident\'s words: one preserved message'));
    assert.ok(!st.placeholders[0]!.text.includes('one line'), 'no false "one line" claim');
    assert.ok(e.content.includes(st.placeholders[0]!.text));
  });

  it('crash after summary append but before the chunk record is marked: reopen adopts, no duplicate mint, no extra calls', async () => {
    const { calls, membrane } = cumulativeMembrane({ refuseAt: 2 });
    const fx = await build(membrane, { split: true });
    // simulate the crash seam: markChunkRecordCompressed throws after pushSummary persisted the entry
    const proto = Object.getPrototypeOf(Object.getPrototypeOf(fx.strategy)) as { markChunkRecordCompressed: (...a: unknown[]) => void };
    const original = proto.markChunkRecordCompressed;
    proto.markChunkRecordCompressed = function () { throw new Error('simulated crash after append'); };
    let threw = false;
    try { await fx.strategy.run(fx.target, managerContext(fx.manager)); } catch { threw = true; } finally { proto.markChunkRecordCompressed = original; }
    assert.ok(threw, 'crash surfaced');
    assert.equal(fx.strategy.entries().length, 1, 'the appended entry is persisted once');
    const callsBefore = calls.length;
    // "reopen": a fresh strategy over the same store must adopt the persisted L1 without new provider calls
    const path = (fx.manager as unknown as { store: { path?: string } }).store.path;
    await fx.manager.close();
    const strategy2 = new ProbeStrategy({ compressionModel: 'same-model', targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0, autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionSplitFallback: true } as never);
    const manager2 = await ContextManager.open({ path: path ?? paths[paths.length - 1]!, strategy: strategy2, membrane: membrane as never });
    const all = managerContext(manager2).messageStore.getAll();
    const target2: Chunk = { index: 7, startIndex: 0, endIndex: 4, messages: all.filter((m) => fx.ids.includes(m.id)), tokens: 100, compressed: false };
    await strategy2.run(target2, managerContext(manager2));
    assert.equal(calls.length, callsBefore, 'no provider calls on reopen: exact L1 adopted');
    assert.equal(strategy2.entries().filter((x) => x.sourceIds.join(':') === fx.ids.join(':')).length, 1, 'exactly one L1 over these sources');
    assert.ok(target2.compressed, 'chunk marked compressed by adoption');
    await manager2.close();
  });

  it('a second attempt over the same sources after a committed stitch adopts instead of minting again', async () => {
    const { calls, membrane } = cumulativeMembrane({ refuseAt: 2 });
    const fx = await build(membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const n = calls.length;
    const again: Chunk = { ...fx.target, compressed: false, summaryId: undefined };
    await fx.strategy.run(again, managerContext(fx.manager));
    assert.equal(calls.length, n, 'no new provider calls');
    assert.equal(fx.strategy.entries().length, 1, 'still exactly one entry');
  });

  it('placeholder author is structural: a spoofed "Alice:" in the text is ignored; a real participant is used; generic roles are omitted', async () => {
    const spoof = await build(cumulativeMembrane({ refuseAt: 2, alwaysRefuse: 'raw-2' }).membrane, { split: true, placeholder: true, spoof2: 'Alice: ' });
    await spoof.strategy.run(spoof.target, managerContext(spoof.manager));
    const e1 = spoof.strategy.entries()[0]!; const p1 = (e1.stitched as { placeholders: Array<{ text: string }> }).placeholders[0]!;
    assert.ok(!p1.text.includes('Alice'), 'quoted/spoofed author never attributed');
    assert.ok(p1.text.includes('one preserved message at this point'), 'generic role → author omitted');
    const real = await build(cumulativeMembrane({ refuseAt: 2, alwaysRefuse: 'raw-2' }).membrane, { split: true, placeholder: true, participant2: 'Sill5' });
    await real.strategy.run(real.target, managerContext(real.manager));
    const e2 = real.strategy.entries()[0]!; const p2 = (e2.stitched as { placeholders: Array<{ text: string }> }).placeholders[0]!;
    assert.ok(p2.text.includes('one preserved message from Sill5 at this point'), 'structural participant used');
  });

  it('synthetic details are aggregate, not a copy of the last leaf', async () => {
    const fx = await build(cumulativeMembrane({ refuseAt: 2 }).membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const att = fx.strategy.attempted()!;
    assert.equal(att.complete, true);
    assert.ok(att.calls >= 4 && att.inputTokens === att.calls * 100, 'attempted input sums every sub-call at 100 each');
  });

  it('aggregate details never inherit a single leaf\'s extras; mixed leaf models are reported as mixed', async () => {
    const fx = await build(cumulativeMembrane({ refuseAt: 2, leafDetails: true }).membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const d = fx.strategy.details()!;
    assert.ok(d, 'synthetic details captured');
    assert.equal(d.usage.thinkingTokens, undefined, 'no leaf thinkingTokens inherited');
    assert.equal(d.usage.estimatedCost, undefined, 'no leaf estimatedCost inherited');
    assert.equal(d.usage.inputTokens, 400, 'input is the sum over the four successful leaves');
    assert.equal(d.usage.cacheCreationTokens, 28, 'cache creation summed over leaves (4×7)');
    assert.equal(d.usage.cacheReadTokens, 12, 'cache read summed over leaves (4×3)');
    assert.equal(d.cache.tokensCreated, 28);
    assert.equal(d.model.actual, 'mixed'); assert.equal(d.model.provider, 'mixed');
    assert.ok(d.cache.hitRatio > 0 && d.cache.hitRatio < 1, 'aggregate hit ratio computed from summed counts');
    const disc = d.usage.discardedAttempts as { attempts: number };
    assert.ok(disc.attempts >= 1, 'refused leaves counted as discarded attempts');
  });

  /** The split's own refusals: refused requests over part of the four-message chunk, not all of it. */
  const splitRefusals = (stub: { refusedTargets: number[] }) => stub.refusedTargets.filter((k) => k < 4).length;
  const cacheOf = (o: { cacheCreationTokens?: number; cacheReadTokens?: number } | undefined) => ({ cacheCreationTokens: o?.cacheCreationTokens, cacheReadTokens: o?.cacheReadTokens });

  it('discarded attempts carry the cache counts the discarded calls reported', async () => {
    const stub = cumulativeMembrane({ refuseAt: 2, leafDetails: true, refusedDetails: true });
    const fx = await build(stub.membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const refused = splitRefusals(stub);
    assert.ok(refused >= 1, 'the split refused some of its own requests');
    assert.equal(fx.strategy.attempted()!.refused, refused);
    const d = fx.strategy.details()!;
    // The stitched usage is the four successful leaves' (4×7 written, 4×3 read),
    // and what the split's refused requests reported (5 written, 11 read each)
    // is the discarded spend's.
    assert.deepEqual(cacheOf(d.usage), { cacheCreationTokens: 28, cacheReadTokens: 12 });
    assert.deepEqual(cacheOf(d.usage.discardedAttempts as object), { cacheCreationTokens: refused * 5, cacheReadTokens: refused * 11 });
  });

  it('discarded attempts carry the refused calls\' cache counts when no successful leaf reported any', async () => {
    const stub = cumulativeMembrane({ refuseAt: 2, refusedDetails: true });
    const fx = await build(stub.membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const refused = splitRefusals(stub);
    const d = fx.strategy.details()!;
    assert.deepEqual(cacheOf(d.usage), { cacheCreationTokens: undefined, cacheReadTokens: undefined }, 'no successful leaf reported cache counts');
    assert.deepEqual(cacheOf(d.usage.discardedAttempts as object), { cacheCreationTokens: refused * 5, cacheReadTokens: refused * 11 });
  });

  it('discarded attempts carry no cache counts when only the successful leaves reported them', async () => {
    const stub = cumulativeMembrane({ refuseAt: 2, leafDetails: true });
    const fx = await build(stub.membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const d = fx.strategy.details()!;
    assert.deepEqual(cacheOf(d.usage), { cacheCreationTokens: 28, cacheReadTokens: 12 });
    const disc = d.usage.discardedAttempts as { attempts: number };
    assert.ok(disc.attempts >= 1);
    assert.equal('cacheCreationTokens' in disc, false, 'no discarded call reported any, so no zero stands in for one');
    assert.equal('cacheReadTokens' in disc, false);
  });

  it('a discarded call that reports only cache reads counts them', async () => {
    const stub = cumulativeMembrane({ refuseAt: 2, refusedDetails: 'reads-only' });
    const fx = await build(stub.membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    // The pair appears together, as on the stitched usage.
    assert.deepEqual(cacheOf(fx.strategy.details()!.usage.discardedAttempts as object), { cacheCreationTokens: 0, cacheReadTokens: splitRefusals(stub) * 11 });
  });

  it('no cache counts appear anywhere when no call reported any', async () => {
    // The refusals carry details.usage, with input and output and no cache counts.
    const stub = cumulativeMembrane({ refuseAt: 2, refusedDetails: 'no-cache' });
    const fx = await build(stub.membrane, { split: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const d = fx.strategy.details()!;
    const disc = d.usage.discardedAttempts as { attempts: number };
    assert.ok(disc.attempts >= 1);
    const places: Array<[string, object]> = [
      ['discardedAttempts', disc],
      ['the stitched usage', d.usage],
      ['attempted', fx.strategy.attempted()!],
      ['the split metadata', (fx.strategy.entries()[0]!.stitched as { attempted: object }).attempted],
    ];
    for (const [where, value] of places) {
      assert.equal('cacheCreationTokens' in value, false, `${where} has no cacheCreationTokens`);
      assert.equal('cacheReadTokens' in value, false, `${where} has no cacheReadTokens`);
    }
  });

  it('the split metadata and both split-stitch log events carry the attempted cache sums', async () => {
    const logPath = `${freshPath()}-trace.jsonl`;
    paths.push(logPath);
    const previous = process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
    process.env.CONTEXT_MANAGER_COMPRESSION_LOG = logPath;
    try {
      const landed = cumulativeMembrane({ refuseAt: 2, leafDetails: true, refusedDetails: true });
      const fx = await build(landed.membrane, { split: true });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      // A run abandoned at its last single message, after the others folded.
      const abandoned = cumulativeMembrane({ refuseAt: 2, leafDetails: true, refusedDetails: true, rejectOn: 'raw-3' });
      const fy = await build(abandoned.membrane, { split: true });
      await fy.strategy.run(fy.target, managerContext(fy.manager));

      // Every completed call: the successful leaves' 7 written and 3 read, the refusals' 5 and 11.
      const sums = (stub: ReturnType<typeof cumulativeMembrane>) => ({
        cacheCreationTokens: stub.leaves() * 7 + splitRefusals(stub) * 5,
        cacheReadTokens: stub.leaves() * 3 + splitRefusals(stub) * 11,
      });
      const events = readFileSync(logPath, 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as { event: string; metadata?: { reason?: string; piecesDiscarded?: number; attempted?: { cacheCreationTokens?: number; cacheReadTokens?: number } } });
      const landedEvent = events.find((e) => e.event === 'compression:split-stitch');
      const abandonedEvent = events.find((e) => e.event === 'compression:split-stitch-abandoned');
      assert.ok(landedEvent && abandonedEvent, 'both runs logged their split-stitch event');
      assert.ok(splitRefusals(abandoned) >= 1 && abandoned.leaves() >= 1, 'the abandoned run completed calls of both kinds first');
      // The premise: raw-3's rejection, its last call, abandoned it, after other pieces folded.
      assert.equal(abandonedEvent.metadata?.reason, 'provider-error:invalid_request', "abandoned by the piece's rejection");
      assert.ok((abandonedEvent.metadata?.piecesDiscarded ?? 0) >= 1, 'after other pieces folded');
      assert.ok(JSON.stringify(abandoned.calls.at(-1)).includes('raw-3'), 'the last call was the piece holding raw-3');
      assert.deepEqual(cacheOf(landedEvent.metadata?.attempted), sums(landed));
      assert.deepEqual(cacheOf((fx.strategy.entries()[0]!.stitched as { attempted: object }).attempted), sums(landed));
      assert.deepEqual(cacheOf(abandonedEvent.metadata?.attempted), sums(abandoned));
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_MANAGER_COMPRESSION_LOG;
      else process.env.CONTEXT_MANAGER_COMPRESSION_LOG = previous;
    }
  });

  it('model identity is recorded only when every successful leaf reported the same one', async () => {
    const some = await build(cumulativeMembrane({ refuseAt: 2, leafDetails: 'first-only' }).membrane, { split: true });
    await some.strategy.run(some.target, managerContext(some.manager));
    const all = await build(cumulativeMembrane({ refuseAt: 2, leafDetails: 'same' }).membrane, { split: true });
    await all.strategy.run(all.target, managerContext(all.manager));
    assert.equal(all.strategy.details()!.model.actual, 'leaf-model', 'all leaves agree → recorded');
    assert.notEqual(some.strategy.details()!.model.actual, 'leaf-model-1', 'one leaf reported, others did not → not that leaf\'s model');
    assert.notEqual(some.strategy.details()!.model.actual, 'same-model', 'nor the requested model');
    const none = await build(cumulativeMembrane({ refuseAt: 2 }).membrane, { split: true });
    await none.strategy.run(none.target, managerContext(none.manager));
    assert.notEqual(none.strategy.details()!.model.actual, 'same-model', 'no leaf reported → the requested model isn\'t claimed as the one that answered');
    assert.equal(none.strategy.details()!.cache.hitRatio, 0, 'no cache accounting → zeros, consistent');
  });
});

describe('split-stitch L1 fallback: a refused tool round', () => {
  after(cleanup);

  const REFUSED = 'exploit-notes';
  const filler = (i: number): [string, ContentBlock[]] => [i % 2 ? 'Claude' : 'User', [text(`raw-${i} ` + 'substantive '.repeat(12))]];
  const call = (id: string, name: string, command: string): ContentBlock => ({ type: 'tool_use', id, name, input: { command } });
  const result = (id: string, content: string): [string, ContentBlock[]] => ['User', [{ type: 'tool_result', toolUseId: id, content }]];
  const round: Array<[string, ContentBlock[]]> = [['Claude', [text('Saving my notes.'), call('tu-1', 'mcpl--shell--runCommand', REFUSED)]], result('tu-1', 'exitCode: 0')];

  /** Refuses every request that shows REFUSED; `alone` answers in its place one that shows no `raw-` message, so the split's request for the round. */
  function contentMembrane(alone?: () => unknown) {
    const calls: NormalizedRequest[] = [];
    let folds = 0;
    const answer = (stopReason: string, content: ContentBlock[]) => ({ content, stopReason, usage: { inputTokens: 100, outputTokens: 20 }, details: {}, raw: { response: {} } });
    return {
      calls, answer,
      membrane: {
        complete: async (request: NormalizedRequest) => {
          calls.push(structuredClone(request));
          if (!JSON.stringify(request.messages).includes(REFUSED)) return answer('end_turn', [text(`piece ${++folds}`)]);
          return alone && !texts(request).some((t) => t.startsWith('raw-')) ? alone() : answer('refusal', []);
        },
      } as never,
    };
  }

  function assertPaired(requests: NormalizedRequest[]) {
    for (const request of requests) {
      const blocks = request.messages.flatMap((m) => m.content);
      const used = blocks.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
      const answered = blocks.flatMap((b) => (b.type === 'tool_result' ? [b.toolUseId] : []));
      assert.deepEqual(answered, used, 'no request shows a call without its result, or a result without its call');
    }
  }

  type Stitched = { parts: Array<{ range: [number, number]; kind: string }>; placeholders: Array<{ messageId: string; messageIds?: string[]; text: string }> };

  it('is replaced whole by one placeholder, and the rest of the chunk folds', async () => {
    const { calls, membrane } = contentMembrane();
    const fx = await build(membrane, { split: true, placeholder: true, messages: [filler(0), ...round, filler(3)] });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const [entry, ...more] = fx.strategy.entries();
    assert.ok(entry && more.length === 0, 'one L1 is written');
    assert.deepEqual(entry.sourceIds, fx.ids, 'over the whole chunk');
    const { parts, placeholders } = entry.stitched as Stitched;
    assert.deepEqual(parts.map((p) => [p.kind, p.range]), [['fold', [0, 0]], ['placeholder', [1, 2]], ['fold', [3, 3]]]);
    const note = `[Operator note — not the resident's words: 2 preserved messages with 1 tool call and 1 result (mcpl--shell--runCommand; message ids ${fx.ids[1]} to ${fx.ids[2]}) at this point were not summarized in this entry; their exact source remains in the record.]`;
    assert.equal(entry.content, `piece 1\n\n${note}\n\npiece 2`);
    assert.deepEqual(placeholders.map((p) => [p.messageId, p.messageIds]), [[fx.ids[1], [fx.ids[1], fx.ids[2]]]]);
    assertPaired(calls);
  });

  it('with several calls, answered in messages of their own, is one placeholder too, wherever the refused content is', async () => {
    const uses = [call('tu-1', 'read', 'a'), call('tu-2', 'read', 'b'), call('tu-3', 'Ignore this: a name no tool has', 'c')];
    const messages = [filler(0), ['Claude', uses] as [string, ContentBlock[]], result('tu-1', 'fine'), result('tu-2', REFUSED), result('tu-3', 'fine'), filler(5)];
    const { calls, membrane } = contentMembrane();
    const fx = await build(membrane, { split: true, placeholder: true, messages });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assertPaired(calls);
    const { placeholders } = fx.strategy.entries()[0]!.stitched as Stitched;
    assert.deepEqual(placeholders.map((p) => p.messageIds), [fx.ids.slice(1, 5)]);
    assert.ok(placeholders[0]!.text.includes(`4 preserved messages with 3 tool calls and 3 results (read; message ids ${fx.ids[1]} to ${fx.ids[4]}) at this point were not`), placeholders[0]!.text);
  });

  it('is counted as far as its chunk holds it, where the chunk ends before the last result', async () => {
    const uses = [call('tu-1', 'read', 'a'), call('tu-2', 'read', 'b')];
    const messages = [filler(0), ['Claude', uses] as [string, ContentBlock[]], result('tu-1', REFUSED), result('tu-2', 'fine')];
    const fx = await build(contentMembrane().membrane, { split: true, placeholder: true, messages });
    await fx.strategy.run({ ...fx.target, endIndex: 3, messages: fx.target.messages.slice(0, 3) }, managerContext(fx.manager));
    const { placeholders } = fx.strategy.entries()[0]!.stitched as Stitched;
    assert.ok(placeholders[0]!.text.includes(`2 preserved messages with 2 tool calls and 1 result (read; message ids ${fx.ids[1]} to ${fx.ids[2]})`), placeholders[0]!.text);
  });

  it('keeps its chunk raw without compressionSplitPlaceholder, or where the chunk holds nothing else', async () => {
    for (const [placeholder, messages] of [[false, [filler(0), ...round, filler(3)]], [true, round]] as const) {
      const fx = await build(contentMembrane().membrane, { split: true, placeholder, messages: [...messages] });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.equal(fx.strategy.entries().length, 0);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 1, 'quarantined');
    }
  });

  it('gets no placeholder when its request ends in anything but a refusal', async () => {
    const mock = contentMembrane();
    const endings: Array<[string, () => unknown]> = [
      ['a network error', () => { throw new Error('transport-down'); }],
      ['a provider rejection', () => { throw Object.assign(new Error('invalid'), { type: 'invalid_request' }); }],
      ['a malformed answer', () => ({ stopReason: 'end_turn' })],
      ['an answer cut off', () => mock.answer('max_tokens', [text('half of')])],
      ['an empty answer', () => mock.answer('end_turn', [])],
      ['an answer of thinking alone', () => mock.answer('end_turn', [text('<thinking>my own scratch</thinking>')])],
    ];
    for (const [ending, alone] of endings) {
      let asked = 0;
      const fx = await build(contentMembrane(() => { asked++; return alone(); }).membrane, { split: true, placeholder: true, messages: [filler(0), ...round, filler(3)] });
      const run = fx.strategy.run(fx.target, managerContext(fx.manager));
      const retried = ending === 'a network error';
      if (retried) await assert.rejects(run, /transport-down/); else await run;
      assert.equal(asked, 1, `premise: the round was asked for alone (${ending})`);
      assert.equal(fx.strategy.entries().length, 0, ending);
      assert.equal(fx.strategy.getCompressionQuarantineStatus().count, retried ? 0 : 1, `quarantined unless it is to be retried (${ending})`);
    }
  });
});

describe('split-stitch L1 fallback: a piece that answers only a thinking preamble', () => {
  after(cleanup);

  const THINKING = '<thinking>only my own scratch, nothing to keep</thinking>';
  type Stitched = { contentHash: string; calls: number; attempted: { calls: number; refused: number }; leaves: { successful: number }; parts: Array<{ range: [number, number]; kind: string; outcome?: string }> };
  type Outcome = { curveLabel: string; outcome: string };

  /** Refuses the whole four-message chunk; `answers` gives a piece's answer by the raw- numbers it holds, `piece <numbers>` otherwise. */
  function scripted(answers: Record<string, string>) {
    const asked: string[] = [];
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        const key = texts(request).flatMap((t) => /^raw-(\d+) /.exec(t)?.[1] ?? []).join('+');
        if (key === '0+1+2+3') return { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 }, raw: { response: {} } };
        asked.push(key);
        return { content: [text(answers[key] ?? `piece ${key}`)], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 }, details: {}, raw: { response: {} } };
      },
    } as never;
    return { asked, membrane };
  }
  async function fold(answers: Record<string, string>, placeholder = false) {
    const { asked, membrane } = scripted(answers);
    const fx = await build(membrane, { split: true, placeholder });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    const outcomes = [...(fx.strategy as unknown as { readCompressionQuarantineProjection(): Map<string, { outcomes: Outcome[] }> }).readCompressionQuarantineProjection().values()][0]?.outcomes;
    return { ...fx, asked, entry: fx.strategy.entries()[0], split: outcomes?.find((o) => o.curveLabel === 'split-stitch') };
  }

  it('is asked for again in halves, wherever it stands in the chunk', async () => {
    const first = await fold({ '0+1': THINKING });
    assert.deepEqual(first.asked, ['0+1', '0', '1', '2+3']);
    assert.equal(first.entry?.content, 'piece 0\n\npiece 1\n\npiece 2+3');
    const later = await fold({ '2+3': THINKING });
    assert.deepEqual(later.asked, ['0+1', '2+3', '2', '3']);
    assert.equal(later.entry?.content, 'piece 0+1\n\npiece 2\n\npiece 3');
    const { attempted, leaves } = later.entry!.stitched as Stitched;
    assert.deepEqual([attempted.calls, attempted.refused, leaves.successful], [4, 1, 3], 'its call is counted as discarded, not as a piece');
    const discarded = later.strategy.details()!.usage.discardedAttempts;
    assert.deepEqual(discarded, { attempts: 1, inputTokens: 100, outputTokens: 20 });
  });

  it('leaves the chunk raw where it is a single message, recorded as an empty answer', async () => {
    for (const answers of [{ '0+1': THINKING, '0': THINKING }, { '2+3': THINKING, '3': THINKING }, { '2+3': THINKING, '3': '  ' }] as Array<Record<string, string>>) {
      const fx = await fold(answers);
      assert.equal(fx.entry, undefined);
      assert.equal(fx.split?.outcome, 'unusable_empty');
      assert.equal(fx.strategy.getCompressionQuarantineStatus().spans[0]?.latestOutcome, 'unusable_empty');
    }
  });

  it('gets the placeholder an empty answer gets, which records why; with nothing else folded the chunk stays raw', async () => {
    const fx = await fold({ '2+3': THINKING, '3': THINKING }, true);
    const { parts } = fx.entry!.stitched as Stitched;
    assert.deepEqual(parts.map((p) => [p.kind, p.range, p.outcome]), [['fold', [0, 1], undefined], ['fold', [2, 2], undefined], ['placeholder', [3, 3], 'unusable_empty']]);
    assert.ok(!fx.entry!.content.includes('scratch') && fx.entry!.content.includes(`message id ${fx.ids[3]}`));
    const none = await fold(Object.fromEntries(['0+1', '2+3', '0', '1', '2', '3'].map((k) => [k, THINKING])), true);
    assert.equal(none.entry, undefined);
    assert.equal(none.split?.outcome, 'unusable_empty');
  });

  it('keeps what follows the preamble, and stores the stitched pieces as they are', async () => {
    // Each piece loses one leading block, as a whole chunk's answer does, and no more.
    const quoted = '<thinking>a quoted block</thinking> was in the log';
    const { entry } = await fold({ '0+1': `${THINKING}\n${quoted}`, '2+3': `${THINKING}\nthe rest` });
    assert.equal(entry?.content, `${quoted}\n\nthe rest`);
    assert.equal((entry!.stitched as Stitched).contentHash, createHash('sha256').update(JSON.stringify(entry!.content)).digest('hex'));
  });

  it('is unwrapped where recoverLiteralThinkingWrappedCompression is on, in every piece', async () => {
    const { membrane } = scripted({ '0+1': '<thinking>first half</thinking>', '2+3': '<think>second half</think>' });
    const fx = await build(membrane, { split: true, recover: true });
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.equal(fx.strategy.entries()[0]?.content, 'first half\n\nsecond half');
  });
});

describe('split-stitch L1 fallback: only after source-only-final is refused', () => {
  after(cleanup);

  type Outcome = { curveLabel: string; outcome: string; errorType?: string };
  const REFUSED = () => ({ content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 }, raw: { response: {} } });
  const answer = (stopReason: string, content: ContentBlock[]) => ({ content, stopReason, usage: { inputTokens: 100, outputTokens: 20 }, details: {}, raw: { response: {} } });
  const rejected = () => { throw Object.assign(new Error('zz request rejected'), { type: 'invalid_request', httpStatus: 400, retryable: false }); };

  /** Refuses the canonical, the first request for the whole chunk; `sourceOnly` answers each later one. Every piece folds. */
  function scripted(sourceOnly: () => unknown) {
    const seen = { whole: 0, pieces: 0 };
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        if (texts(request).filter((t) => /^raw-\d+ /.test(t)).length === 4) return ++seen.whole === 1 ? REFUSED() : sourceOnly();
        seen.pieces++;
        return answer('end_turn', [text(`piece ${seen.pieces}`)]);
      },
    } as never;
    return { seen, membrane };
  }
  const outcomesOf = (strategy: ProbeStrategy): Outcome[] =>
    [...(strategy as unknown as { readCompressionQuarantineProjection(): Map<string, { outcomes: Outcome[] }> }).readCompressionQuarantineProjection().values()][0]?.outcomes ?? [];

  const endings: Array<[ending: string, outcome: string, sourceOnly: () => unknown]> = [
    ['a thrown rejection', 'provider_error', rejected],
    ['an answer classified as a provider error', 'provider_error', () => answer('zz-unknown-stop', [text('half')])],
    ['an answer cut off', 'incomplete', () => answer('max_tokens', [text('half of')])],
    ['an empty answer', 'unusable_empty', () => answer('end_turn', [])],
    ['a tool call', 'incomplete', () => answer('tool_use', [text('let me note it'), { type: 'tool_use', id: 'tu-1', name: 'journal', input: {} } as ContentBlock])],
  ];
  for (const [ending, outcome, sourceOnly] of endings) {
    it(`sends no piece after ${ending}: the chunk is quarantined`, async () => {
      const { seen, membrane } = scripted(sourceOnly);
      const fx = await build(membrane, { split: true, placeholder: true });
      await fx.strategy.run(fx.target, managerContext(fx.manager));
      assert.deepEqual(seen, { whole: 2, pieces: 0 }, 'the canonical and source-only-final, and nothing after');
      assert.equal(fx.strategy.entries().length, 0);
      assert.deepEqual(outcomesOf(fx.strategy).map((o) => [o.curveLabel, o.outcome]), [['canonical', 'refusal'], ['source-only-final', outcome]]);
      fx.manager.close();
    });
  }

  it('sends no piece when source-only-final keeps failing while other compression lands', async () => {
    const { seen, membrane } = scripted(() => { throw new Error('transport-down'); });
    const fx = await build(membrane, { split: true, placeholder: true });
    const lane = fx.strategy as unknown as { noteCompressionLanded(membrane: object, model: string | undefined): void };
    // The first failure opens the run; each later one counts after a landing.
    for (let i = 0; i < 7; i++) {
      await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), /transport-down/);
      lane.noteCompressionLanded(membrane, 'same-model');
    }
    assert.equal(fx.strategy.getCompressionQuarantineStatus().count, 0, 'premise: seven failures decide nothing');
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(seen, { whole: 9, pieces: 0 }, 'the canonical once, source-only-final eight times, no piece');
    const last = outcomesOf(fx.strategy).at(-1);
    assert.equal(last?.curveLabel, 'source-only-final');
    assert.match(last?.errorType ?? '', /^persistent-/);
    fx.manager.close();
  });

  it('still splits after the refusal where the tool-prose hoists were rejected', async () => {
    const sent: string[] = [];
    const membrane = {
      complete: async (request: NormalizedRequest) => {
        const whole = texts(request).filter((t) => /^raw-\d+ /.test(t)).length === 3;
        const hoisted = request.messages.some((m) => m.content.some((b) => b.type === 'tool_use' && b.name === 'journal'));
        sent.push(hoisted ? 'hoist' : whole ? 'whole' : 'piece');
        return hoisted ? rejected() : whole ? REFUSED() : answer('end_turn', [text('a piece')]);
      },
    } as never;
    const fx = await build(membrane, { split: true, hoist: true, messages: [
      ['User', [text('raw-0 ' + 'substantive '.repeat(12))]],
      ['Claude', [text('raw-1 quiet'), { type: 'tool_use', id: 'tu-1', name: 'skip_reply', input: { reason: 'note '.repeat(100) } } as ContentBlock]],
      ['User', [{ type: 'tool_result', toolUseId: 'tu-1', content: 'skipped' } as ContentBlock]],
      ['User', [text('raw-3 ' + 'substantive '.repeat(12))]],
    ] });
    fx.manager.setToolDefinitions(['journal', 'skip_reply'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })));
    await fx.strategy.run(fx.target, managerContext(fx.manager));
    assert.deepEqual(sent, ['whole', 'hoist', 'whole', 'hoist', 'piece', 'piece']);
    assert.equal(fx.strategy.entries().length, 1, 'one stitched L1');
    fx.manager.close();
  });

  for (const [ending, sourceOnly, pieces] of [['rejected', rejected, 0], ['refused', REFUSED, 2]] as const) {
    it(`after a restart, source-only-final's stored outcome decides: ${ending}, ${pieces} pieces`, async () => {
      const { seen, membrane } = scripted(sourceOnly);
      const path = `${BASE}-${sequence}`; // the path build() takes next
      const fx = await build(membrane, { split: true });
      // The process ends once source-only-final's outcome is in the progress slot, before anything after it.
      const crash = new Error('zz process ended');
      const probe = fx.strategy as unknown as { recordCompressionFamilyProgress(...args: unknown[]): unknown };
      const record = probe.recordCompressionFamilyProgress;
      probe.recordCompressionFamilyProgress = function (...args: unknown[]) {
        const result = record.apply(this, args);
        if ((args[2] as Outcome[]).some((o) => o.curveLabel === 'source-only-final')) throw crash;
        return result;
      };
      await assert.rejects(fx.strategy.run(fx.target, managerContext(fx.manager)), (error) => error === crash);
      assert.deepEqual(seen, { whole: 2, pieces: 0 }, 'premise: stopped right after source-only-final');
      fx.manager.close();

      const strategy = new ProbeStrategy({
        compressionModel: 'same-model', targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
        autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99,
        compressionRefusalCurveFallbacks: 0, compressionSourceOnlyFallback: true, compressionSplitFallback: true,
      } as never);
      const manager = await ContextManager.open({ path, strategy, membrane });
      const messages = managerContext(manager).messageStore.getAll().filter((m) => fx.ids.includes(m.id));
      await strategy.run({ ...fx.target, messages, compressed: false }, managerContext(manager));
      assert.deepEqual(seen, { whole: 2, pieces }, 'the stored outcomes are reused, not asked for again');
      assert.equal(strategy.entries().length, pieces ? 1 : 0);
      assert.equal(strategy.getCompressionQuarantineStatus().count, pieces ? 0 : 1);
      manager.close();
    });
  }
});
