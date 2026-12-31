- With `AutobiographicalStrategy` and strategies built on it that keep chunk
  records, a message removed from the store while its chunk waits to be
  compressed is shown to the summarizer as "[This message was deleted.]", so
  that its text doesn't get into the summary (#321).
  - Only the request changes. The chunk, its splits, sources and retries, and
    the hash of an exported work item go by the chunk as it was cut. A refused
    chunk isn't tried again because a message of it was removed.
  - It is looked up before every call. A message removed while a call is out
    can still be in that call's summary.
  - Tool calls and tool results of a removed message are still sent, with what
    they hold, so that a call and its result stay together.
  - A message hidden by the view's filter is sent as before. So is a removed
    one when the store's listing can't be read, with a warning.
  - `KnowledgeStrategy` keeps no chunk records and doesn't change (#566).
