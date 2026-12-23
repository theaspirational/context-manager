- `planCacheMarkers(entries, previousKeys)` (type `CacheMarkerPlan`): the
  message-level cache placement `WindowedPassthroughStrategy` uses, exported
  for a strategy that renders its own entries. Given the previous committed
  request's keys, or null, it returns this request's keys and the indexes to
  mark, at most two: the end of the unchanged prefix and the last entry. It
  changes neither argument, so a preview can plan without marking or
  committing. The stock strategies' markers are unchanged.
