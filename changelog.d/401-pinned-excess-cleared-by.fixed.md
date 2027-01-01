- Under adaptive resolution, an over-budget refusal no longer names
  `compression` in `clearedBy` when the messages pins keep raw are over the
  budget by themselves, or together with the head and recent windows and the
  system changes, so a host doesn't wait for compression that can't make the
  compile fit (#401). `previewContext` says the same. The hierarchical path
  (the default) is unchanged, and so is what a compile sends and when it
  refuses.
