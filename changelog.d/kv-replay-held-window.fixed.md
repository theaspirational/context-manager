- `scripts/replay-kv-unified-messages.mjs` replays two more kinds of store. One
  whose recent window the strategy holds at its last chunk (for example after
  `recentWindowTokens` was raised a little) no longer stops it with
  `reconstructed final raw windows differ`:
  `scripts/export-kv-replay-metadata.mjs` now writes the size the held window
  has, and the replay uses it at every prefix. And a pin set since the last
  compile, or a fixed-level pin over a capped one, no longer stops it with
  `frontier selects disallowed L0` (or another level). Export the metadata of
  such a store again (#612).
