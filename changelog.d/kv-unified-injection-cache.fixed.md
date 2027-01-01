- `kv-unified` no longer counts on a cached prefix that a `beforeUser` or
  `afterUser` injection has changed (#398). When an injection is new, gone,
  changed or in a new place since the last accepted request, the choice of
  layout now counts what that rewrites. One case is still missed: a layout
  that itself folds the last user message moves the injection, and isn't
  charged for it. `compile` passes the strategy these injections with their
  positions as `SelectOptions.placedInjections`; a host that previews a compile
  with injections passes it too. After the upgrade, a host with such injections
  can count less on cache than is there until its next accepted request.
