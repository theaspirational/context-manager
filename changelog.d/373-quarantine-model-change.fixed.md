- A chunk the compression model refused in three request shapes is tried again
  after `compressionModel` changes (#373). The cap of three
  (`CHUNK_QUARANTINE_SHAPE_CAP`) now counts each model's refusals apart, also
  where a provider's policy block moves the chunk to
  `compressionFallbackModel`. Going back to an earlier model doesn't start its
  count again. `inspectCompressionRefusalQuarantine()` counts the same way in
  `countsTowardShapeCap` and `sameRegimeRecords`.
