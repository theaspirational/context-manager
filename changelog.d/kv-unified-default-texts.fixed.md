- The error for `foldingStrategy: 'kv-unified'` without a `kvUnified` block no
  longer says that live defaults are forbidden: it says that the required
  fields must be set, and names some of the optional ones' defaults (#380). The
  docs of the hysteresis certificate, which a strategy built from a recipe has
  on by default, now say that at `adoptEpsilon: 0` it declines every compile
  unless `thinkingLambda` adds a change cost. No default or solver behaviour
  changes.
