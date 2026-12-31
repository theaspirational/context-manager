- `kv-unified` can need far fewer labels on stores with gap-bearing summaries,
  pins or locks while the provider cache still matches (#131). The search kept
  apart every combination of the units it was holding back, so its label count
  could double with each such summary, and past `labelCeiling` the compile
  fell back to the minimum-token cut. It now keeps apart only what can still
  change which cache marker is reached. A search that still passes the ceiling
  falls back as before. With approximation buckets on, it can choose another
  layout than before, within the error bound it reports, and that bound can be
  larger or smaller than before.
