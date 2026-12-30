- With `AutobiographicalStrategy` and strategies built on it that keep chunk
  records, a message removed from the store, or no longer shown by the view's
  filter, isn't handed to the summarizer any more (#321). Each request is
  checked right before it goes to membrane. One built from a message that has
  left since is discarded, and its chunk or merge is asked for again without
  it. A discarded chunk request writes a
  `compression:removed-message-discarded` entry to the compression log.
  - The summary of a chunk that lost messages before its compression began
    names only the messages left. A chunk with none left gets no summary.
  - Not covered: a request membrane already holds (its `beforeRequest` hook,
    its own retries), and what a summary written earlier says.
  - `KnowledgeStrategy` keeps no chunk records and doesn't change, here or
    below. It can still send and summarize removed messages (#566).
- A compile in the hierarchical strategy, and the label of a combined recall
  pair, place a summary whose first message was removed at its first message
  still in the store. Where the host never calls `presentRows`, such a summary
  used to go after every newer one.
- After `resetHeadWindow()`, removing one message and adding another between
  two compiles no longer starts the head one message late (#299). Where the
  message the head starts at is itself removed, the head starts at the latest
  topic transition still in the store, or at the opening when there is none,
  as it does after a restart.
