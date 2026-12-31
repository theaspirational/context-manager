- A chunk held after three refused request shapes is tried again after
  `compressionModel` changes (#373). The cap (`CHUNK_QUARANTINE_SHAPE_CAP`) now
  counts the shapes refused under each compression model apart. A refusal by
  `compressionFallbackModel` counts under the compression model that was tried
  first, except where a provider's policy block moved the chunk to the
  fallback, which then has a count of its own. Going back to an earlier model
  doesn't start its count again. `inspectCompressionRefusalQuarantine()` counts
  the same way in `countsTowardShapeCap` and `sameRegimeRecords`.
