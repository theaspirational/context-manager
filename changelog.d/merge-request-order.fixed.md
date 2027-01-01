- A merge request gives the history before the summaries it merges in the
  order it happened, as a compression request does (#320). It sent every
  recalled summary first and then the messages no summary covers, so the model
  could read an older message as coming after a memory of something later. A
  tool call and a result sent right after it stay together as before, with no
  memory put between them for this. A merge of level-2 summaries or higher
  also shows the summaries under each in that order, where a store from an
  older version lists them in another.
  - Apart from that last case, a request is unchanged when summaries cover
    every message between the head window and the merged history.
  - A group of summaries refused earlier stays as it was: this doesn't send it
    again. `clearMergeQuarantine` does, in the new order.
