- A compression-quarantine alarm that was up when the store closed now ends
  with its all-clear (the stderr line, and the handler's call with a count of
  0) when the quarantine was cleared before the new instance's first check
  (#377). The open episode is kept in the store, in the new state
  `<namespace>/autobio:compression-quarantine-alarm`, by branch; an audit-only
  open neither takes it up nor writes it. A store from an earlier release holds
  none, so an alarm raised before the update gets no all-clear this way.
- While no compression-quarantine alarm is up, tick checks the quarantine once
  per `quarantineAlarmIntervalMs`, not every time (#377). After a load, a failed
  read, or a chunk the strategy quarantines itself, the next tick still checks.
  The alarm for a chunk that another instance on the same store quarantines can
  come up to an interval later than before.
