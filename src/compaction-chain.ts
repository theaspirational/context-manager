import * as membraneApi from '@animalabs/membrane';
import {
  NativeFormatter,
  type ContentBlock,
  type Membrane,
  type NormalizedRequest,
  type NormalizedResponse,
} from '@animalabs/membrane';
import { describeThrown } from './describe-thrown.js';

/**
 * The compaction chain on its own: turn a span of messages (and the summary
 * that came before it) into one summary that always comes back, without any
 * strategy, store or window. `CompactingStrategy` runs its anchor jumps
 * through it, and any other caller with a transcript to shrink (a private
 * background round, a subagent) can run it the same way.
 *
 * The steps, each run only when the one before did not succeed (the result's
 * `method` names the one that did):
 *  1. summarize the whole span in one call ('summarized'), with `model` or
 *     `largeWindowModel`, whichever fits it with the least reduction (levels
 *     0-3; `model` on a tie), then the other one; a larger window comes before
 *     any cutting;
 *  2. only when neither fits the span in one call: summarize it in chunks of
 *     whole exchanges, oldest first, each call folding the next chunk into the
 *     running summary of the chunks before it ('chunked'), with the model of
 *     the two that has the larger window;
 *  3. after a context-length rejection, rebuild at 85/70/50/35% of the
 *     rejected size;
 *  4. after any other failure, try `fallbackModel` once;
 *  5. a summary built without a model ('deterministic'), by the
 *     `deterministicSummary` hook when given, else {@link buildDeterministicSummary};
 *  6. the previous summary with a marker that messages were left out ('dropped').
 *
 * With no `model` or no `membrane`, the chain starts at step 5.
 */

/** A message as the chain reads it: who wrote it and its content. `StoredMessage` and membrane's `NormalizedMessage` both fit. */
export interface CompactionChainMessage {
  participant: string;
  content: ContentBlock[];
}

/** Which step of the chain produced the summary. */
export type CompactionChainMethod = 'summarized' | 'chunked' | 'deterministic' | 'dropped';

export interface CompactionChainResult {
  summary: string;
  method: CompactionChainMethod;
  /** The model that wrote the summary; null when none did. */
  model: string | null;
  /** The summarizer input's reduction level (0-4), for a model summary. */
  level?: number;
  /** Calls made for a chunked summary. */
  chunks?: number;
}

export interface CompactionChainInstructions {
  /** Must hold {transcript} once. */
  summary?: string;
  /** Must hold {transcript} and {previous} once each. */
  update?: string;
}

export interface CompactionChainOptions {
  /** Where the summary calls go. Unset: no model call is made. */
  membrane?: Pick<Membrane, 'complete'>;
  /** Model that writes the summary. Unset: no model call is made. */
  model?: string;
  /**
   * A summarizer with a larger window than `model`, tried for the whole span in
   * one call before the span is cut into chunks: when it fits the span with
   * less reduction than `model` it goes first, and when it alone fits it is
   * the one used. Chunks, when they are still needed, go to it too.
   */
  largeWindowModel?: string;
  /** Tried once when the summarizers above fail for a reason other than the request not fitting a window. */
  fallbackModel?: string;
  /**
   * The summarizer's context window, as a number or per model. Default:
   * membrane's known limit for the model; with none known, the model path is
   * skipped.
   */
  summarizerContextTokens?: number | ((model: string) => number);
  /** Output cap of a summary call (default 4000, at most half the summarizer window). */
  summaryMaxTokens?: number;
  /** Tool results clipped to this many characters at reduction level 1 (default 2000). */
  toolResultClipChars?: number;
  /** Each message clipped to this many characters in the transcript (default 6000). */
  perMessageClipChars?: number;
  /** Prompt overrides. */
  instructions?: CompactionChainInstructions;
  /** Whether a message is the agent's own (default: participant 'Claude' or 'assistant'). */
  isAgent?: (message: CompactionChainMessage) => boolean;
  /** Token estimate of a text (default: about 4 characters a token). */
  estimateTokens?: (text: string) => number;
  /** Build a summary without a model when every model attempt failed (default true); false goes straight to 'dropped'. */
  deterministicFallback?: boolean;
  /** Hook for the summary built without a model. Default: {@link buildDeterministicSummary}. */
  deterministicSummary?: (span: readonly CompactionChainMessage[], previous: string | undefined) => string;
  /** Character cap of the default summary built without a model (default summaryMaxTokens x 4, at least 2000). */
  deterministicSummaryMaxChars?: number;
  /** Aborts the summary calls; the chain then throws {@link CompactionAborted}. */
  signal?: AbortSignal;
  /** Where the chain reports a step that failed. */
  warn?: (message: string) => void;
  formatter?: NativeFormatter;
}

