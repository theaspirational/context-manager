- A committing `kv-unified` compile no longer throws `RangeError: Invalid time
  value` when its `kvUnifiedContinuityRelaxation` has an `expiresAt` that a
  `Date` can't represent, such as `Number.MAX_SAFE_INTEGER`. Such a relaxation
  is now invalid, also in a dry run: continuity stays at 1, and a committing
  compile logs the rejection (#348).
