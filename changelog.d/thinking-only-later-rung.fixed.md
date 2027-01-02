- A compression answer that is all `<thinking>` wrapper now counts as an empty
  answer on every request after the canonical one and its tool-call retries,
  and the chunk goes on to its next rung (#396). A chunk whose retry after such
  an answer failed on a network error or overload no longer takes different
  steps when it is tried again.
  - After a recall variant's such answer, the plain-prose retry is no longer
    sent. That retry follows only the canonical request's (or a tool-call
    retry's) empty answer. A chunk that got its memory from that retry now
    gets it from a later rung, and is quarantined if none gives one.
  - After a tool-prose hoist's or the fallback model's such answer, the chunk
    was quarantined at once. The rungs after it (recall variants,
    source-only-final, split) are now tried where configured, which can mean
    more calls.
  - No existing quarantine is cleared. Each one holds and lifts by the same
    rules as before.
