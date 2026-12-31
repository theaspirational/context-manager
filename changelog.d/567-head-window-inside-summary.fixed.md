- `kv-unified` no longer refuses a compile with `CanonicalForestError` because
  the head window lies inside a summary (#567), as it can when a store is
  opened with a larger `headWindowTokens` after a topic reset. Where the
  request fits only with such a summary, it is sent beside the head, as
  `kv-stable` sends it, so the head's messages can go out twice. Any other gap
  in a summary is still refused. The other adaptive strategies now report
  their floor (`floor=`) on such a compile too.
