- With `AutobiographicalStrategy` and its subclasses, a live compile refused as
  over `requestLimitTokens` now leaves `getRenderStats()` describing the last
  successful live compile, or `null` before one, not the refused selection.
  This happened with `positionedRecallPairs: false` and `adaptiveResolution`
  off. Strategies hear of such a refusal through the new optional
  `ContextStrategy.noteRequestRefused` (#593).
