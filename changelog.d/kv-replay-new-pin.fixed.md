- `scripts/replay-kv-unified-messages.mjs` no longer stops with `frontier
  selects disallowed L0` (or another level) on a store with a pin set since the
  last compile, or with a fixed-level pin over a capped one. For overlapping
  pins, export the metadata again. A store whose recent window the strategy
  holds at its last chunk still can't be replayed as it is, but
  `scripts/export-kv-replay-metadata.mjs` now says so, and names the
  `recentWindowTokens` to capture and export it with instead (#612).
