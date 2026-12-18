import * as membraneApi from '@animalabs/membrane';
import { NativeFormatter, type ContentBlock, type NormalizedRequest, type NormalizedResponse } from '@animalabs/membrane';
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
  /** Tried once when the compression model fails for a reason other than the
   *  request not fitting its window. */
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

export const COMPACTION_DROPPED_MARKER = '[earlier messages were left out]';
const DETERMINISTIC_NOTE =
  '[Automatic partial summary: the summarizer could not be used, so this was assembled without a model from the messages it replaces. Details may be missing.]';
const SUMMARIZER_SYSTEM =
  'You write working-memory summaries for a coding agent whose older messages are being removed from its context. Reply with the summary text only. Do not call tools.';
const SUMMARY_SECTIONS = [
  'Use these sections, in markdown:',
  '## Goal',
  '## Constraints and preferences',
  '## Progress',
  '### Done',
  '### In progress',
  '### Blocked',
  '## Key decisions',
  '## Next steps',
  '## Critical facts',
  '(exact identifiers, file paths, commands, numbers, error messages and URLs the agent will need verbatim)',
  '',
  'Be concise, but keep every fact needed to continue the work without the original messages.',
].join('\n');
const DEFAULT_SUMMARY_PROMPT = [
  'Below is the earlier part of this conversation, which is about to be removed from the context. Summarize it so the work can continue from the summary alone.',
  '',
  '<transcript>',
  '{transcript}',
  '</transcript>',
  '',
  SUMMARY_SECTIONS,
].join('\n');
const DEFAULT_UPDATE_PROMPT = [
  'Here is the existing summary of the conversation so far:',
  '',
  '<previous-summary>',
  '{previous}',
  '</previous-summary>',
  '',
  'Below is what happened after it, which is about to be removed from the context.',
  '',
  '<transcript>',
  '{transcript}',
  '</transcript>',
  '',
  'Update the summary: keep everything from it that still matters, fold in the new messages, move finished work to Done and drop what is obsolete.',
  SUMMARY_SECTIONS,
].join('\n');

/** Request tokens beyond the estimate of the system prompt and the prompt text (roles, framing). */
const REQUEST_SLACK_TOKENS = 16;
/** Shrink targets after a context-length rejection, as fractions of the rejected request. */
const SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35];
/** Rough characters per token for the default cap of a summary built without a model. */
const CHARS_PER_TOKEN = 4;
/** The default cap of a summary built without a model is at most this share of the budget. */
const DETERMINISTIC_BUDGET_FRACTION = 0.1;
const DETERMINISTIC_MIN_CHARS = 2000;
/** Most summary calls one chunked compaction makes; older exchanges beyond them are omitted with a marker. */
const MAX_CHUNKS = 16;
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
  summaryPrompt: string;
  updatePrompt: string;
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

interface ModelSummary { summary: string; model: string; level: number; chunks: number }

