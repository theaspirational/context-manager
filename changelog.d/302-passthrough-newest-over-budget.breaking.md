- **Hosts that compile with `PassthroughStrategy`, the default:** a compile
  whose newest message doesn't fit the budget now refuses with
  `OverBudgetError`, as `WindowedPassthroughStrategy` does, instead of
  leaving out the whole conversation without an error (#302). A provider can
  refuse an empty request for a reason that doesn't name the budget.
  - **Who needs to act:** a host that takes an empty compile for a message over
    the budget, or that doesn't handle `OverBudgetError` from this strategy.
  - **Migration:** catch `OverBudgetError`. Its `clearedBy` names
    `newer-message`: a newer message that fits clears the refusal, unless a
    tool result in it answers a call in what was refused, or before it. So does
    enough room for the refused message under both the budget and any
    `requestLimitTokens`. When `reserveForResponse` leaves no room at all,
    `clearedBy` is empty, and only a larger budget or a smaller reserve helps.
    A subclass that overrides `select` passes its fourth argument on to
    `super.select`: without it, a dry compile is refused too.
  - **Unchanged:** a compile whose newest message fits, one of an empty window,
    and a dry compile, which still returns none of the conversation here. With
    system changes in the window, this was refused already.