export const COMPACTION_DROPPED_MARKER = '[earlier messages were left out]';
const DETERMINISTIC_NOTE =
  '[Automatic partial summary: the summarizer could not be used, so this was assembled without a model from the messages it replaces. Details may be missing.]';
export const COMPACTION_SUMMARIZER_SYSTEM =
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
export const DEFAULT_COMPACTION_SUMMARY_PROMPT = [
  'Below is the earlier part of this conversation, which is about to be removed from the context. Summarize it so the work can continue from the summary alone.',
  '',
  '<transcript>',
  '{transcript}',
  '</transcript>',
  '',
  SUMMARY_SECTIONS,
].join('\n');
export const DEFAULT_COMPACTION_UPDATE_PROMPT = [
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
/** Rough characters per token. */
export const COMPACTION_CHARS_PER_TOKEN = 4;
const DETERMINISTIC_MIN_CHARS = 2000;
/** Most summary calls one chunked summary makes; older exchanges beyond them are omitted with a marker. */
const MAX_CHUNKS = 16;

/** A summarizer reply that can't be used (empty, truncated, tool call, refusal). */
class SummaryFailure extends Error { override name = 'SummaryFailure'; }
/** The summarizer input can't be made to fit at all. */
class NoRoomForSummary extends Error { override name = 'NoRoomForSummary'; }
/** What one model's summary of the span came to. */
interface SpanSummary { summary: string; model: string; level: number; chunks: number }
/** The chain's signal was aborted while it ran; nothing it built should be used. */
export class CompactionAborted extends Error { override name = 'CompactionAborted'; }

/** Throws when the summary and update prompts don't hold their placeholders exactly once. */
export function checkCompactionInstructions(instructions: CompactionChainInstructions | undefined, owner = 'compactTranscript'): void {
  const summary = instructions?.summary ?? DEFAULT_COMPACTION_SUMMARY_PROMPT;
  const update = instructions?.update ?? DEFAULT_COMPACTION_UPDATE_PROMPT;
  const once = (text: string, name: string) => text.split(`{${name}}`).length === 2;
  if (!once(summary, 'transcript')) throw new Error(`${owner}: instructions.summary must hold {transcript} once`);
  if (!once(update, 'transcript') || !once(update, 'previous')) {
    throw new Error(`${owner}: instructions.update must hold {transcript} and {previous} once each`);
  }
}

/** membrane's known context window for a model, when it knows one. */
export function knownContextTokens(model: string): number | undefined {
  // getDefaultModelLimits is membrane >= 0.9; read through the namespace so 0.8 loads.
  const lookup = (membraneApi as { getDefaultModelLimits?: (id: string) => { maxContextTokens: number } | undefined }).getDefaultModelLimits;
  const known = lookup?.(model)?.maxContextTokens;
  return known && known > 0 ? known : undefined;
}

/** Default agent test: the participant 'Claude' or 'assistant'. */
export function defaultIsAgent(message: CompactionChainMessage): boolean {
  return message.participant === 'Claude' || message.participant.toLowerCase() === 'assistant';
}

/**
 * Summarize `span` (with the `previous` summary folded in) through the whole
 * chain. Always returns a summary, unless `signal` is aborted, which throws
 * {@link CompactionAborted}.
 */
export async function compactTranscript(
  span: readonly CompactionChainMessage[],
  previous: string | undefined,
  options: CompactionChainOptions = {},
): Promise<CompactionChainResult> {
  const chain = new Chain(options);
  return chain.run(span, previous);
}

class Chain {
  private readonly summaryMaxTokens: number;
  private readonly toolResultClipChars: number;
  private readonly perMessageClipChars: number;
  private readonly summaryPrompt: string;
  private readonly updatePrompt: string;
  private readonly isAgent: (message: CompactionChainMessage) => boolean;
  private readonly est: (text: string) => number;
  private readonly warn: (message: string) => void;
  private readonly formatter: NativeFormatter;
  private lastRequestTokens = 0;

  constructor(private readonly options: CompactionChainOptions) {
    checkCompactionInstructions(options.instructions);
    const positive = (name: keyof CompactionChainOptions, fallback: number): number => {
      const value = options[name] ?? fallback;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        throw new Error(`compactTranscript: ${name} must be a finite number of at least 1, got ${String(value)}`);
      }
      return value;
    };
    this.summaryMaxTokens = positive('summaryMaxTokens', 4000);
    this.toolResultClipChars = positive('toolResultClipChars', 2000);
    this.perMessageClipChars = positive('perMessageClipChars', 6000);
    this.summaryPrompt = options.instructions?.summary ?? DEFAULT_COMPACTION_SUMMARY_PROMPT;
    this.updatePrompt = options.instructions?.update ?? DEFAULT_COMPACTION_UPDATE_PROMPT;
    this.isAgent = options.isAgent ?? defaultIsAgent;
    this.est = options.estimateTokens ?? ((text) => Math.ceil(text.length / COMPACTION_CHARS_PER_TOKEN));
    this.warn = options.warn ?? (() => {});
    this.formatter = options.formatter ?? new NativeFormatter();
  }

  async run(span: readonly CompactionChainMessage[], previous: string | undefined): Promise<CompactionChainResult> {
    const messages = [...span];
    let result: CompactionChainResult | null = null;
    // Steps 1-4: the model path.
    try {
      const modelSummary = await this.summarizeWithModels(messages, previous);
      if (modelSummary) result = { ...modelSummary, method: modelSummary.chunks > 1 ? 'chunked' : 'summarized' };
    } catch (err) {
      if (err instanceof CompactionAborted) throw err;
      this.warn(`[compaction] the model path failed: ${describeThrown(err)}`);
    }
    this.throwIfAborted();
    // Step 5: a summary without a model.
    if (!result && this.options.deterministicFallback !== false) {
      try {
        const summary = this.options.deterministicSummary
          ? this.options.deterministicSummary(messages, previous)
          : buildDeterministicSummary(messages, previous, {
              maxChars: this.options.deterministicSummaryMaxChars ?? Math.max(DETERMINISTIC_MIN_CHARS, this.summaryMaxTokens * COMPACTION_CHARS_PER_TOKEN),
              isAgent: this.isAgent,
            });
        result = { summary, method: 'deterministic', model: null };
      } catch (err) {
        this.warn(`[compaction] the deterministic summary failed: ${describeThrown(err)}`);
      }
    }
    // Step 6: drop the span with a marker.
    if (!result || !result.summary.trim()) result = { summary: droppedSummary(previous), method: 'dropped', model: null };
    return result;
  }

  private throwIfAborted(): void {
    if (this.options.signal?.aborted) throw new CompactionAborted();
  }

  /**
   * The one-call summary with `model` and `largeWindowModel` (least reduction
   * first), then the chunked one with the larger window of the two, each with
   * its shrink ladder, then `fallbackModel` once after a failure that was not
   * about size. Null when no model succeeded.
   */
  private async summarizeWithModels(
    span: CompactionChainMessage[], previous: string | undefined,
  ): Promise<SpanSummary | null> {
    const primary = this.options.model;
    if (!primary || !this.options.membrane) return null;
    const large = this.options.largeWindowModel;
    const candidates = large && large !== primary ? [primary, large] : [primary];
    let failure: unknown;
    // Step 1: the whole span in one call, the model that needs the least reduction first.
    const order = candidates
      .map((model, i) => ({ model, i, level: this.oneCallLevel(model, span, previous) }))
      .sort((x, y) => (x.level ?? 9) - (y.level ?? 9) || x.i - y.i);
    const rejectedBelow = new Map<string, number>();
    for (const { model } of order) {
      const outcome = await this.withShrinking(model, (budget) => this.summarizeOnce(model, span, previous, budget));
      if ('summary' in outcome) return outcome.summary;
      if (outcome.failure !== undefined) failure ??= outcome.failure;
      if (outcome.rejectedBelow !== undefined) rejectedBelow.set(model, outcome.rejectedBelow);
    }
    // Step 2: chunks, only when no one-call summary fit and nothing failed for another reason.
    if (failure === undefined) {
      const model = candidates.reduce((best, m) => (this.summarizerWindow(m) > this.summarizerWindow(best) ? m : best));
      this.warn(`[compaction] the span fits no summarizer in one call; summarizing it in chunks with ${model}`);
      // A size the model already rejected is not asked again: chunks start below it.
      const outcome = await this.withShrinking(model, (budget) => this.summarizeChunked(model, span, previous, budget), rejectedBelow.get(model));
      if ('summary' in outcome) return outcome.summary;
      if (outcome.failure === undefined) return null;
      failure = outcome.failure;
    }
    // Step 4: the fallback model once.
    const fallback = this.options.fallbackModel;
    if (!fallback || candidates.includes(fallback)) return null;
    try {
      return (await this.summarizeOnce(fallback, span, previous)) ?? (await this.summarizeChunked(fallback, span, previous));
    } catch (err) {
      if (err instanceof CompactionAborted || isAbort(err)) throw new CompactionAborted();
      this.warn(`[compaction] fallback model ${fallback} could not summarize: ${describeThrown(err)}`);
      return null;
    }
  }

  /**
   * One model's attempt with the shrink ladder: a summary, or `failure` for a
   * failure that was not about size, or neither when the input could not be
   * made to fit; `rejectedBelow` is then the smallest request size the model
   * rejected as too long, when it rejected one. `startBudget` caps the first
   * request.
   */
  private async withShrinking(
    model: string, attemptAt: (inputBudget: number | undefined) => Promise<SpanSummary | null>, startBudget?: number,
  ): Promise<{ summary: SpanSummary } | { failure?: unknown; rejectedBelow?: number }> {
    let rejected = 0;
    let smallest: number | undefined;
    const gaveUp = () => (smallest === undefined ? {} : { rejectedBelow: smallest });
    for (let attempt = 0; attempt <= SHRINK_STEPS.length; attempt++) {
      const inputBudget = attempt === 0 ? startBudget : Math.floor(rejected * SHRINK_STEPS[attempt - 1]!);
      try {
        const summary = await attemptAt(inputBudget);
        return summary ? { summary } : gaveUp();
      } catch (err) {
        if (err instanceof CompactionAborted || isAbort(err)) throw new CompactionAborted();
        if (err instanceof NoRoomForSummary) {
          this.warn(`[compaction] the summarizer input can't fit ${model}'s window: ${err.message}`);
          return gaveUp();
        }
        if (!isContextLengthError(err)) {
          this.warn(`[compaction] ${model} could not summarize: ${describeThrown(err)}`);
          return { failure: err };
        }
        if (attempt === 0) rejected = this.lastRequestTokens;
        smallest = Math.min(smallest ?? Infinity, this.lastRequestTokens);
        this.warn(`[compaction] ${model} rejected a ${this.lastRequestTokens}-token summary request as too long; shrinking`);
      }
    }
    this.warn(`[compaction] ${model} rejected every shrunken summary request`);
    return gaveUp();
  }

  /** The lowest reduction level at which the span fits `model` in one call, or null. */
  private oneCallLevel(model: string, span: CompactionChainMessage[], previous: string | undefined): number | null {
    const { budget, prev } = this.budgetFor(model, previous);
    return this.fitLevels(span, prev, budget)?.level ?? null;
  }

  private summarizerWindow(model: string): number {
    const given = this.options.summarizerContextTokens;
    if (typeof given === 'function') return given(model);
    if (given !== undefined) return given;
    return knownContextTokens(model) ?? 0;
  }

  private budgetFor(model: string, previous: string | undefined, inputBudget?: number): { out: number; budget: number; prev: string | undefined } {
    const window = this.summarizerWindow(model);
    const out = Math.max(1, Math.min(this.summaryMaxTokens, Math.floor(window / 2)));
    const budget = Math.min(inputBudget ?? Infinity, window - out);
    const prev = previous === undefined ? undefined : clipToTokens(previous, Math.floor(budget / 3), this.est);
    return { out, budget, prev };
  }

  /** The whole span in one call with `model`, or null when no reduction level fits. `inputBudget` overrides the request budget (shrink). */
  private async summarizeOnce(
    model: string, span: CompactionChainMessage[], previous: string | undefined, inputBudget?: number,
  ): Promise<SpanSummary | null> {
    const { out, budget, prev } = this.budgetFor(model, previous, inputBudget);
    const single = this.fitLevels(span, prev, budget);
    if (!single) return null;
    return { summary: await this.callSummarizer(model, single.prompt, single.tokens, out), model, level: single.level, chunks: 1 };
  }

  /**
   * The span in chunks of whole exchanges, oldest first, each call folding
   * the next chunk into the running summary of the chunks before it (cut only
   * where a user turn starts and no tool call is left open).
   */
  private async summarizeChunked(
    model: string, span: CompactionChainMessage[], previous: string | undefined, inputBudget?: number,
  ): Promise<SpanSummary> {
    const { out, budget, prev } = this.budgetFor(model, previous, inputBudget);
    const est = this.est;
    const { chunks, omitted } = this.packChunks(span, Math.max(est(prev ?? ''), out), budget);
    let running = prev;
    let level = 0;
    for (const [k, chunk] of chunks.entries()) {
      const lead = k === 0 && omitted > 0 ? `[${omitted} older exchanges omitted]\n\n` : '';
      const runningClipped = running === undefined ? undefined : clipToTokens(running, Math.floor(budget / 3), est);
      const fit = this.fitLevels(chunk, runningClipped, budget, lead) ?? this.fitOmitting(chunk, runningClipped, budget, lead);
      if (!fit) throw new NoRoomForSummary(`${budget} tokens leave no room for the transcript`);
      level = Math.max(level, fit.level);
      running = await this.callSummarizer(model, fit.prompt, fit.tokens, out);
    }
    return { summary: running ?? '', model, level, chunks: chunks.length };
  }

  private prompt(transcript: string, previous: string | undefined): string {
    const template = previous === undefined ? this.summaryPrompt : this.updatePrompt;
    // One pass, so text inserted from the conversation is never read as a placeholder.
    return template.replace(/\{(transcript|previous)\}/g, (_, key: string) => (key === 'transcript' ? transcript : previous ?? ''));
  }

  private requestTokens(prompt: string): number {
    return this.est(COMPACTION_SUMMARIZER_SYSTEM) + this.est(prompt) + REQUEST_SLACK_TOKENS;
  }

  /** Levels 0-3: the first whose prompt fits. */
  private fitLevels(
    messages: CompactionChainMessage[], previous: string | undefined, budget: number, lead = '',
  ): { prompt: string; tokens: number; level: number } | null {
    for (let level = 0; level <= 3; level++) {
      const prompt = this.prompt(lead + this.serialize(messages, level), previous);
      const tokens = this.requestTokens(prompt);
      if (tokens <= budget) return { prompt, tokens, level };
    }
    return null;
  }

  /** Level 4: omit the oldest exchanges (never the newest), then the newest exchange's oldest messages, then clip what is left. */
  private fitOmitting(
    messages: CompactionChainMessage[], previous: string | undefined, budget: number, lead = '',
  ): { prompt: string; tokens: number; level: number } | null {
    const attempt = (transcript: string) => {
      const prompt = this.prompt(lead + transcript, previous);
      const tokens = this.requestTokens(prompt);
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
    messages: CompactionChainMessage[], reserve: number, budget: number,
  ): { chunks: CompactionChainMessage[][]; omitted: number } {
    const room = budget - this.requestTokens(this.prompt('', 'x')) - reserve;
    const chunks: CompactionChainMessage[][] = [];
    const counts: number[] = [];
    let current: CompactionChainMessage[] = [];
    let currentTokens = 0;
    let exchangesInCurrent = 0;
    for (const exchange of this.exchanges(messages)) {
      const tokens = this.est(this.serialize(exchange, 1));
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
  private exchanges(messages: CompactionChainMessage[]): CompactionChainMessage[][] {
    const safe = toolSafeBoundaries(messages, 0);
    const out: CompactionChainMessage[][] = [];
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
  private serialize(messages: readonly CompactionChainMessage[], level: number): string {
    const out: string[] = [];
    const toolInputClip = Math.max(80, Math.floor(this.toolResultClipChars / 8));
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
          else parts.push(`[tool result${b.isError ? ' (error)' : ''}] ${level === 1 ? clipMiddle(body, this.toolResultClipChars) : body}`);
        } else if (b.type === 'image' && level < 3) {
          parts.push('[image]');
        }
      }
      if (parts.length > 0) out.push(`[${m.participant}]: ${clipMiddle(parts.join('\n'), this.perMessageClipChars)}`);
    }
    return out.join('\n\n');
  }

  private async callSummarizer(model: string, prompt: string, tokens: number, maxTokens: number): Promise<string> {
    const membrane = this.options.membrane;
    if (!membrane) throw new SummaryFailure('no membrane');
    this.throwIfAborted();
    const request: NormalizedRequest = {
      messages: [{ participant: 'Context Manager', content: [{ type: 'text', text: prompt }] }],
      system: COMPACTION_SUMMARIZER_SYSTEM,
      config: { model, maxTokens },
    };
    this.lastRequestTokens = tokens;
    const response: NormalizedResponse = await membrane.complete(request, {
      formatter: this.formatter,
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    });
    this.throwIfAborted();
    const content = response.content ?? [];
    if (content.some((b) => b.type === 'tool_use') || (response.toolCalls?.length ?? 0) > 0) throw new SummaryFailure('the summarizer called a tool');
    if (response.stopReason === 'max_tokens') throw new SummaryFailure('the summary was truncated (max_tokens)');
    if (response.stopReason === 'refusal') throw new SummaryFailure('the summarizer refused');
    const text = content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!text) throw new SummaryFailure('the summary was empty');
    return text;
  }
}

