- **Hosts on `PassthroughStrategy` (the default) or
  `WindowedPassthroughStrategy` that don't handle `OverBudgetError`:** a
  compile can now throw it where it used to send a request (#560). That is
  when the newest message answers a tool call in an earlier message, and
  doesn't fit the budget together with every message back to that call, or to
  an earlier one where pairs overlap. The request used to go out with a tool
  result without its call or, from `PassthroughStrategy`, with no message.
  **Migration:** catch `OverBudgetError` around `compile()`. Then raise the
  budget, or, where the error's `clearedBy` names `newer-message`, add one that
  fits and doesn't answer a refused call: the next compile starts after the
  refused messages.
  **Unchanged:** dry compiles skip this refusal, and a newest message that
  fits together with all of those messages compiles as before.
