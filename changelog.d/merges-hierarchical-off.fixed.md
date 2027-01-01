- With `hierarchical: false`, where `tick` runs no merge, queued merges no longer
  count as pending (#397): `getStats().pendingMerges`,
  `getProgressSnapshot().mergeQueueLength` and `pending.merges` in the render
  stats are 0. A host that ticked until `pendingMerges` was 0 never finished.
  Merges still queue, and run once the setting is on.
