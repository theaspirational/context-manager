- `kv-unified` no longer runs into the label ceiling on stores with
  gap-bearing summaries, pins or locks while the provider cache still matches
  (#131). The search kept apart every combination of the units it was holding
  back, so its label count could double with each such summary, and the compile
  fell back to the minimum-token cut. It now keeps apart only what can still
  change which cache marker is reached. With approximation buckets on, it can
  choose another layout than before, within the error bound it reports, and
  that bound can be larger or smaller than before.
