- The docs for `speculativeProduction` now say what it does, what it costs and
  when to turn it off (#25). Merges into L2 and L3 run ahead of need whether it
  is on or off; it adds L4 and above (and, with `carryStrandedSummaries`,
  carries above L1). Turn it off only where the history will fit the budget
  with nothing folded deeper than L3: what a compile asks for in its place may
  not get it there. No behavior change: the default stays on with
  `adaptiveResolution`.