/** A summarizer reply that can't be used (empty, truncated, tool call, refusal). */
class SummaryFailure extends Error { override name = 'SummaryFailure'; }
/** The summarizer input can't be made to fit at all. */
class NoRoomForSummary extends Error { override name = 'NoRoomForSummary'; }
/** The compaction's generation ended (detach / initialize) while a call was out. */
class CompactionSuperseded extends Error { override name = 'CompactionSuperseded'; }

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
 *  2. summarize, with the summarizer input reduced up front, level by level,
 *     to fit the summarizer's window ('summarized');
 *  3. summarize in chunks, each updating the running summary ('chunked');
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
  private lastRequestTokens = 0;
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
    const summaryPrompt = options.instructions?.summary ?? DEFAULT_SUMMARY_PROMPT;
    const updatePrompt = options.instructions?.update ?? DEFAULT_UPDATE_PROMPT;
    const once = (text: string, name: string) => text.split(`{${name}}`).length === 2;
    if (!once(summaryPrompt, 'transcript')) throw new Error('CompactingStrategy: instructions.summary must hold {transcript} once');
    if (!once(updatePrompt, 'transcript') || !once(updatePrompt, 'previous')) {
      throw new Error('CompactingStrategy: instructions.update must hold {transcript} and {previous} once each');
    }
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
      summaryPrompt,
      updatePrompt,
    };
    this.compressionModel = options.compressionModel;
    this.fallbackModel = options.fallbackModel;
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

    // Steps 2-5: the model path.
    const previous = this.currentRecord()?.summary;
    let result: { summary: string; method: CompactionMethod; model: string | null; level?: number; chunks?: number } | null = null;
    try {
      const modelSummary = await this.summarizeWithModels(store, span, previous, generation);
      if (modelSummary) {
        result = { ...modelSummary, method: modelSummary.chunks > 1 ? 'chunked' : 'summarized' };
      }
    } catch (err) {
      if (err instanceof CompactionSuperseded || !this.isCurrent(generation, branch)) return null;
      this.diag.warn(`[compaction] the model path failed: ${describeThrown(err)}`);
    }
    if (!this.isCurrent(generation, branch)) return null;
    // Step 6: a summary without a model.
    if (!result && this.opts.deterministicFallback) {
      try {
        result = { summary: this.deterministicSummary(span, previous), method: 'deterministic', model: null };
      } catch (err) {
        this.diag.warn(`[compaction] the deterministic summary failed: ${describeThrown(err)}`);
      }
    }
    // Step 7: drop the span with a marker.
    if (!result || !result.summary.trim()) {
      result = { summary: droppedSummary(previous), method: 'dropped', model: null };
    }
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

  private isAgent(message: StoredMessage): boolean {
    return message.participant === this.opts.summaryParticipant || message.participant.toLowerCase() === 'assistant';
  }

  // --------------------------------------------------------------------------
  // Steps 2-5: summarizing with a model
  // --------------------------------------------------------------------------

  /** Primary model with its shrink ladder, then the fallback model once. Null when no model succeeded. */
  private async summarizeWithModels(
    store: MessageStoreView, span: StoredMessage[], previous: string | undefined, generation: number,
  ): Promise<ModelSummary | null> {
    const primary = this.compressionModel;
    if (!primary || !this.ctx?.membrane) {
      if (!this.noModelReported) {
        this.noModelReported = true;
        this.diag.warn(`[compaction] ${primary ? 'no membrane' : 'no compressionModel'} is configured; compaction writes deterministic summaries`);
      }
      return null;
    }
    let rejected = 0;
    let failure: unknown;
    for (let attempt = 0; attempt <= SHRINK_STEPS.length; attempt++) {
      const inputBudget = attempt === 0 ? undefined : Math.floor(rejected * SHRINK_STEPS[attempt - 1]!);
      try {
        return await this.summarizeSpan(store, primary, span, previous, generation, inputBudget);
      } catch (err) {
        if (err instanceof CompactionSuperseded || isAbort(err)) throw new CompactionSuperseded();
        if (err instanceof NoRoomForSummary) {
          this.diag.warn(`[compaction] the summarizer input can't fit ${primary}'s window: ${err.message}`);
          return null;
        }
        if (!isContextLengthError(err)) {
          failure = err;
          break;
        }
        if (attempt === 0) rejected = this.lastRequestTokens;
        this.diag.warn(`[compaction] ${primary} rejected a ${this.lastRequestTokens}-token summary request as too long; shrinking`);
      }
    }
    if (failure === undefined) {
      this.diag.warn(`[compaction] ${primary} rejected every shrunken summary request; giving up on the model path`);
      return null;
    }
    this.diag.warn(`[compaction] ${primary} could not summarize: ${describeThrown(failure)}`);
    const fallback = this.fallbackModel;
    if (!fallback || fallback === primary) return null;
    try {
      return await this.summarizeSpan(store, fallback, span, previous, generation);
    } catch (err) {
      if (err instanceof CompactionSuperseded || isAbort(err)) throw new CompactionSuperseded();
      this.diag.warn(`[compaction] fallback model ${fallback} could not summarize: ${describeThrown(err)}`);
      return null;
    }
  }

  private summarizerWindow(model: string): number {
    if (this.summarizerContextTokens !== undefined) return this.summarizerContextTokens;
    // getDefaultModelLimits is membrane >= 0.9; read through the namespace so 0.8 loads.
    const lookup = (membraneApi as { getDefaultModelLimits?: (id: string) => { maxContextTokens: number } | undefined }).getDefaultModelLimits;
    const known = lookup?.(model)?.maxContextTokens;
    if (known && known > 0) return known;
    return this.lastWindowTokens ?? this.budgetTokens ?? 0;
  }

  /**
   * Summarize the span with one model: in one call when some reduction level
   * of the input fits, else in chunks that each fit, each updating the
   * running summary. `inputBudget` overrides the request budget (shrink).
   */
  private async summarizeSpan(
    store: MessageStoreView, model: string, span: StoredMessage[], previous: string | undefined,
    generation: number, inputBudget?: number,
  ): Promise<ModelSummary> {
    const window = this.summarizerWindow(model);
    const out = Math.max(1, Math.min(this.opts.summaryMaxTokens, Math.floor(window / 2)));
    const budget = Math.min(inputBudget ?? Infinity, window - out);
    const est = (text: string) => this.estimate(store, [{ type: 'text', text }]);
    const prev = previous === undefined ? undefined : this.clipToTokens(previous, Math.floor(budget / 3), est);

    const single = this.fitLevels(span, prev, budget, est);
    if (single) {
      return { summary: await this.callSummarizer(model, single.prompt, single.tokens, out, generation), model, level: single.level, chunks: 1 };
    }
    const { chunks, omitted } = this.packChunks(span, Math.max(est(prev ?? ''), out), budget, est);
    let running = prev;
    let level = 0;
    for (const [k, chunk] of chunks.entries()) {
      const lead = k === 0 && omitted > 0 ? `[${omitted} older exchanges omitted]\n\n` : '';
      const runningClipped = running === undefined ? undefined : this.clipToTokens(running, Math.floor(budget / 3), est);
      const fit = this.fitLevels(chunk, runningClipped, budget, est, lead) ?? this.fitOmitting(chunk, runningClipped, budget, est, lead);
      if (!fit) throw new NoRoomForSummary(`${budget} tokens leave no room for the transcript`);
      level = Math.max(level, fit.level);
      running = await this.callSummarizer(model, fit.prompt, fit.tokens, out, generation);
    }
    return { summary: running ?? '', model, level, chunks: chunks.length };
  }

  private prompt(transcript: string, previous: string | undefined): string {
    const template = previous === undefined ? this.opts.summaryPrompt : this.opts.updatePrompt;
    // One pass, so text inserted from the conversation is never read as a placeholder.
    return template.replace(/\{(transcript|previous)\}/g, (_, key: string) => (key === 'transcript' ? transcript : previous ?? ''));
  }

  private requestTokens(prompt: string, est: (text: string) => number): number {
    return est(SUMMARIZER_SYSTEM) + est(prompt) + REQUEST_SLACK_TOKENS;
  }

  /** Levels 0-3: the first whose prompt fits. */
  private fitLevels(
    messages: StoredMessage[], previous: string | undefined, budget: number, est: (text: string) => number, lead = '',
  ): { prompt: string; tokens: number; level: number } | null {
    for (let level = 0; level <= 3; level++) {
      const prompt = this.prompt(lead + this.serialize(messages, level), previous);
      const tokens = this.requestTokens(prompt, est);
      if (tokens <= budget) return { prompt, tokens, level };
    }
    return null;
  }

  /** Level 4: omit the oldest exchanges (never the newest), then the newest exchange's oldest messages, then clip what is left. */
  private fitOmitting(
    messages: StoredMessage[], previous: string | undefined, budget: number, est: (text: string) => number, lead = '',
  ): { prompt: string; tokens: number; level: number } | null {
    const attempt = (transcript: string) => {
      const prompt = this.prompt(lead + transcript, previous);
      const tokens = this.requestTokens(prompt, est);
      return tokens <= budget ? { prompt, tokens, level: 4 } : null;
    };
    const exchanges = this.exchanges(messages);
    for (let drop = 1; drop < exchanges.length; drop++) {
      const fit = attempt(`[${drop} older exchanges omitted]\n\n${this.serialize(exchanges.slice(drop).flat(), 3)}`);
      if (fit) return fit;
    }
    const last = exchanges.at(-1) ?? [];
    const olderNote = exchanges.length > 1 ? `[${exchanges.length - 1} older exchanges omitted]\n\n` : '';
    for (let drop = 1; drop < last.length; drop++) {
      const fit = attempt(`${olderNote}[${drop} older messages omitted]\n\n${this.serialize(last.slice(drop), 3)}`);
      if (fit) return fit;
    }
    let text = `${olderNote}${this.serialize(last.slice(-1), 3)}`;
    while (text.length > 0) {
      const fit = attempt(text);
      if (fit) return fit;
      text = text.length > 64 ? clipMiddle(text, Math.floor(text.length / 2)) : '';
    }
    return attempt('');
  }

  /** Consecutive chunks of whole exchanges whose level-1 text fits beside a running summary of `reserve` tokens. */
  private packChunks(
    messages: StoredMessage[], reserve: number, budget: number, est: (text: string) => number,
  ): { chunks: StoredMessage[][]; omitted: number } {
    const room = budget - this.requestTokens(this.prompt('', 'x'), est) - reserve;
    const chunks: StoredMessage[][] = [];
    const counts: number[] = [];
    let current: StoredMessage[] = [];
    let currentTokens = 0;
    let exchangesInCurrent = 0;
    for (const exchange of this.exchanges(messages)) {
      const tokens = est(this.serialize(exchange, 1));
      if (current.length > 0 && currentTokens + tokens > room) {
        chunks.push(current);
        counts.push(exchangesInCurrent);
        current = [];
        currentTokens = 0;
        exchangesInCurrent = 0;
      }
      current.push(...exchange);
      currentTokens += tokens;
      exchangesInCurrent++;
    }
    if (current.length > 0) {
      chunks.push(current);
      counts.push(exchangesInCurrent);
    }
    const dropped = Math.max(0, chunks.length - MAX_CHUNKS);
    const omitted = counts.slice(0, dropped).reduce((a, b) => a + b, 0);
    return { chunks: chunks.slice(dropped), omitted };
  }

  /** Split messages at user-turn starts that are safe for tools. */
  private exchanges(messages: StoredMessage[]): StoredMessage[][] {
    const safe = toolSafeBoundaries(messages, 0);
    const out: StoredMessage[][] = [];
    for (const [j, m] of messages.entries()) {
      if (out.length === 0 || (safe[j] && !this.isAgent(m))) out.push([m]);
      else out.at(-1)!.push(m);
    }
    return out;
  }

  /**
   * Plain text of the span at a reduction level: 0 everything (each message
   * clipped), 1 tool results clipped head+tail, 2 tool results omitted and
   * tool inputs clipped, 3 user and assistant text only. Thinking is never
   * included.
   */
  private serialize(messages: readonly StoredMessage[], level: number): string {
    const out: string[] = [];
    const toolInputClip = Math.max(80, Math.floor(this.opts.toolResultClipChars / 8));
    for (const m of messages) {
      const parts: string[] = [];
      for (const b of m.content) {
        if (b.type === 'text') {
          if (b.text.trim()) parts.push(b.text);
        } else if (b.type === 'tool_use' && level < 3) {
          const input = safeJson(b.input);
          parts.push(`[tool call ${b.name}] ${level >= 2 ? clipMiddle(input, toolInputClip) : input}`);
        } else if (b.type === 'tool_result' && level < 3) {
          const body = toolResultText(b.content);
          if (level >= 2) parts.push(`[tool result omitted: ${body.length} chars]`);
          else parts.push(`[tool result${b.isError ? ' (error)' : ''}] ${level === 1 ? clipMiddle(body, this.opts.toolResultClipChars) : body}`);
        } else if (b.type === 'image' && level < 3) {
          parts.push('[image]');
        }
      }
      if (parts.length > 0) out.push(`[${m.participant}]: ${clipMiddle(parts.join('\n'), this.opts.perMessageClipChars)}`);
    }
    return out.join('\n\n');
  }

  private clipToTokens(text: string, tokens: number, est: (text: string) => number): string {
    let clipped = text;
    while (clipped.length > 64 && est(clipped) > tokens) clipped = clipMiddle(clipped, Math.floor(clipped.length * 0.75));
    return clipped;
  }

  private async callSummarizer(
    model: string, prompt: string, tokens: number, maxTokens: number, generation: number,
  ): Promise<string> {
    const membrane = this.ctx?.membrane;
    if (!membrane) throw new SummaryFailure('no membrane');
    if (generation !== this.generation) throw new CompactionSuperseded();
    const request: NormalizedRequest = {
      messages: [{ participant: 'Context Manager', content: [{ type: 'text', text: prompt }] }],
      system: SUMMARIZER_SYSTEM,
      config: { model, maxTokens },
    };
    this.lastRequestTokens = tokens;
    const call = new AbortController();
    this.callsOut.add(call);
    let response: NormalizedResponse;
    try {
      response = await membrane.complete(request, { formatter: this.formatter, signal: call.signal });
    } finally {
      this.callsOut.delete(call);
    }
    if (generation !== this.generation) throw new CompactionSuperseded();
    const content = response.content ?? [];
    if (content.some((b) => b.type === 'tool_use') || (response.toolCalls?.length ?? 0) > 0) throw new SummaryFailure('the summarizer called a tool');
    if (response.stopReason === 'max_tokens') throw new SummaryFailure('the summary was truncated (max_tokens)');
    if (response.stopReason === 'refusal') throw new SummaryFailure('the summarizer refused');
    const text = content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!text) throw new SummaryFailure('the summary was empty');
    return text;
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
    const modelSized = this.opts.summaryMaxTokens * CHARS_PER_TOKEN;
    const budget = this.budgetTokens ?? this.lastBudget;
    const budgetCap = budget ? Math.floor(budget * DETERMINISTIC_BUDGET_FRACTION) * CHARS_PER_TOKEN : Number.POSITIVE_INFINITY;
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
    const max = this.deterministicSummaryCap();
    const requests: string[] = [];
    const replies: string[] = [];
    const errors: string[] = [];
    const lastTurns: string[] = [];
    const tools = new Map<string, number>();
    const files = new Set<string>();
    for (const m of span) {
      const calls: string[] = [];
      for (const b of m.content) {
        if (b.type !== 'tool_use') continue;
        tools.set(b.name, (tools.get(b.name) ?? 0) + 1);
        collectPaths(b.input, files);
        calls.push(b.name);
      }
      const text = redactSecrets(flat(m.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join(' ')));
      const results = m.content.filter((b): b is Extract<ContentBlock, { type: 'tool_result' }> => b.type === 'tool_result');
      for (const r of results) {
        const body = redactSecrets(flat(toolResultText(r.content)));
        if (r.isError || ERROR_WORDS.test(body)) errors.push(`${r.toolName ? `${r.toolName}: ` : ''}${clipMiddle(body, 500)}`);
      }
      let role: string;
      if (this.isAgent(m)) {
        role = 'AGENT';
        if (text) replies.push(clipMiddle(text, 600));
      } else if (results.length > 0) {
        role = 'TOOL';
      } else {
        role = 'USER';
        if (text) requests.push(clipMiddle(text, 400));
      }
      const turnText = role === 'TOOL'
        ? results.map((r) => `${r.toolName ?? 'result'}: ${redactSecrets(flat(toolResultText(r.content)))}`).join(' | ')
        : text;
      const line = [calls.length > 0 ? `tool calls: ${calls.slice(0, 6).join(', ')}` : '', turnText].filter(Boolean).join('; ');
      if (line) lastTurns.push(`${role}: ${clipMiddle(line, 700)}`);
    }
    const share = (fraction: number) => Math.floor(max * fraction);
    const parts = [DETERMINISTIC_NOTE];
    if (previous?.trim()) parts.push(`Earlier summary (its most recent part):\n${clipHead(redactSecrets(previous.trim()), share(0.25))}`);
    const pushList = (title: string, items: string[], room: number, limit: number) => {
      const section = newestWithin(items.slice(-limit), room);
      if (section.length === 0) return;
      const which = section.length < items.length ? `the latest ${section.length} of ${items.length}` : 'oldest first';
      parts.push(`${title} (${which}):\n${section.join('\n')}`);
    };
    pushList('User requests', requests, share(0.15), Number.MAX_SAFE_INTEGER);
    pushList('Agent replies', replies, share(0.2), 12);
    pushList('Errors', errors, share(0.1), 5);
    if (tools.size > 0) parts.push(`Tools used: ${clipMiddle([...tools].map(([name, count]) => `${name} x${count}`).join(', '), share(0.03))}`);
    if (files.size > 0) parts.push(`Files touched: ${clipMiddle([...files].join(', '), share(0.05))}`);
    pushList('Last turns before the cut', lastTurns, share(0.2), 8);
    return clipMiddle(redactSecrets(parts.join('\n\n')), max);
  }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

