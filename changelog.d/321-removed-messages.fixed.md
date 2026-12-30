- With `AutobiographicalStrategy`, a message removed from the store, or no
  longer shown by the view's filter, is in no compression, merge or
  transition-summary request sent after it leaves (#321).
  **`KnowledgeStrategy` doesn't change, here or in the entries below:** its
  summarizer can still be sent a removed message, and its summary can still
  name it. It keeps no chunk records, and with this change it could write a
  store it can't open again (#566).
  - For an indexed window the check also rejects a row retracted and presented
    again since the request read it. If the window was first recorded while the
    chunk waited or the request was in flight, a retry can still send the old
    text, even with one manager.
  - Every request is checked once more as it is sent. One that carries such a
    message isn't sent: the chunk or merge stays queued and its request is
    built again without it. Each such discard of a compression writes a
    `compression:removed-message-discarded` entry to the compression log
    (`CONTEXT_MANAGER_COMPRESSION_LOG`).
  - The summary of a chunk that lost messages names as its sources only
    those still there when its compression began, so the missing IDs alone no
    longer prevent a merge with adjacent summaries. The work
    `exportMemoryRequest()` describes for such a chunk names the same messages.
    A chunk with none left gets no summary and is no longer pending.
  - A request already handed to membrane goes out with the messages it was
    built with: during the host's `beforeRequest` hook, which membrane awaits
    before it sends, and when membrane sends it again, as after a rate limit.
- Removing the first or last message of a summary whose merge is queued no
  longer leaves `getCompressionDebt()` at `critical` (#510). The merge leaves
  the queue without a quarantine record, and the summaries beside it can still
  merge. A merge across other messages is still refused and recorded. A record
  an earlier version wrote stays until `clearMergeQuarantine()`.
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
