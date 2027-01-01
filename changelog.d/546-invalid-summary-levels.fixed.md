- `kv-unified` refuses a store where a summary on a chunk's chain has a level
  that isn't a safe non-negative integer (1.5, `NaN`, `Infinity`, 1.5e21), as
  it already refuses levels that don't rise. Such a level passed the forest's
  check, and the solvers, which index arrays by level and compare levels as
  text, could then choose differently from each other. `CanonicalForestError`
  reports it under the new issue code `invalid-level`, also for an L1, which
  was `invalid-l1-level`, and for a negative level, which was
  `non-increasing-level`. Nothing in this package writes such a level; an
  imported or hand-edited store can hold one (#546).
