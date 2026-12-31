- With the `flat-profile` or `oldest-first` folding strategy, a compile with
  room to spare no longer sends the messages of a chunk that is folded only in
  part both raw and in its memory (#393). A pin on part of a folded chunk keeps
  its messages raw beside the chunk's memory, and once the pin was removed they
  stayed so, counted twice. Now, where it all still fits within the soft
  target, the chunk's messages are sent raw, or in smaller memories that hold
  them whole. The saved fold levels stay as they were, so later compiles fold
  and refuse as before, and the prompt can change back when room gets short. A
  compile does as before where a tool call sent raw would be without exactly
  one result in the same or the next stored message, or a result without such a
  call, where only one of the two is in the head window, and where the model
  binds thinking. Messages still pinned, locked or in the head or recent window
  can be sent beside a memory that holds them, as before.