// ----------------------------------------------------------------------------
// The summary built without a model
// ----------------------------------------------------------------------------

export interface DeterministicSummaryOptions {
  /** Character cap of the whole summary. */
  maxChars: number;
  /** Whether a message is the agent's own (default: participant 'Claude' or 'assistant'). */
  isAgent?: (message: CompactionChainMessage) => boolean;
}

/**
 * A summary assembled without a model from the span it replaces, after
 * Hermes's static fallback: the tail of the previous summary, user requests,
 * the agent's own replies, tool errors, tools and files touched, and the last
 * turns of the span. Secrets are redacted. Each section has a share of the cap
 * and keeps its newest items; the whole is capped too.
 */
export function buildDeterministicSummary(
  span: readonly CompactionChainMessage[], previous: string | undefined, options: DeterministicSummaryOptions,
): string {
  const max = options.maxChars;
  const isAgent = options.isAgent ?? defaultIsAgent;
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
    if (isAgent(m)) {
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

/** The previous summary with the marker that messages were left out (once). */
export function droppedSummary(previous: string | undefined): string {
  const prev = previous?.trim();
  if (!prev) return COMPACTION_DROPPED_MARKER;
  return prev.endsWith(COMPACTION_DROPPED_MARKER) ? prev : `${prev}\n\n${COMPACTION_DROPPED_MARKER}`;
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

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

/** The text of a tool result's content, images as [image]. */
export function toolResultText(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content;
  return content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
}

/**
 * For each position from `start`, whether a cut can fall there without
 * splitting a tool call from its result: no tool call before it whose result
 * comes at it or after (calls with no result anywhere are ignored).
 */
export function toolSafeBoundaries(messages: readonly CompactionChainMessage[], start: number): boolean[] {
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

function clipToTokens(text: string, tokens: number, est: (text: string) => number): string {
  let clipped = text;
  while (clipped.length > 64 && est(clipped) > tokens) clipped = clipMiddle(clipped, Math.floor(clipped.length * 0.75));
  return clipped;
}

function errorType(error: unknown): string | undefined {
  const type = (error as { type?: unknown } | null)?.type;
  return typeof type === 'string' ? type : undefined;
}

function isAbort(error: unknown): boolean {
  return (error instanceof Error && error.name === 'AbortError') || errorType(error) === 'abort';
}

/** Membrane's 'context_length', an HTTP 413, or a provider message that says the request was too long. */
export function isContextLengthError(error: unknown): boolean {
  if (errorType(error) === 'context_length') return true;
  if ((error as { httpStatus?: unknown } | null)?.httpStatus === 413) return true;
  const message = error instanceof Error ? error.message : '';
  return /prompt is too long|context length|context window|too many tokens|payload too large|request too large/i.test(message);
}
