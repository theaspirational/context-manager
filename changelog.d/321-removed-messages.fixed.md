- A message removed from the store, or no longer shown by the view's filter,
  is in no compression or merge request built after it leaves (#321).
  - A chunk holding it is rebuilt from the messages it still has before its
    request. A compression or merge under way when it leaves makes no further
    call whose request carries it, whether to be summarized or as the history
    before it; a call that carries only the chunk still goes out when the
    message was in the history before it. The chunk is then compressed, and
    the merge built, again without the message.
  - Each such discard of a compression writes a
    `compression:removed-message-discarded` entry to the compression log
    (`CONTEXT_MANAGER_COMPRESSION_LOG`).
  - The strategy checks before each call it makes, so a request the transport
    already holds, such as one membrane sends again after a rate limit, goes
    out with the messages it was built with. The answer to a request sent
    before the message left is kept, as a summary written before it left is.
- A compile in the hierarchical strategy, and the label of a combined recall
  pair, place a summary whose first message was removed at its first message
  still in the store. Where the host never calls `presentRows`, such a summary
  used to go after every newer one.
- After `resetHeadWindow()`, removing one message and adding another between
  two compiles no longer starts the head one message late (#299). Where the
  message the head starts at is itself removed, the head starts at the latest
  topic transition still in the store, or at the opening when there is none,
  as it does after a restart.
