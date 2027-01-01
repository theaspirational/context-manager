- `compressionSplitFallback` now splits a chunk only once its source-only
  request is refused, as the option's doc says (#394). The split also ran when
  that request ended in a provider error, or in an answer cut off or empty, and
  sent the chunk again in pieces.
  - Such a chunk now stays raw and is quarantined, as with the option off. Some
    of these chunks were summarized from their pieces before.
  - The same holds for a chunk whose source-only result was stored before a
    restart or an upgrade.
  - A network error or overload still pauses compression and is retried, as
    before. Only one that ends the source-only request, such as an outage that
    persists, now keeps the split from running.
