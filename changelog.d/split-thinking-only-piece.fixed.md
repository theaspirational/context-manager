- With `compressionSplitFallback` on, a piece whose answer is only a literal
  `<thinking>` block is no longer kept as the memory of that piece (#336). The
  summary then held the model's scratch text, or covered messages it said
  nothing about.
  - Each piece's answer is now read as a whole chunk's is: a leading
    `<thinking>` block is left out, in every piece and not only the first. With
    `recoverLiteralThinkingWrappedCompression` on, the memory inside a wrapper
    is kept, for every piece too.
  - A piece with nothing left is handled as one with no text already was: it is
    halved again, and a single message gets the placeholder where
    `compressionSplitPlaceholder` is on. Otherwise the chunk stays raw and is
    quarantined, where it could be summarized before.
  - A split that ends on an empty answer is recorded with the outcome
    `unusable_empty`, not `refusal`, and each placeholder in the summary's
    `stitched.parts` has the `outcome` of the answer it stands for. The
    compression log gives the size of a discarded answer, not its text.
  - Summaries already stored are not changed.
