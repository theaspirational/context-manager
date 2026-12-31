- `compactTranscript(span, previous, options)` (`src/compaction-chain.ts`), the
  compaction chain on its own, not tied to a strategy: a span of messages and
  the previous summary in, one summary out, always. Model summary with the
  input reduced to fit the summarizer's window, chunked when it is too large,
  rebuilt at 85/70/50/35% after a context-length rejection, `fallbackModel`
  once after any other failure, then a summary built without a model (the
  `deterministicSummary` hook when given, else `buildDeterministicSummary`),
  then the previous summary with `[earlier messages were left out]`. The
  result's `method` names the step that produced it. `signal` aborts the
  summary calls and the chain then throws `CompactionAborted`. Any caller
  with a transcript to shrink (a private background round, a subagent) can
  run it. `CompactingStrategy` now runs its anchor jumps through it; its
  behaviour is unchanged.
