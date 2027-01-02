- The canonical L1 request, its tool_use retries and the plain-prose retry now
  record an answer that isn't kept as the fallback rungs do (#337): a missing or
  unknown `stopReason`, or malformed content, is `provider_error`
  (`malformed_*`), and an answer with no text, unless it is a refusal, is
  `unusable_empty`. So a tool call with no text is now `unusable_empty`, where
  it was `incomplete`. This shows in the quarantine status, its alerts and the
  compression log. Which request is sent next and what is quarantined are
  unchanged, and progress recorded by earlier releases resumes as before.
  Downgrading while a chunk's ladder is unfinished can change which requests the
  older release sends. Which `end_turn` answers are accepted, and what
  split-stitch records, are unchanged.
