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
  - A result that used to be dropped now takes the room it was already counted
    for. Where this changes the request, cached prefixes past the first change
    can't be reused until the new form is cached.
