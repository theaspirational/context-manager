- With the `flat-profile` or `oldest-first` folding strategy, a pin over most
  of an already folded chunk makes fewer compiles throw `OverBudgetError`
  (#568). The memory then stands for only the few unpinned messages and can
  cost more than they do, and these solvers never undid a fold. Now, before
  such a compile is refused, it is tried once more with the folds that cost
  more than what they replace undone, back to a smaller memory or to the
  messages themselves. The result must still pass the other checks, so a
  request limit that leaves no room for tool-result stubs can still refuse it.
  The fold levels of that try are not saved, so a compile that succeeded
  before still does, with the same folds, and `lockChunk` still keeps a
  message's level. A compile whose `thinkingBinding` binds is not tried
  again and is refused as before.
