- **Hosts that read `getCompressionDebt()`:** the report no longer answers
  `healthy` when chunks are pending and none of them has a readable time
  (#281). It can't say how long they have waited, so its state is now
  `unknown`. A quarantine still makes it `degraded`, and crossed ownership
  `critical`.
  - Unless the quarantine ledger can't be read either, `error` and `failure`
    are absent in this case, since no read failed: `pendingChunks` is above 0
    and `oldestPendingAgeMs` is `null`. A host that shows `error` beside
    `unknown` should expect it to be missing.
  - `scripts/audit-topology.ts` says so in a line under its summary.
  - **Unchanged:** a report with at least one pending chunk it can date.
