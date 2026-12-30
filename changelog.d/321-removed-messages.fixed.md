- A message removed from the store, or no longer shown by the view's filter,
  is in no compression, merge or transition-summary request sent after it
  leaves (#321). Nor is one taken out of the window and presented again,
  edited or not, in a request built before that. One that another instance on
  the same store took out, edited and presented again while its chunk waited
  here isn't sent as it was either, except where the window was first written
  down during that wait (by the store's first `presentRows` or `retractRows`):
  its older text can then still be sent and summarized, as before.
  - Every request is checked once more as it is sent. One that carries such a
    message isn't sent: the chunk or merge stays queued and its request is
    built again without it. Each such discard of a compression writes a
    `compression:removed-message-discarded` entry to the compression log
    (`CONTEXT_MANAGER_COMPRESSION_LOG`).
  - The summary of a chunk that lost messages names as its sources only
    those still there when its compression began, and it merges with the
    summaries beside it. The work `exportMemoryRequest()` describes for such a
    chunk names the same messages. A chunk with none left gets no summary and
    is no longer pending.
  - A request already handed to membrane goes out with the messages it was
    built with: during the host's `beforeRequest` hook, which membrane awaits
    before it sends, and when membrane sends it again, as after a rate limit.
- Whether a chunk already has a summary is read from the summaries the store
  holds, by the messages still there. Two strategy instances on one store that
  chunked the same messages differently, as after a removal between them, no
  longer write two summaries over one message. An instance whose chunk another's
  summary covers only in part leaves the chunk raw, with the overlap error in
  the log, as it did where it knew that summary.
- A summary whose write to the store fails is no longer held in memory, where
  its chunk could be marked as summarized by it. The chunk is asked for again.
- With `KnowledgeStrategy`, the messages of a chunk that lost one after it was
  summarized are no longer sent raw beside the summary by the next compiles,
  and an open under `topologyPolicy: 'reject'` no longer refuses a store for a
  merged summary over such a chunk.
- A compile in the hierarchical strategy, and the label of a combined recall
  pair, place a summary whose first message was removed at its first message
  still in the store. Where the host never calls `presentRows`, such a summary
  used to go after every newer one.
- `getCompressionDebt()` no longer counts the chunk the holdback keeps at the
  live edge (`l1HoldbackChunks`) as pending because an older chunk, already
  done, lost its first or last message.
- After `resetHeadWindow()`, removing one message and adding another between
  two compiles no longer starts the head one message late (#299). Where the
  message the head starts at is itself removed, the head starts at the latest
  topic transition still in the store, or at the opening when there is none,
  as it does after a restart.
