- `kv-unified` no longer refuses a compile with `CanonicalForestError` because
  the head window lies inside a summary (#567), as it can when a store is
  opened with a larger `headWindowTokens` after a topic reset. When the plan
  without such summaries fails, they can be sent beside the head, as with
  `kv-stable`, so the head's messages can go out twice. With both gap options
  off, a gap with a message outside the head window, or one the summary wasn't
  written over, is still refused. The other adaptive strategies now report
  their floor (`floor=`) on such a compile too.
