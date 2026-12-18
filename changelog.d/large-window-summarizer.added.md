- `largeWindowModel` on `compactTranscript` and `CompactingStrategy`: a
  summarizer with a larger window, tried for the whole span in one call before
  the span is cut into chunks. Of `model` and `largeWindowModel`, the one that
  fits the span with less reduction goes first (`model` on a tie), then the
  other, each with its shrink ladder. Only when neither fits is the span
  summarized in chunks of whole exchanges, oldest first, each call folding the
  next chunk into the running summary of the ones before it, with the model
  that has the larger window. `fallbackModel` is still tried once after a
  failure that is not about size.
