- A stored pin whose `level` or `maxLevel` isn't a non-negative integer, as a
  damaged or hand-edited store can hold, is repaired when the store is loaded.
  A `level` of 1.5 made every `kv-unified` compile throw, at any budget. The
  invalid value is dropped, as it is at pin time: the pin keeps its other
  level if that is valid, and otherwise keeps its messages raw. The repaired
  pins are written back, and one warning names each pin changed.
