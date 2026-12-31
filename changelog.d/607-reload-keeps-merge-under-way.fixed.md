- When the autobiographical strategy reloads its state for another manager's
  change while one of its own merge requests is out, and the merge is then
  written, its entry now leaves the merge queue, and a quarantine record the
  other manager wrote for the same group is cleared (#607).
