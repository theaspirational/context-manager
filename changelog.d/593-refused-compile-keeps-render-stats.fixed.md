- `getRenderStats()` no longer describes a request that was never sent. With
  `positionedRecallPairs: false` and `adaptiveResolution` off,
  `ContextManager.compile` can refuse a request over `requestLimitTokens`
  after the strategy has recorded its stats; they're now put back to what they
  were before. Strategies hear of such a refusal through the new optional
  `ContextStrategy.noteRequestRefused` (#593).
