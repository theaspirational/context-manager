- **Host operators:** `mergeThreshold` must now be a whole number of at least 2.
  Making an `AutobiographicalStrategy` or `KnowledgeStrategy` with any other
  value throws a `TypeError`, and so does `previewContext` with one as an
  override (#285). At 0 or 1 a merge of fewer than two
  summaries was queued and refused as crossed, and `getCompressionDebt()` read
  `critical`.
  - **Who needs to act:** a host or recipe that sets `mergeThreshold` to 0, 1, a
    negative number, a fraction, `NaN`, `Infinity` or a string such as `"6"`.
  - **Migration:** set a whole number of at least 2, or leave it out for the
    default of 6. A store that ran at 0 or 1 can still hold the refusals, and at
    0 the refusal stays, keeping `getCompressionDebt()` at `critical`. Clear
    each record that `getMergeQuarantineStatus()` lists with fewer than two
    `sourceIds`, with `clearMergeQuarantine(record.key)`.
  - **Unchanged:** the default, every whole number of at least 2, and the store
    format.
