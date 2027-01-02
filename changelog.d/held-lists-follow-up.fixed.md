- A strategy no longer takes its own summary list or chunk records for the
  stored ones after an edit or a mark that threw partway, or, for the summaries,
  after a failed revision read of a stored `null`. Where a host gave another live
  summary the id of a merge's source (`getSummary` hands out the strategy's own
  entries), a carry or a merge marks the source, not that other summary.
