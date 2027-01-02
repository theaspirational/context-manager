- **`readOnlyAudit`** (strategy option, off by default) audits a store without
  writing the load's repair (#329). An `auditOnly` open still repairs what
  readers can't use and stores the repair, so an audit changed the store it
  looked at. With `readOnlyAudit`, which also sets `auditOnly`, the load makes
  the same repair in memory and the strategy writes nothing: no summaries,
  summary-id counter, chunk records, merge queue, merge quarantine, pins or
  new state slots. A quarantine alert still pending isn't sent.
  - The load-repair report lists the summaries holding text that the repair
    drops, as at any load, with `readOnly: true`. A log line names each repair
    and says that it wasn't written. The store's next ordinary open makes it.
  - After the load, a compile needs `dryRun: true`, any call that would change
    the strategy's state throws, and `tick` does nothing.
  - Opening a Chronicle store still takes its lock and may rewrite its index
    files, and `ContextManager.open` still registers its own slots in a store
    without them.
  - `auditOnly` is unchanged. `StoreTopologyError`'s message now names
    `readOnlyAudit` as the way to inspect a refused store.
- `audit-topology` opens the store with `readOnlyAudit`, so it no longer writes
  the repair. It lists the summaries the next ordinary start would drop
  (`loadRepair` under `--json`, null when there are none). Its exit codes are
  unchanged.
