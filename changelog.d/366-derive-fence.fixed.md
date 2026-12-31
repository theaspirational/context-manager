- `ContextManager.derive` now refuses after `close()`, and while the manager's
  strategy initialization is pending or failed, with the errors `fork` throws
  there, and makes no branch (#366). Before, it could make the branch and
  return a child: after `close()` on a store the host still held open, and
  while initialization was pending or failed on any open store.
  `AutobiographicalStrategy` usually refused a default derive at the head,
  with its own error. After a failed initialization, recover with
  `switchBranch()` or `setStrategy()`, then derive. Children already derived
  are unaffected.
