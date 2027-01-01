- When two managers on one store compress the same chunk, each on its own
  membrane, and the first one's host withdraws or cancels its call, the second
  one's `tick()` no longer rejects with that withdrawal. Its chunk goes back to
  the head of its queue, and its next `tick()` asks for it on its own membrane.
  Managers that share one membrane still both get the withdrawal. (#391)
