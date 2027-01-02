- `audit-topology` no longer reports a store clean that the agent's next start
  refuses because a summary spans messages no chunk record owns (#385). Beside
  its audit of what the stored chunk records and L1s own, which is unchanged,
  it now audits the store as that start would: with the chunks the start would
  cut, in memory only, over the messages agent-framework shows the agent. A
  summary only this second audit names is marked (`onlyAtStart` in `--json`)
  and counts in the exit code.
  - Which messages a start chunks depends on settings the store doesn't hold.
    `audit-topology` and `repair-topology` take the main ones as
    `--head-window-tokens`, `--recent-window-tokens` and
    `--target-chunk-tokens`, with the strategy's defaults, and print what they
    used. Pass the agent's own, or a healthy store can be reported.
  - `repair-topology --apply` makes the same second check of what it wrote. It
    exits 2 where it printed VERIFIED for a store the next start refuses, and
    its header says how to go on.
