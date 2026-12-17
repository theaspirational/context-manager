- `CompactionStrategy` (`src/strategies/compaction.ts`), the simple coding-agent
  compaction mode: a `WindowedPassthroughStrategy` whose anchor jumps are
  summarized instead of dropped. Once the priced window passes
  `budget − reserveTokens` (or `backgroundFraction` of the budget, in the
  background), the older part of the window is replaced by one summary,
  rendered as a Context Manager question and the summary as its answer ahead
  of the raw messages, and about `keepRecentTokens` stay verbatim, cut at a
  turn start and never between a tool call and its result. The summary pair
  and the window's prefix stay byte-stable between compactions, and a
  re-compaction updates the previous summary with only the new span.
  - A compaction always finishes: old tool results pruned to stubs when that
    is enough (no model call), else a summary whose input is reduced up front
    to fit the summarizer's window (clipped tool results, then omitted, then
    text only, then oldest exchanges omitted), chunked when the span is too
    large, rebuilt at 85/70/50/35% after a context-length rejection,
    `fallbackModel` once after any other failure, then a deterministic summary
    built without a model, and as a last resort the span dropped with an
    `[earlier messages were left out]` marker. Each compaction is recorded
    with the step that produced it (`method`) in the strategy's Chronicle
    slot (`${namespace}/compaction:state`), so a reopen and a branch keep it.
  - While a compaction runs, `checkReadiness()` reports not ready for at most
    `readinessTimeoutMs`; a compile that would not fit meanwhile is refused
    with `OverBudgetError` (`clearedBy: ['compression']`), and after that
    time it drops the span, so the agent never stalls. Compactions that leave
    the window above the threshold `maxIneffectiveCompactions` times in a row
    pause compaction until a new message arrives.
- `WindowedPassthroughStrategy` opens a few members to subclasses (`diag`,
  `loadBranchState`, `syncToBranch`, `cappedContent`, a new `windowStart`),
  and types `name` as `string` and `renderedForms` as the general array type,
  so a subclass can rename itself and report summaries. Its behaviour is
  unchanged.
