- With `AutobiographicalStrategy` and strategies built on it that keep chunk
  records, a message that was removed from the store, or hidden by the view's
  filter, before its chunk's turn to be compressed is left out of the requests
  for that chunk's summary, so its text doesn't get into it (#321).
  - The strategy looks once, when the chunk's turn comes. A message removed
    after that can still be in that turn's later requests (rewrites, splits,
    fallbacks) and in the summary, as before.
  - A removed message with a tool call or a tool result is still sent, as
    before, so that a call and its result stay together. Only when no message
    of the chunk is left is none sent: the chunk gets the existing "quiet
    stretch" note without a model call.
  - A removal can make a refused chunk that is still queued eligible again, as
    a new request. If that run is interrupted, later ticks can retry it,
    paying again for the pieces of a split that had succeeded.
  - The check doesn't shorten the summary's list of sources, which can still
    name the removed message.
  - `KnowledgeStrategy` keeps no chunk records and doesn't change (#566).
