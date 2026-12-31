- With several managers open on one store, a removal through one of them no
  longer deletes merges another one has queued since. The removal now takes
  its summaries' merges out of the queue as the store holds it, and keeps the
  rest. If the stored queue can't be read, it is left as it is (#590).
