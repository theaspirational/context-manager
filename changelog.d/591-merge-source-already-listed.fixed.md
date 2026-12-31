- A summary whose parent pointer was cleared, while a stored summary one level
  up still lists it, is no longer merged or carried into a second parent. The
  next open used to drop the first parent, and its paid text with it (#591).
  A merge that meets such a summary is skipped, and the summary gets its
  pointer back.
