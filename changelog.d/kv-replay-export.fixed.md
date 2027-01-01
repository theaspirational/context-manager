- `scripts/export-kv-replay-metadata.mjs` no longer stops with `TypeError:
  Cannot read properties of undefined (reading 'dryRun')` before writing its
  output. It loads the store's calibration as a dry select does: the exported
  token costs use the stored multiplier, and no calibration record is written
  (#388).
