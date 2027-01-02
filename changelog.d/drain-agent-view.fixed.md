- `drain-autobiographical`, `one-shot-zero-recall-surgery` and `external-memory`
  open a store through the view agent-framework gives its agent, so a message it
  hides (a tuned-out channel's, say) no longer stops the first two with
  `StoreTopologyError`, costs the agent a summary, or reaches its memory or an
  exported request (#611). The drain and `external-memory export-request` say
  how many they left out; the drain's start line has it as `hiddenMessages`.
  - The store doesn't hold a `viewFilter` of the host's own, and the scripts say
    so. The drain and the surgery compress nothing where they would chunk
    messages no record owns inside a summary or a waiting chunk, as such a
    filter leaves them, or where most chunk records hold no message the agent
    sees (`stopped: "not-started"` in the drain's finish line).
  - `scan-think-echo`, `repair-think-echo`, `export-picker-inputs`,
    `dump-compression-prompt` and `prep-faithfulness-check` open such a store
    too, and no longer drop its summaries or chunk what was hidden. They read
    the stored messages, hidden ones included, and the last three can still
    write what any open does (see `auditOnly`).
- The documentation of `viewFilter` says what loosening or removing a filter
  does to an existing store (#611), and that of `auditOnly` that such an open
  writes chunk records for a store that has summaries but none.