let recordCounter = 0;
function newRecordId(): string {
  return `compaction-${Date.now().toString(36)}-${(recordCounter++).toString(36)}`;
}

function droppedSummary(previous: string | undefined): string {
  const prev = previous?.trim();
  if (!prev) return COMPACTION_DROPPED_MARKER;
  return prev.endsWith(COMPACTION_DROPPED_MARKER) ? prev : `${prev}\n\n${COMPACTION_DROPPED_MARKER}`;
}

/** Newest items first into `room` characters, returned oldest first as "- " lines. */
function newestWithin(items: readonly string[], room: number): string[] {
  const kept: string[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const line = `- ${items[i]}`;
    if (line.length + 1 > room) break;
    kept.unshift(line);
    room -= line.length + 1;
  }
  return kept;
}

function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Words that mark a tool result as an error worth keeping (as Hermes's fallback does). */
const ERROR_WORDS = /\b(error|errors|failed|failure|exception|traceback|timeout|timed out|fatal|denied)\b/i;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]'],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[REDACTED]@'],
  [/\b([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)(\s*["']?\s*[:=]\s*["']?)([^\s"',;}]{6,})/gi, '$1$2[REDACTED]'],
];

/** Credentials, keys and tokens in `text` replaced by [REDACTED]. Best effort, for summaries built without a model. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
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

function toolResultText(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content;
  return content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
}

/**
 * For each position from `start`, whether the window can start there without
 * splitting a tool call from its result: no tool call before it whose result
 * comes at it or after (calls with no result anywhere are ignored).
 */
