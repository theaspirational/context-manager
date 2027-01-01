- kv-unified says why its hysteresis certificate declined and the full solver
  ran (#250): `certificateDeclined=` on the `[plan-vs-actual]` line, after
  `solveMs=`, and in `renderStats.planVsActual`, and
  `KvUnifiedStrategy`'s `lastTimings.certificateDeclined`. The reasons are
  `no-presentation`, `no-epsilon`, `invalid-budget`, `constraint-conflict`,
  `carried-level`, `carried-cut`, `over-budget`, `too-large`,
  `carried-churn` and `bound`, explained in
  `docs/kv-unified-hysteresis-certificate.md`. It is absent where the
  certificate held or is off. What a compile selects is unchanged.
