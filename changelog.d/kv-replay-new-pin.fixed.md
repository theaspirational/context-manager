- `scripts/replay-kv-unified-messages.mjs` no longer stops with `frontier
  selects disallowed L0` (or another level) on a store with a pin set since the
  last compile, or with a fixed-level pin over a capped one. It refuses metadata
  whose pins aren't the captured store's: export it again after a pin changes,
  or for overlapping pins or pins at level 0. A store whose recent window the
  strategy holds at its last chunk, past the head window, still can't be
  replayed as it is, but `scripts/export-kv-replay-metadata.mjs` now says so,
  and names a `recentWindowTokens` setting to use for both the capture and the
  export (#612).
