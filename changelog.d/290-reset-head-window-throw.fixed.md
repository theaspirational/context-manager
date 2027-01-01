- When the strategy's own `resetHeadWindow` throws,
  `ContextManager.resetHeadWindow()` now rejects with an error that names the
  transition message it stored, and says that the head window wasn't reset and
  that a later call adds another transition message (#290). It rejected with
  the strategy's bare error, so a caller that took it for "nothing happened"
  and tried again stored a second transition. The strategy's error is now the
  rejection's `cause`, and its message is part of the new one: a host that
  checks the error's class or its own fields reads them from `cause`.