function toolSafeBoundaries(messages: readonly StoredMessage[], start: number): boolean[] {
  const results = new Set<string>();
  for (let i = start; i < messages.length; i++) {
    for (const b of messages[i]!.content) if (b.type === 'tool_result') results.add(b.toolUseId);
  }
  const open = new Set<string>();
  const safe: boolean[] = [];
  for (let i = start; i < messages.length; i++) {
    const content = messages[i]!.content;
    safe.push(open.size === 0 && !content.some((b) => b.type === 'tool_result' && open.has(b.toolUseId)));
    for (const b of content) {
      if (b.type === 'tool_use' && results.has(b.id)) open.add(b.id);
      else if (b.type === 'tool_result') open.delete(b.toolUseId);
    }
  }
  return safe;
}

function collectPaths(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 3 || into.size >= 200 || !value || typeof value !== 'object') return;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string' && /path|file/i.test(key) && v.length <= 300) into.add(v);
    else if (Array.isArray(v) && /path|file/i.test(key)) for (const s of v) if (typeof s === 'string' && s.length <= 300) into.add(s);
    else if (typeof v === 'object') collectPaths(v, into, depth + 1);
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[unserializable input]';
  }
}

/** Index moved off a low surrogate, so a slice never splits a pair. */
function safeIndex(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

/** Head and tail of `text` around a marker, within about `max` characters. */
function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = `\n[... ${text.length - max} chars omitted ...]\n`;
  const room = Math.max(0, max - marker.length);
  const head = safeIndex(text, Math.ceil(room * 0.6));
  const tail = safeIndex(text, text.length - (room - head));
  return `${text.slice(0, head)}\n[... ${tail - head} chars omitted ...]\n${text.slice(tail)}`;
}

/** The last `max` characters of `text`, marked as cut. */
function clipHead(text: string, max: number): string {
  if (text.length <= max) return text;
  return `[...] ${text.slice(safeIndex(text, text.length - max))}`;
}

function errorType(error: unknown): string | undefined {
  const type = (error as { type?: unknown } | null)?.type;
  return typeof type === 'string' ? type : undefined;
}

function isAbort(error: unknown): boolean {
  return (error instanceof Error && error.name === 'AbortError') || errorType(error) === 'abort';
}

/** Membrane's 'context_length', an HTTP 413, or a provider message that says the request was too long. */
function isContextLengthError(error: unknown): boolean {
  if (errorType(error) === 'context_length') return true;
  if ((error as { httpStatus?: unknown } | null)?.httpStatus === 413) return true;
  const message = error instanceof Error ? error.message : '';
  return /prompt is too long|context length|context window|too many tokens|payload too large|request too large/i.test(message);
}
