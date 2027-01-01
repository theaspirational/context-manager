- A strategy's `detach()` or `onCompressionHoldsReleased()` that fails with a
  value the console can't format (its `[util.inspect.custom]` hook throws, say)
  is now logged, as a failed `onNewMessage()` is. Before, `detach()`'s line was
  lost, and a throw from `onCompressionHoldsReleased()` made the call that
  released the hold, such as `releaseCompression()`, throw the formatting's
  error. The line for a failed `detach()` now has the strategy's name before
  the ` ns=<namespace>`, not after it.
