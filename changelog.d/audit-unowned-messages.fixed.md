- `audit-topology` no longer reports a store clean that a start refuses
  because a summary spans messages no chunk record owns (#385). An
  `auditOnly` open now counts the messages a start under its settings would
  chunk as owned when it audits the store's topology, so it finds the holes
  that start finds. It still writes no chunk records and queues no
  compression for them.
  - An `auditOnly` open under `topologyPolicy: 'reject'` (the default) now
    throws `StoreTopologyError` for such a store. Until a host presents rows
    a start does too; after that a start drops the summaries the audit names
    and opens.
  - Which messages a start chunks depends on the resident's settings, which
    the store doesn't hold. `audit-topology` and `repair-topology` take the
    main ones as `--head-window-tokens`, `--recent-window-tokens` and
    `--target-chunk-tokens`, with the strategy's defaults, and print the
    values they used.
  - The check `repair-topology --apply` makes of its result counts those
    messages too, so it exits 2 where it printed VERIFIED for a store with
    such a hole, such as one where messages the repair released stand inside
    a summary, and says what to do next.
