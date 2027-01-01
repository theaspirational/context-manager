- `compressionSplitFallback` now splits a chunk only once its source-only
  request is refused, as the option's doc says (#394). The split also ran when
  that request ended in a provider error, or in an answer that was cut off,
  empty or a tool call, and sent the chunk again in pieces.
  - Such a chunk now stays raw and is quarantined, as with the option off. Some
    of these chunks were summarized from their pieces before.
  - The same holds for a chunk whose source-only result was stored before a
    restart or an upgrade.
  - A network error or overload still pauses compression and is retried, as
    before. Where the source-only request keeps failing while other compression
    succeeds on the same model, so that its failures decide it, no piece is
    sent either.
