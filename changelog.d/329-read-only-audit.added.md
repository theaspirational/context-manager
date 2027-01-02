- **`readOnlyAudit`** (strategy option, off by default) audits a store without
  writing to it (#329). An `auditOnly` open still repairs what readers can't
  use and stores the repair, so an audit changed the store it looked at. With
  `readOnlyAudit`, which also sets `auditOnly`, the load makes the same repair
  in memory and nothing is written: no summaries, summary-id counter, chunk
  records, merge queue, merge quarantine, pins or new state slots. A quarantine
  alert still pending isn't sent.
  - The load-repair report lists the summaries holding text that the repair
    drops, as at any load, with `readOnly: true`. A log line names each repair
    and says that it wasn't written. The store's next ordinary open makes it.
  - After the load, a compile needs `dryRun: true`, any call that would write
    the strategy's state throws, and `tick` does nothing. Settings kept only
    in memory can still be changed.
  - `ContextManager.open` registers none of its own slots, leaves the message
    slot's snapshot cadence, and refuses a path that holds no store. Opening a
    Chronicle store still takes its lock and may rewrite its index files. What
    a host then asks of the manager itself is written as usual, including a
    history index that a query by time or channel finds missing.
  - `auditOnly` is unchanged. `StoreTopologyError`'s message now names
    `readOnlyAudit` as the way to inspect a refused store.
- `audit-topology` opens the store with `readOnlyAudit`, so it no longer writes
  the repair, slots for a mistyped namespace, or a new store at a mistyped path
  (exit 1). It lists the summaries the next ordinary start would drop
  (`loadRepair` under `--json`, null when there are none). What its exit
  codes mean is unchanged.
