- With `AutobiographicalStrategy` and `KnowledgeStrategy`, a tool result sent
  more than seven messages after its call was dropped from the request, and the
  call got a stub saying its result isn't shown (#319). This could happen after
  `resetHeadWindow()`, with a call kept in the head and its result sent after
  the older history, and where a reply's results are stored as eight or more
  messages. Pairing repair now finds the result anywhere after its call and
  moves it up to the call.
  - A call gets the stub where its result isn't sent after it, such as one
    that is folded into a summary.
  - Where tool call ids repeat, the stored conversation decides which call a
    moved result answers. Before, a call could get a later call's result where
    that later call was folded.
  - A result that used to be dropped was already counted in the window's
    estimate, so the request grows by it and the plan doesn't. Where this
    changes the request, cached prefixes past the first change can't be reused
    until the new form is cached. That happens once more when the result is
    folded into a summary and the stub takes its place.
  - The estimator's calibration starts pricing epoch 8. A multiplier learned
    while results were dropped is too low for the requests now sent, and a
    store doesn't tell whether any were. So any store where a result answers a
    call in an earlier message, which is nearly every one with tool calls,
    discards a multiplier from an earlier epoch once. It restarts from a
    provisional 1, which the first provider sample the sanity band accepts
    replaces. Until then the window is priced at 1 and can fold differently.
    Other stores keep theirs, unless an earlier epoch's rule discards it.
