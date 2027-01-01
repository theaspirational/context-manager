- `repair-topology` reads a summary's parent pointer stored as `null` as no
  parent, as the strategy's loader does (#344). Its compact repair took such a
  summary for one that has a parent, so it took other summaries out of the
  crossed one where it should have adopted the summary in the hole, and could
  move a summary to a different neighbour. The plan is now the same whether the
  pointer is `null` or absent.
