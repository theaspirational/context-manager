- With `AutobiographicalStrategy`, a compile is no longer refused at any budget
  (`UncoveredDropError`, or `OverBudgetError` with `adaptiveResolution`) because
  the recent window starts on the second or a later result of one message's
  calls, each result stored as its own message. Such a compile is made again
  with the window starting at that message, and sent if it fits (#565). Every
  other compile, and what is compressed, is unchanged. Still refused:
  `KnowledgeStrategy`, the `kv-unified` solver, a call in the head window, calls
  stored one to a message, and results with anything but results between them
  and their calls.
