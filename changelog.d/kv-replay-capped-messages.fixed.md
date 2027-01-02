- `scripts/replay-kv-unified-messages.mjs` no longer stops with `exported costs
  differ from fixture` on a store with a message that `maxMessageTokens` cuts.
  `scripts/export-kv-replay-metadata.mjs` now writes each message's raw cost as
  the strategy prices it (`rawTokens`), and the replay uses that instead of
  estimating the cut itself. Export the metadata again: the replay refuses a
  file without `rawTokens` (#610).
