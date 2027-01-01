- `planControlledFrontier`'s `folded` and `expanded` compare the plan with the
  frontier passed as `previous`. They compared it with that frontier after the
  changes every plan must make, such as un-folding chunks now in the raw zone,
  so a turn that made such a change could report `false` for it.
  `replayControlled` counts those turns in `foldEvents`.
