- `kv-unified` no longer counts on a cached prefix that folding a late tool
  result would change (#295). A result sent away from its call is moved up to
  the call while its message is raw, and a stub stands there once the message
  is folded. So a layout that folds such a message, or shows it raw again,
  rewrites the request from the call on, and the choice of layout now counts
  that rewrite. Layouts that leave the message as it was keep their credit.
