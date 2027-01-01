- A summarizer answer that isn't kept is no longer recorded under one outcome
  or another depending on which rung of the L1 ladder asked (#337). The
  canonical request, its tool_use retries and the plain-prose retry now assess
  it as the fallback rungs do: a missing or unknown `stopReason`, or malformed
  content, is `provider_error` (`malformed_*`), and no text is
  `unusable_empty`. The most common change: a tool call with no text is now
  `unusable_empty`, where it was `incomplete`. This shows in the quarantine
  status, its alerts and the compression log. Which request is sent next and
  what is quarantined are unchanged, and progress recorded by earlier releases
  resumes as before.
