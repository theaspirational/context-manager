import { NativeFormatter, type ContentBlock } from '@animalabs/membrane';
import type { JsStore } from '@animalabs/chronicle';
import type {
  ContextEntry,
  ContextLogView,
  DerivationManifest,
  MessageId,
  MessageStoreView,
  ReadinessState,
  RenderedSummaryInfo,
  SelectOptions,
  StoredMessage,
  StrategyContext,
  TokenBudget,
} from '../types/index.js';
import { OverBudgetError } from '../adaptive/picker.js';
import { observeStoreBranch, type StoreBranchGeneration } from '../branch-generation.js';
import { describeThrown } from '../describe-thrown.js';
import { withoutRawForms } from '../raw-forms.js';
import { roomUnderRequestLimit } from '../request-limit.js';
import { registerStateIfAbsent } from '../state-registration.js';
import { holdsSystemChange } from '../system-changes.js';
import {
  COMPACTION_CHARS_PER_TOKEN,
  CompactionAborted,
  buildDeterministicSummary,
  checkCompactionInstructions,
  compactTranscript,
  droppedSummary,
  knownContextTokens,
  toolResultText,
  toolSafeBoundaries,
} from '../compaction-chain.js';
import { capContent } from './message-cap.js';
import { WindowedPassthroughStrategy, type WindowedPassthroughOptions } from './windowed-passthrough.js';

/** Which step of the fallback chain produced a compaction (see CompactingStrategy). */
export type CompactionMethod = 'pruned' | 'summarized' | 'chunked' | 'deterministic' | 'dropped';

/** One compaction, as persisted in the strategy's Chronicle slot. */
export interface CompactionRecord {
  id: string;
  /** The summary rendered from now on: everything before `anchor`. Empty for 'pruned'. */
  summary: string;
  /** Where the window starts after this compaction. */
  anchor: { sequence: number; ordinal: number | null; messageId: MessageId | null };
  method: CompactionMethod;
  tokensBefore: number;
  tokensAfter: number;
  /** The model that wrote the summary; null when none did. */
  model: string | null;
  /** Epoch milliseconds. */
  at: number;
  /** The summarizer input's reduction level (0-4), for a model summary. */
  level?: number;
  /** Calls made for a chunked summary. */
  chunks?: number;
}

export interface CompactingOptions extends WindowedPassthroughOptions {
  /** Model that writes summaries. Unset: no model call is made, and compaction
   *  goes straight to the deterministic summary (the strategy context does
   *  not expose the agent's model). */
  compressionModel?: string;
  /** A summarizer with a larger window, tried for the whole span in one call
   *  before the span is cut into chunks (see compactTranscript). */
  largeWindowModel?: string;
  /** Tried once when the summarizers fail for a reason other than the
   *  request not fitting a window. */
  fallbackModel?: string;
  /** Room kept free under the budget: compaction is due once the priced
   *  window passes budget − reserveTokens (default 16384, at most half the budget). */
  reserveTokens?: number;
  /** Recent tokens kept verbatim after the cut (default 20000, at most half the trigger level). */
  keepRecentTokens?: number;
  /** Start compaction early, at this fraction of the budget (default 0.8; 1 = only at the threshold). */
  backgroundFraction?: number;
  /** Output cap of a summary call (default 4000, at most half the summarizer window). */
  summaryMaxTokens?: number;
  toolResultClipChars?: number;
  perMessageClipChars?: number;
  /**
   * Character cap of a summary built without a model. Default: the size of a
   * model summary (summaryMaxTokens x 4), at most 10% of the budget, at least 2000.
   */
  deterministicSummaryMaxChars?: number;
  /** Consecutive compactions that leave the window above the threshold before compaction pauses until a new message arrives (default 2). */
  maxIneffectiveCompactions?: number;
  /** How long checkReadiness reports a running compaction, and select at the hard limit waits for it (default 120000). */
  readinessTimeoutMs?: number;
  /** The usable input budget the triggers measure against. Default: the last committed compile's maxTokens − reserveForResponse. */
  budgetTokens?: number;
  /** The summarizer's context window. Default: membrane's known limit for the model, else the agent's budget (maxTokens). */
  summarizerContextTokens?: number;
  /** Build a model-free summary when every model attempt failed (default true); false drops the span with a marker. */
  deterministicFallback?: boolean;
  /** Participant of the summary answer (default 'Claude'). */
  summaryParticipant?: string;
  /** The Context Manager's question before the summary (default 'What do you remember from before?'). */
  summaryContextLabel?: string;
  /** Prompt overrides: `summary` must hold {transcript} once; `update` {transcript} and {previous} once each. */
  instructions?: { summary?: string; update?: string };
  /** Chronicle state id of the compaction records. Default `${namespace}/compaction:state`. */
  compactionStateId?: string;
}


