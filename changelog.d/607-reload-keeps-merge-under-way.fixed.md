- When the autobiographical strategy reloads its state for another manager's
  change while one of its own merge requests is out, the answer again reaches
  the merge's queue entry: a written merge leaves the queue, and a refused or
  rejected one counts toward `mergeAttemptLimit` (#607). Where another manager
  changed that entry meanwhile, the answer still leaves it alone.
