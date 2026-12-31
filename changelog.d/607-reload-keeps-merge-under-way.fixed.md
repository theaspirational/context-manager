- When the autobiographical strategy takes up another manager's changes while
  one of its own merge requests is under way, that merge now keeps its place in
  the queue: once written it leaves the queue, and a refused or failed attempt
  counts toward `mergeAttemptLimit` (#607). A merge that failed and waits behind
  the others stays there across such a reload.