export { COMPACTION_DROPPED_MARKER, redactSecrets } from '../compaction-chain.js';

/** The default cap of a summary built without a model is at most this share of the budget. */
const DETERMINISTIC_BUDGET_FRACTION = 0.1;
const DETERMINISTIC_MIN_CHARS = 2000;
/** Records kept in the slot (the current summary's record is always kept). */
const MAX_RECORDS = 32;
const STATE_FORMAT = 1;

const HUGE_BUDGET: TokenBudget = { maxTokens: Number.MAX_SAFE_INTEGER, reserveForResponse: 0 };

interface Resolved {
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundFraction: number;
  summaryMaxTokens: number;
  toolResultClipChars: number;
  perMessageClipChars: number;
  deterministicSummaryMaxChars: number | undefined;
  maxIneffectiveCompactions: number;
  readinessTimeoutMs: number;
  deterministicFallback: boolean;
  summaryParticipant: string;
  summaryContextLabel: string;
  instructions: { summary?: string; update?: string } | undefined;
}

/** The window as the next compile would send it, priced. */
interface PricedWindow {
  messages: StoredMessage[];
  /** Position of the first message at or after the anchor. */
  start: number;
  /** Tokens by message position, for the messages the window sends. */
  price: Map<number, number>;
  /** Window plus the summary pair. */
  total: number;
}

interface Levels { budget: number; threshold: number; trigger: number; keep: number }

/**
 * Coding-agent compaction: a {@link WindowedPassthroughStrategy} whose anchor
 * jumps are summarized instead of dropped silently. Once the priced window
 * nears the budget, the older part of the window is replaced by ONE summary,
 * rendered as a Context Manager question and the summary as its answer ahead
 * of the raw messages from the anchor on, and a recent tail of about
 * `keepRecentTokens` stays verbatim. Between compactions the summary pair and
 * the window's prefix are byte-stable, so the provider's prompt cache holds.
 * Re-compaction updates the previous summary with only the new span.
 *
 * A compaction always finishes. Its steps, each run only when the one before
 * did not succeed (the record's `method` names the one that did):
 *  1. prune old tool results to stubs when that alone is enough ('pruned');
 *  2. summarize in one call ('summarized'), with the compression model or
 *     `largeWindowModel`, whichever fits the span with the least reduction;
 *  3. only when neither fits: summarize in chunks of whole exchanges, each
 *     folded into the running summary, with the larger window ('chunked');
 *  4. after a context-length rejection, rebuild at 85/70/50/35% of the
 *     rejected size;
 *  5. after any other failure, try `fallbackModel` once;
 *  6. a deterministic summary built without a model ('deterministic');
 *  7. drop the span with a marker ('dropped'), as the windowed strategy's
 *     anchor jump does.
 *
 * Compaction runs in tick(), and in the background from a compile that finds
 * the window past the trigger. While one runs, checkReadiness() reports not
 * ready for at most `readinessTimeoutMs`; a compile that wouldn't fit
 * meanwhile is refused with {@link OverBudgetError} (clearedBy
 * 'compression'), and once that time has passed it drops the span instead
 * (step 7), so the agent never stalls.
 */
export class CompactingStrategy extends WindowedPassthroughStrategy {
  override readonly name: string = 'compacting';
  override readonly renderedForms: ReadonlyArray<'raw' | 'summary' | 'omitted'> = ['raw', 'summary', 'omitted'];

  private readonly opts: Resolved;
  private readonly compressionModel?: string;
  private readonly fallbackModel?: string;
  private readonly largeWindowModel?: string;
  private readonly budgetTokens?: number;
  private readonly summarizerContextTokens?: number;
  private readonly compactionStateIdOverride?: string;
  private readonly formatter = new NativeFormatter();

  private jsStore: JsStore | null = null;
  private compactionStateId: string | null = null;
  /** The newest strategy context (initialize / tick): its membrane and window. */
  private ctx: StrategyContext | null = null;
  /** Usable input budget (maxTokens − reserveForResponse) and whole window (maxTokens) of the last committed compile. */
  private lastBudget: number | undefined;
  private lastWindowTokens: number | undefined;

