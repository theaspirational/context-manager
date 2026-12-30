- **Hosts that compile with `PassthroughStrategy`, the default:** a compile
  whose newest message doesn't fit the budget now refuses with
  `OverBudgetError`, as `WindowedPassthroughStrategy` does, instead of
  returning no messages (#302). The empty request then failed at the provider
  for a reason that didn't name the budget.
  - **Who needs to act:** a host that takes an empty compile for a message over
    the budget, or that doesn't handle `OverBudgetError` from this strategy.
  - **Migration:** catch `OverBudgetError`. Its `clearedBy` names
    `newer-message`: a newer message that fits clears the refusal, unless a
    tool result in it answers a call in what was refused. A larger budget
    clears it too, or a larger `requestLimitTokens` where that is the tighter
    of the two. When `reserveForResponse` leaves no room at all, `clearedBy`
    is empty, and only a larger budget or a smaller reserve helps.
  - **Unchanged:** a compile whose newest message fits, one of an empty window,
    and a dry compile, which still returns no messages here. With system
    changes in the window, this was refused already.
