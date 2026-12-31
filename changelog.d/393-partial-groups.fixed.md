- With the `flat-profile` or `oldest-first` folding strategy, a compile no
  longer sends messages both raw and in a memory after an unpin (#393). A pin
  on part of a folded chunk keeps its messages raw beside the chunk's memory.
  Once it was removed, the memory stayed, still beside those messages, and the
  budget counted them twice until the compile had to fold further. Now the
  chunk's messages are all sent raw, or in a smaller memory they share, and
  fold again together when the budget asks for it, as under `kv-stable`. So
  the first compile after such an unpin can send more raw messages than
  before, and a store saved in that state changes its prompt once. Messages
  still pinned, locked or in the head or recent window can be sent beside a
  memory that holds them, as before.
