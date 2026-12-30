- With `AutobiographicalStrategy` and strategies built on it that keep chunk
  records, a message removed from the store, or hidden by the view's filter,
  while its chunk waits to be compressed is left out of the chunk's first
  request, so its text doesn't get into the summary (#321). A chunk with too
  little left for a model call, or nothing, gets a short note instead.
  - Checked once, at the chunk's first request. A message removed while that
    request is out, or before a retry of it, can still be sent and summarized,
    as before.
  - The summary still lists the removed message's id among its sources.
  - `KnowledgeStrategy` keeps no chunk records and doesn't change (#566).
