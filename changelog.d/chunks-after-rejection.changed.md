- `compactTranscript`: when the summarizer rejects every shrunken one-call
  request as too long, the span is now summarized in chunks (whole exchanges,
  oldest first, each call folding the next chunk into the running summary of
  the ones before it), starting below the smallest size it rejected, before
  `fallbackModel` and the summary without a model. Before, the model path gave
  up there. Chunking is only for a span that does not fit in one call.
