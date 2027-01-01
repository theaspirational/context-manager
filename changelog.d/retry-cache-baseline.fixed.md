- A compile that has to run again, because the tool-result stubs took the
  request past `requestLimitTokens`, now compares with the last request
  returned, not with the attempt it discarded (#551). Before, a strategy other
  than `kv-unified` could mark a point no request had cached and lose that
  compile's cache read, and the `[fold-diff]` divergence could point to the
  wrong place under any of them.
