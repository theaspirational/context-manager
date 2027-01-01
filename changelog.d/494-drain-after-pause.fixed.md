- Compression that a rate limit, an outage or another passing failure paused
  now goes on by itself once the pause ends, in the two places where it
  stopped for good (#494).
  - With `autoTickOnNewMessage`, a host that doesn't call `tick()` kept the
    backlog until the next message. The background work now runs again at the
    end of the pause, and after each further pause, whatever the failure was:
    a rejected key is tried again too, on the usual backoff (5 s, doubling to
    10 minutes). The timer doesn't keep the process alive, and does nothing
    once the strategy is detached, the store is closed or the branch has
    changed. A hold by the caller's provider admission is logged as one
    warning, no longer as errors at each recheck.
  - `scripts/drain-autobiographical.ts` ended at the first failed call and said
    to run it again, and that run ignored the wait the provider had asked for.
    It now waits until the pause ends and goes on. It stops with the new
    reason `paused`, and says until when, rather than wait more than
    `--max-wait-minutes` (60) in a row, or when `--max-steps` runs out on a
    pause. An error that pauses nothing, a rejected key, a spent quota or a
    model the provider doesn't serve still stops it at once (`tick-error`).
  - The strategy's new `compressionPausedUntil()` says when the pause ends, for
    a caller that runs `tick()` in a loop.
