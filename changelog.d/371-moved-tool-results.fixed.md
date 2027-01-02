- With `AutobiographicalStrategy` and `KnowledgeStrategy`, two results of one
  reply's tool calls, stored as two messages, were sent in reverse order,
  followed by a user message reading
  `[tool result moved during context repair]`, which the model read (#371).
  Where pairing repair moves a result, or adds a stub, into a message that
  holds results, they now go in their calls' order. A message a move leaves
  empty is dropped where it directly follows the one that took its results,
  under the same participant, and the compiled message lists it among its
  sources.
  - Where one message makes several calls with the same id, the further
    results gathered for that id still go in the order they came.
  - Any other message a move leaves empty still gets the placeholder, such as
    one with a message or a recall pair between it and its call.
  - Where this changes the request, cached prefixes past the first change
    can't be reused until the new form is cached. On a model that binds
    thinking to the request that produced it, stored replies whose binding
    crosses that change may be sent without their thinking.
