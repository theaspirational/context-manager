- When two managers on one store compress the same chunk, each on its own
  membrane, and the first one's host withdraws or cancels its call, the second
  one's `tick()` no longer rejects with that withdrawal. Its chunk goes back to
  the head of its queue, and its next `tick()` asks for it on its own membrane.
  Managers given the same membrane object still both get the withdrawal. An
  operator's `exportMemoryRequest` on one manager no longer makes another
  manager's `tick()` reject when that tick was waiting on it. (#391)
