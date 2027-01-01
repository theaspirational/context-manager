- A `kv-unified` compile no longer throws `RangeError: Invalid time value` when
  its `kvUnifiedContinuityRelaxation` has an `expiresAt` past the range of a
  `Date`, such as `Number.MAX_SAFE_INTEGER`. The relaxation applies, and its
  `[kv-continuity-relaxation]` line gives that `expiresAt` as the number (#348).
