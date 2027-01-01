- **Host operators:** `mergeThreshold` must now be a whole number of at least 2.
  Making an `AutobiographicalStrategy` or `KnowledgeStrategy` with any other
  value throws a `TypeError`, and so does `previewContext` with one as an
  override (#285). At 0 or 1 a merge of fewer than two
  summaries was queued and refused as crossed, and `getCompressionDebt()` read
  `critical`.
  - **Who needs to act:** a host or recipe that sets `mergeThreshold` to 0, 1, a
    negative number, a fraction, `NaN`, `Infinity` or a string such as `"6"`.
  - **Migration:** set a whole number of at least 2, or leave it out for the
    default of 6. Nothing to clear by hand: a topology refusal of fewer than two
    summaries, stored by a run at 0 or 1, no longer counts as a crossed merge,
    and the next open with `hierarchical` on removes its record (with it off,
    the next `tick` does; an `auditOnly` open keeps it). Before, the record of
    an empty group stayed, and `getCompressionDebt()` read `critical`, until an
    operator cleared it.
  - **Unchanged:** the default, every whole number of at least 2, and the store
    format.
