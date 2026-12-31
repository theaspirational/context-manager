- A strategy whose `onCompressionHoldsReleased` hook returns a promise, as an
  `async` one does, no longer leaves an unhandled rejection when it rejects,
  which ends the process on Node by default. The manager logs the rejection
  as it logs a throw from the hook, and still doesn't wait for the promise.
