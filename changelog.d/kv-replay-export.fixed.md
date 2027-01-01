- `scripts/export-kv-replay-metadata.mjs` no longer stops with `TypeError:
  Cannot read properties of undefined (reading 'dryRun')` before writing its
  output. It loads the store's calibration as a dry adaptive select does: the
  exported token costs use the multiplier that load decides on, which isn't
  always the stored one, and no calibration record is written (#388).
