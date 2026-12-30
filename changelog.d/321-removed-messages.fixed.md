- With `AutobiographicalStrategy` and strategies built on it that keep chunk
  records, a message removed from the store, or hidden by the view's filter,
  while its chunk waits to be compressed is left out of the requests for that
  chunk's summary, so its text doesn't get into it (#321). A chunk with too
  little left for a model call, or nothing a summarizer can use, gets a short
  note instead.
  - The strategy looks at what is left each time it takes a chunk up. A
    message removed after that can still be in that attempt's later requests
    (rewrites, splits, fallbacks) and in the summary, as before.
  - A chunk the summarizer refused is asked about once more when it has lost a
    message since.
  - The summary still lists the removed message's id among its sources.
  - `KnowledgeStrategy` keeps no chunk records and doesn't change (#566).
