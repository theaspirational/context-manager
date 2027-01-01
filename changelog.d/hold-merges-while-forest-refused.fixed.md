- While `kv-unified` refuses the stored summaries, `AutobiographicalStrategy`
  and `KnowledgeStrategy` no longer pay for merges (#96). Every compile throws
  `CanonicalForestError` then, so the agent doesn't answer, but each `tick()`
  went on calling the model for merges that no compile could show.
  - Once a live compile is refused, queued merges wait. Chunks are still
    compressed, also past `maxSpeculativeL1s`, since the merge that would
    bring the count back down is one of those that wait.
  - The merges go on once the solver of a live compile accepts the summaries,
    also if that compile is then over its budget, or when a branch is loaded
    or the store is reopened. Dry compiles and previews change nothing.
    Where the solver accepts the summaries without one that crosses the edge
    of the head or recent window, and only the budget refuses that, nothing
    is held, since merges make the room.
  - One error line names the summaries refused, at the first refusal and not
    at each later one. Held merges don't count as pending in `isReady()`
    and `getPendingWork()`, so a host that ticks until ready still ends.