  private records: CompactionRecord[] = [];
  /** Messages whose tool results render as stubs (step 1). */
  private pruned = new Set<MessageId>();
  /** Message ids before the window at the last select, which the summary covers. */
  private covered: MessageId[] = [];

  private inflight: Promise<void> | null = null;
  private inflightSince = 0;
  private generation = 0;
  private readonly callsOut = new Set<AbortController>();
  /** The priced window of the last committed select, before it ran. */
  private lastPricedTotal = 0;
  private ineffectiveStreak = 0;
  /** Newest message id when compaction paused (anti-thrash); undefined while not paused. */
  private pausedAt: MessageId | null | undefined;
  private noModelReported = false;

  constructor(options: CompactingOptions = {}) {
    super(options);
    const num = (name: keyof CompactingOptions, fallback: number, min = 1): number => {
      const value = options[name] ?? fallback;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
        throw new Error(`CompactingStrategy: ${name} must be a finite number of at least ${min}, got ${String(value)}`);
      }
      return value;
    };
    const backgroundFraction = options.backgroundFraction ?? 0.8;
    if (!(backgroundFraction > 0 && backgroundFraction <= 1)) {
      throw new Error(`CompactingStrategy: backgroundFraction must be in (0, 1], got ${backgroundFraction}`);
    }
    checkCompactionInstructions(options.instructions, 'CompactingStrategy');
    this.opts = {
      reserveTokens: num('reserveTokens', 16384, 0),
      keepRecentTokens: num('keepRecentTokens', 20000),
      backgroundFraction,
      summaryMaxTokens: num('summaryMaxTokens', 4000),
      toolResultClipChars: num('toolResultClipChars', 2000),
      perMessageClipChars: num('perMessageClipChars', 6000),
      deterministicSummaryMaxChars: options.deterministicSummaryMaxChars === undefined ? undefined : num('deterministicSummaryMaxChars', 8000, 200),
      maxIneffectiveCompactions: num('maxIneffectiveCompactions', 2),
      readinessTimeoutMs: num('readinessTimeoutMs', 120_000, 0),
      deterministicFallback: options.deterministicFallback !== false,
      summaryParticipant: options.summaryParticipant ?? 'Claude',
      summaryContextLabel: options.summaryContextLabel ?? 'What do you remember from before?',
      instructions: options.instructions,
    };
    this.compressionModel = options.compressionModel;
    this.fallbackModel = options.fallbackModel;
    this.largeWindowModel = options.largeWindowModel;
    if (options.budgetTokens !== undefined) this.budgetTokens = num('budgetTokens', 0);
    if (options.summarizerContextTokens !== undefined) this.summarizerContextTokens = num('summarizerContextTokens', 0);
    this.compactionStateIdOverride = options.compactionStateId;
  }

  // --------------------------------------------------------------------------
  // Lifecycle and persisted state
  // --------------------------------------------------------------------------

  override async initialize(ctx: StrategyContext): Promise<void> {
    this.endGeneration();
    this.ctx = ctx;
    this.jsStore = ctx.store;
    this.compactionStateId = this.compactionStateIdOverride ?? `${ctx.namespace}/compaction:state`;
    registerStateIfAbsent(ctx.store, { id: this.compactionStateId, strategy: 'snapshot' });
    await super.initialize(ctx); // loads the branch state, ours included (loadBranchState)
  }

  /** Cancels the summary calls out; a compaction running then commits nothing. */
  detach(): void {
    this.endGeneration();
  }

  private endGeneration(): void {
    this.generation++;
    for (const call of this.callsOut) call.abort();
    this.inflight = null;
  }

  protected override loadBranchState(): void {
    super.loadBranchState();
    this.records = [];
    this.pruned = new Set();
    this.covered = [];
    this.ineffectiveStreak = 0;
    this.pausedAt = undefined;
    if (!this.jsStore || !this.compactionStateId) return;
    const raw = this.jsStore.getStateJson(this.compactionStateId) as { v?: unknown; records?: unknown; pruned?: unknown } | null;
    if (!raw || typeof raw !== 'object') return;
    if (raw.v !== STATE_FORMAT) {
      this.diag.warn(`[compaction] state slot format ${JSON.stringify(raw.v)} is not ${STATE_FORMAT}; starting without a summary`);
      return;
    }
    if (Array.isArray(raw.records)) {
      this.records = raw.records.filter((r): r is CompactionRecord =>
        !!r && typeof r === 'object' && typeof (r as CompactionRecord).summary === 'string' && typeof (r as CompactionRecord).id === 'string');
    }
    if (Array.isArray(raw.pruned)) this.pruned = new Set(raw.pruned.filter((id): id is string => typeof id === 'string'));
  }

  private persistState(): void {
    if (!this.jsStore || !this.compactionStateId) return;
    const current = this.currentRecord();
    let records = this.records.slice(-MAX_RECORDS);
    if (current && !records.includes(current)) records = [current, ...records.slice(1)];
    this.records = records;
    this.jsStore.setStateJson(this.compactionStateId, { v: STATE_FORMAT, records, pruned: [...this.pruned] });
  }

  override derivationManifest(namespace: string): DerivationManifest {
    const manifest = super.derivationManifest(namespace);
    return { ...manifest, stateIds: [...manifest.stateIds, this.compactionStateIdOverride ?? `${namespace}/compaction:state`] };
  }

  /** Every compaction this branch remembers, oldest first. */
  getCompactionRecords(): readonly CompactionRecord[] {
    this.syncToBranch();
    return [...this.records];
  }

  /** The summary rendered ahead of the window, if any. */
  getSummary(): string | undefined {
    this.syncToBranch();
    return this.currentRecord()?.summary;
  }

  private currentRecord(): CompactionRecord | undefined {
    for (let i = this.records.length - 1; i >= 0; i--) if (this.records[i]!.method !== 'pruned') return this.records[i];
    return undefined;
  }

  // --------------------------------------------------------------------------
  // Triggers
  // --------------------------------------------------------------------------

  override checkReadiness(): ReadinessState {
    const remaining = this.inflightSince + this.opts.readinessTimeoutMs - Date.now();
    if (!this.inflight || remaining <= 0) return { ready: true };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, remaining);
      timer.unref?.();
    });
    return {
      ready: false,
      pendingWork: Promise.race([this.inflight, timeout]).finally(() => clearTimeout(timer)),
      description: 'compacting the older part of the conversation',
    };
  }

  async tick(ctx: StrategyContext): Promise<void> {
    this.ctx = ctx;
    const running = this.inflight ?? this.startCompactionIfDue(ctx.messageStore, ctx.contextLog);
    if (running) await running;
  }

  /** Start a compaction when the window is past the trigger and none is running. Never throws. */
  private startCompactionIfDue(store: MessageStoreView, log: ContextLogView, priced?: PricedWindow): Promise<void> | null {
    if (this.inflight) return this.inflight;
    try {
      const budget = this.budgetTokens ?? this.lastBudget;
      if (budget === undefined || !this.jsStore) return null;
      const window = priced ?? this.priceWindow(store, log);
      const newest = window.messages.at(-1)?.id ?? null;
      if (this.pausedAt !== undefined) {
        if (this.pausedAt === newest) return null;
        this.pausedAt = undefined; // a new message arrived: one more try
      }
      const levels = this.levels(budget);
      if (window.total <= levels.trigger) return null;
      const generation = this.generation;
      const run = this.runCompaction(store, log, window, levels, generation)
        .catch((err) => this.diag.warn(`[compaction] compaction failed: ${describeThrown(err)}`))
        .finally(() => { if (this.inflight === run) this.inflight = null; });
      this.inflightSince = Date.now();
      this.inflight = run;
      return run;
    } catch (err) {
      this.diag.warn(`[compaction] could not assess the window: ${describeThrown(err)}`);
      return null;
    }
  }

  private levels(budget: number): Levels {
    const threshold = budget - Math.min(this.opts.reserveTokens, budget / 2);
    const trigger = Math.min(threshold, this.opts.backgroundFraction * budget);
    return { budget, threshold, trigger, keep: Math.min(this.opts.keepRecentTokens, trigger / 2) };
  }

  // --------------------------------------------------------------------------
  // Selection
  // --------------------------------------------------------------------------

  override select(store: MessageStoreView, log: ContextLogView, budget: TokenBudget, opts?: SelectOptions): ContextEntry[] {
    this.syncToBranch();
    const dry = opts?.dryRun === true;
    let pair = this.summaryPair(store);
    if (!dry) {
      this.lastBudget = budget.maxTokens - budget.reserveForResponse;
      this.lastWindowTokens = budget.maxTokens;
      const priced = this.priceWindow(store, log);
      this.lastPricedTotal = priced.total;
      const room = roomUnderRequestLimit(store, budget.reserveForResponse, budget.maxTokens - budget.reserveForResponse, opts);
      this.startCompactionIfDue(store, log, priced);
      if (priced.total > room && this.inflight && Date.now() < this.inflightSince + this.opts.readinessTimeoutMs) {
        throw new OverBudgetError({
          budget: room,
          actual: priced.total,
          stage: 'Compaction: the window waits for a compaction in progress',
          clearedBy: ['compression'],
          diagnostics: {
            headTokens: pair?.tokens ?? 0, tailTokens: priced.total - (pair?.tokens ?? 0),
            middleTokens: 0, middleChunkCount: 0, deepestLevel: 0,
          },
        });
      }
    }
    const before = dry ? '' : this.anchorKey();
    const entries = super.select(
      store, log, { ...budget, maxTokens: budget.maxTokens - (pair?.tokens ?? 0) }, opts,
    );
    const messages = store.getAll();
    const start = this.windowStart(messages);
    if (!dry && this.anchorKey() !== before) {
      // Step 7 at the hard limit: the windowed strategy jumped the anchor.
      this.recordDropped(store, messages, start, entries);
      pair = this.summaryPair(store);
    }
    this.covered = messages.slice(0, start).filter((m) => !holdsSystemChange(m.content)).map((m) => m.id);
    if (!pair) return entries;
    if (dry) for (const entry of pair.entries) entry.cacheMarker = false;
    return [...pair.entries, ...entries];
  }

  describeRenderedSummaries(ids: readonly string[]): ReadonlyMap<string, RenderedSummaryInfo> {
    const out = new Map<string, RenderedSummaryInfo>();
    const record = this.currentRecord();
    if (record && ids.includes(record.id)) {
      const method = record.method === 'summarized' || record.method === 'chunked' ? 'summarizer' : 'harness';
      out.set(record.id, { level: 1, leaves: [...this.covered], method });
    }
    return out;
  }

  /** Stubs the tool results of pruned messages, then caps as the windowed strategy does. */
  protected override cappedContent(msg: StoredMessage): ContentBlock[] {
    if (!this.pruned.has(msg.id)) return super.cappedContent(msg);
    const stubbed = stubToolResults(msg.content);
    return stubbed === msg.content ? super.cappedContent(msg) : super.cappedContent({ ...msg, content: stubbed });
  }

  /** The question/answer pair ahead of the window, with its price. */
  private summaryPair(store: MessageStoreView): { entries: ContextEntry[]; tokens: number } | null {
    const record = this.currentRecord();
    const text = record?.summary.trim();
    if (!record || !text) return null;
    const refs = [{ id: record.id, level: 1 }];
    const question: ContentBlock[] = [{ type: 'text', text: this.opts.summaryContextLabel }];
    const answer = capContent([{ type: 'text', text }], this.maxMessageTokens ?? 0, (c) => this.estimate(store, c));
    return {
      tokens: this.estimate(store, question) + this.estimate(store, answer),
      entries: [
        { index: 0, participant: 'Context Manager', content: question, sourceRelation: 'derived', summaries: refs },
        {
          index: 1, participant: this.opts.summaryParticipant, content: answer, sourceRelation: 'derived',
          summaries: refs, cacheLayoutKey: record.id, cacheMarker: true,
        },
      ],
    };
  }

  /** The window from the anchor, shaped and priced as a compile would send it, plus the summary pair. */
  private priceWindow(store: MessageStoreView, log: ContextLogView): PricedWindow {
    const messages = store.getAll();
    const entries = super.select(store, log, HUGE_BUDGET, { dryRun: true });
    const price = new Map<number, number>();
    let total = this.summaryPair(store)?.tokens ?? 0;
    for (const entry of entries) {
      const msg = messages[entry.index];
      const tokens = msg && entry.content === msg.content ? store.estimateTokens(msg) : this.estimate(store, entry.content);
      price.set(entry.index, tokens);
      total += tokens;
    }
    return { messages, start: this.windowStart(messages), price, total };
  }

  private estimate(store: MessageStoreView, content: ContentBlock[]): number {
    return store.estimateTokens({ content } as unknown as StoredMessage);
  }

  private anchorKey(): string {
    return `${this.getAnchor()}:${this.getAnchorOrdinal() ?? ''}`;
  }

  private recordDropped(store: MessageStoreView, messages: readonly StoredMessage[], start: number, entries: ContextEntry[]): void {
    const first = messages[start];
    const tokensBefore = this.lastPricedTotal;
    const tokensAfter = entries.reduce((sum, entry) => sum + this.estimate(store, entry.content), 0);
    try {
      this.records.push({
        id: newRecordId(),
        summary: droppedSummary(this.currentRecord()?.summary),
        anchor: { sequence: this.getAnchor(), ordinal: this.getAnchorOrdinal() ?? null, messageId: first?.id ?? null },
        method: 'dropped',
        tokensBefore,
        tokensAfter,
        model: null,
        at: Date.now(),
      });
      this.persistState();
      this.diag.warn('[compaction] the window outgrew the budget before a compaction finished; earlier messages were left out');
    } catch (err) {
      this.diag.warn(`[compaction] could not record the dropped span: ${describeThrown(err)}`);
    }
  }

  // --------------------------------------------------------------------------
  // Compaction
  // --------------------------------------------------------------------------

  private async runCompaction(
    store: MessageStoreView, log: ContextLogView, window: PricedWindow, levels: Levels, generation: number,
  ): Promise<void> {
    const branch = observeStoreBranch(this.jsStore!);
    let keep = levels.keep;
    let effective = false;
    for (let pass = 0; pass < 2 && !effective; pass++) {
      if (pass > 0) {
        keep = Math.floor(keep / 2); // guard: still above the threshold, so keep less, once
        window = this.priceWindow(store, log);
      }
      const committed = await this.compactOnce(store, window, keep, levels, generation, branch);
      if (!this.isCurrent(generation, branch)) return;
      if (committed === null) break; // nothing to cut, or superseded
      effective = this.priceWindow(store, log).total <= levels.threshold;
    }
    if (effective) {
      this.ineffectiveStreak = 0;
      return;
    }
    this.ineffectiveStreak++;
    if (this.ineffectiveStreak >= this.opts.maxIneffectiveCompactions) {
      this.pausedAt = store.getAll().at(-1)?.id ?? null;
      this.diag.warn(
        `[compaction] ${this.ineffectiveStreak} compactions in a row left the window above ${Math.round(levels.threshold)} tokens; ` +
          'compaction pauses until a new message arrives (maxMessageTokens caps an oversized newest message)',
      );
    }
  }

  private isCurrent(generation: number, branch: StoreBranchGeneration): boolean {
    if (generation !== this.generation || !this.jsStore) return false;
    const now = observeStoreBranch(this.jsStore);
    return now.name === branch.name && now.generation === branch.generation;
  }

  /** One cut, through the fallback chain. Returns the method committed, or null when nothing was. */
  private async compactOnce(
    store: MessageStoreView, window: PricedWindow, keep: number, levels: Levels,
    generation: number, branch: StoreBranchGeneration,
  ): Promise<CompactionMethod | null> {
    const cut = this.findCut(window, keep);
    if (cut === null) return null;
    const anchorBefore = this.anchorKey();
    const span = window.messages.slice(window.start, cut).filter((m) => !holdsSystemChange(m.content));
    let keptTokens = 0;
    for (const [i, tokens] of window.price) if (i >= cut) keptTokens += tokens;

    // Step 1: stub old tool results; enough on its own when it gets the window under the trigger.
    let saved = 0;
    const toPrune = span.filter((m) => !this.pruned.has(m.id) && stubToolResults(m.content) !== m.content);
    for (const m of toPrune) {
      const at = window.messages.indexOf(m);
      const stub = this.estimate(store, stubToolResults(m.content));
      saved += Math.max(0, Math.min(window.price.get(at) ?? 0, store.estimateTokens(m)) - stub);
    }
    if (toPrune.length > 0 && window.total - saved <= levels.trigger) {
      const [previousRecords, previousPruned] = [this.records, this.pruned];
      this.pruned = new Set([...this.pruned, ...toPrune.map((m) => m.id)]);
      this.records = [...this.records, {
        id: newRecordId(), summary: '', method: 'pruned', model: null, at: Date.now(),
        anchor: { sequence: this.getAnchor(), ordinal: this.getAnchorOrdinal() ?? null, messageId: window.messages[window.start]?.id ?? null },
        tokensBefore: window.total, tokensAfter: window.total - saved,
      }];
      try {
        this.persistState();
      } catch (err) {
        [this.records, this.pruned] = [previousRecords, previousPruned];
        this.diag.warn(`[compaction] could not persist pruned tool results: ${describeThrown(err)}`);
        return null;
      }
      return 'pruned';
    }

    // Steps 2-7: the compaction chain (model, shrink, fallback model, then without a model).
    const previous = this.currentRecord()?.summary;
    const primary = this.compressionModel;
    const membrane = this.ctx?.membrane;
    if ((!primary || !membrane) && !this.noModelReported) {
      this.noModelReported = true;
      this.diag.warn(`[compaction] ${primary ? 'no membrane' : 'no compressionModel'} is configured; compaction writes deterministic summaries`);
    }
    if (generation !== this.generation) return null;
    const call = new AbortController();
    this.callsOut.add(call);
    let result: { summary: string; method: CompactionMethod; model: string | null; level?: number; chunks?: number };
    try {
      result = await compactTranscript(span, previous, {
        ...(membrane ? { membrane } : {}),
        ...(primary ? { model: primary } : {}),
        ...(this.largeWindowModel ? { largeWindowModel: this.largeWindowModel } : {}),
        ...(this.fallbackModel ? { fallbackModel: this.fallbackModel } : {}),
        summarizerContextTokens: (model) => this.summarizerWindow(model),
        summaryMaxTokens: this.opts.summaryMaxTokens,
        toolResultClipChars: this.opts.toolResultClipChars,
        perMessageClipChars: this.opts.perMessageClipChars,
        ...(this.opts.instructions ? { instructions: this.opts.instructions } : {}),
        isAgent: (m) => this.isAgent(m),
        estimateTokens: (text) => this.estimate(store, [{ type: 'text', text }]),
        deterministicFallback: this.opts.deterministicFallback,
        deterministicSummary: (messages, prev) => this.deterministicSummary(messages as readonly StoredMessage[], prev),
        signal: call.signal,
        warn: (message) => this.diag.warn(message),
        formatter: this.formatter,
      });
    } catch (err) {
      if (err instanceof CompactionAborted) return null;
      this.diag.warn(`[compaction] the compaction chain failed: ${describeThrown(err)}`);
      result = { summary: droppedSummary(previous), method: 'dropped', model: null };
    } finally {
      this.callsOut.delete(call);
    }
    if (!this.isCurrent(generation, branch)) return null;
    if (this.anchorKey() !== anchorBefore) return null; // the window moved meanwhile (a drop at the hard limit)
    return this.commit(store, window.messages[cut]!, result, window.total, keptTokens) ? result.method : null;
  }

  /** Persist the record, then move the anchor. Record first: a failed anchor write repeats history, a failed record write would lose it. */
  private commit(
    store: MessageStoreView, cutMessage: StoredMessage,
    result: { summary: string; method: CompactionMethod; model: string | null; level?: number; chunks?: number },
    tokensBefore: number, keptTokens: number,
  ): boolean {
    const ordinal = this.getAnchorOrdinal() === undefined ? null : this.ctx?.window?.ordinals()?.get(cutMessage.id) ?? null;
    const record: CompactionRecord = {
      id: newRecordId(),
      summary: result.summary,
      anchor: { sequence: cutMessage.sequence, ordinal, messageId: cutMessage.id },
      method: result.method,
      tokensBefore,
      tokensAfter: 0,
      model: result.model,
      at: Date.now(),
      ...(result.level !== undefined ? { level: result.level } : {}),
      ...(result.chunks !== undefined ? { chunks: result.chunks } : {}),
    };
    const previousRecords = this.records;
    const previousPruned = this.pruned;
    this.records = [...this.records, record];
    record.tokensAfter = keptTokens + (this.summaryPair(store)?.tokens ?? 0);
    // Pruned stubs before the cut leave the window with it.
    const all = store.getAll();
    const kept = new Set(all.slice(Math.max(0, all.findIndex((m) => m.id === cutMessage.id))).map((m) => m.id));
    this.pruned = new Set([...this.pruned].filter((id) => kept.has(id)));
    try {
      this.persistState();
    } catch (err) {
      this.records = previousRecords;
      this.pruned = previousPruned;
      this.diag.warn(`[compaction] could not persist the compaction; the window is left as it was: ${describeThrown(err)}`);
      return false;
    }
    try {
      if (ordinal !== null) this.setAnchorOrdinal(ordinal);
      else this.setAnchor(cutMessage.sequence);
    } catch (err) {
      this.diag.warn(`[compaction] the summary was recorded but the anchor could not move: ${describeThrown(err)}`);
    }
    return true;
  }

  /**
   * Where the kept tail starts: about `keep` tokens back from the newest
   * message, moved to a turn boundary, never between a tool call and its
   * result, and never past the newest message. Null when there is no cut
   * after the window's start.
   */
  private findCut(window: PricedWindow, keep: number): number | null {
    const { messages, start, price } = window;
    const n = messages.length;
    if (n - start < 2) return null;
    let i = n;
    let acc = 0;
    while (i > start + 1 && acc < keep) acc += price.get(--i) ?? 0;
    const safe = toolSafeBoundaries(messages, start);
    const ok = (j: number) => j > start && j < n && safe[j - start] === true;
    const turnStart = (j: number) => ok(j) && !this.isAgent(messages[j]!);
    for (let j = i; j < n; j++) if (turnStart(j)) return j;
    for (let j = i; j < n; j++) if (ok(j)) return j;
    for (let j = i - 1; j > start; j--) if (ok(j)) return j;
    return null;
  }

  private isAgent(message: { participant: string }): boolean {
    return message.participant === this.opts.summaryParticipant || message.participant.toLowerCase() === 'assistant';
  }


  private summarizerWindow(model: string): number {
    if (this.summarizerContextTokens !== undefined) return this.summarizerContextTokens;
    return knownContextTokens(model) ?? this.lastWindowTokens ?? this.budgetTokens ?? 0;
  }

  // --------------------------------------------------------------------------
  // Step 6: a summary without a model
  // --------------------------------------------------------------------------

  /**
   * The character cap of a summary built without a model. Set by
   * `deterministicSummaryMaxChars` when given; otherwise the size of a model
   * summary (`summaryMaxTokens`, about 4 characters a token), at most 10% of
   * the budget, so the summary plus the kept tail (at most half the trigger
   * level) stays well under the threshold. Never under 2000.
   */
  protected deterministicSummaryCap(): number {
    if (this.opts.deterministicSummaryMaxChars !== undefined) return this.opts.deterministicSummaryMaxChars;
    const modelSized = this.opts.summaryMaxTokens * COMPACTION_CHARS_PER_TOKEN;
    const budget = this.budgetTokens ?? this.lastBudget;
    const budgetCap = budget ? Math.floor(budget * DETERMINISTIC_BUDGET_FRACTION) * COMPACTION_CHARS_PER_TOKEN : Number.POSITIVE_INFINITY;
    return Math.max(DETERMINISTIC_MIN_CHARS, Math.min(modelSized, budgetCap));
  }

  /**
   * A summary assembled without a model from the span it replaces, after
   * Hermes's static fallback: the tail of the previous summary, user
   * requests, the agent's own replies, tool errors, tools and files touched,
   * and the last turns of the span. Secrets are redacted. Each section has a
   * share of the cap and keeps its newest items; the whole is capped too.
   */
  protected deterministicSummary(span: readonly StoredMessage[], previous: string | undefined): string {
    return buildDeterministicSummary(span, previous, { maxChars: this.deterministicSummaryCap(), isAgent: (m) => this.isAgent(m) });
  }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

let recordCounter = 0;
function newRecordId(): string {
  return `compaction-${Date.now().toString(36)}-${(recordCounter++).toString(36)}`;
}

/** Tool results longer than this are worth a stub. */
const STUB_MIN_CHARS = 200;

/** Tool results of some length replaced by a stub naming their size; the content itself when none is. */
function stubToolResults(content: ContentBlock[]): ContentBlock[] {
  const long = (b: ContentBlock) => b.type === 'tool_result' && toolResultText(b.content).length > STUB_MIN_CHARS;
  if (!content.some(long)) return content;
  return content.map((b) => {
    if (b.type !== 'tool_result' || !long(b)) return b;
    const stripped = withoutRawForms(b) as Extract<ContentBlock, { type: 'tool_result' }>;
    return { ...stripped, content: `[tool result omitted: ${toolResultText(b.content).length} chars]` };
  });
}
