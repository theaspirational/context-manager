- `lockChunk` and `unlockChunk` do nothing when `adaptiveResolution` is off, as
  documented. Before, a lock made then was stored, in place of any locks stored
  earlier, and a later open with the setting on used it. Locks already stored
  stay, including ones made with the setting off: `unlockChunk` removes them
  once it is on.
