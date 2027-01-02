- `audit-topology` no longer reports a store clean that a start refuses
  because a summary spans messages no chunk record owns (#385). The topology
  audit of an `auditOnly` load now counts the messages a start under the same
  settings would chunk as owned, so it finds the holes that start finds. It
  records none of those chunks and keeps none queued. (`KnowledgeStrategy`,
  which stores no chunk records, chunks and queues as in any open, as before.)
  - An `auditOnly` open under `topologyPolicy: 'reject'` (the default) now
    throws `StoreTopologyError` for such a store. Under `'report'` the hole
    is listed, and `getCompressionDebt()` reads `critical`, as for any
    violation. `external-memory` and `inspect-store` open stores that way, and
    don't know what the agent hides: the line they log for such a hole says so.
  - Which messages a start chunks depends on the resident's settings, which
    the store doesn't hold. `audit-topology` and `repair-topology` take the
    main ones as `--head-window-tokens`, `--recent-window-tokens` and
    `--target-chunk-tokens`, with the strategy's defaults, and print the
    values they used.
  - Messages no chunk owns whose metadata says agent-framework hides them from
    the agent (tuned-out channels, suppressed messages, other agents' stored
    injections, old reasoning-loss notices) still count as no hole, since the
    agent's start never chunks those. Both scripts print how many they left
    out (`hiddenMessages` in `audit-topology --json`). An open that sees them,
    as `drain-autobiographical` does, can still refuse the store. What another
    `viewFilter` hides the store doesn't say, so a hole of such messages
    counts.
  - The check `repair-topology --apply` makes of what it wrote counts what a
    start would chunk too, so it exits 2 where it printed VERIFIED for a store
    with such a hole, and says what to do next. Like `audit-topology`, it reads
    the shared `messages` slot, not one `--messages-state` names.
- After a branch switch, `AutobiographicalStrategy` no longer places its head
  and recent windows by the messages the previous branch's chunks owned, as it
  could where both branches had as many chunks and summaries.
