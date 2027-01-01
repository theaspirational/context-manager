- A summary keeps its recall-curve fallback after a host removes one of its
  messages: a refused compression can again be retried with that summary shown
  as the summaries under it, tried in the same order as before the removal.
  While one of those has no message left at all, it isn't, as before (#368).
- In `recallHeaderTemplate`, `{first}` and `{last}` no longer name a removed
  message, but the first and last of the summary's messages still there, or
  the recorded ids when none is. With a template that uses them, the header of
  a summary that has already lost an end message changes once at the upgrade.
  The default, `[Recall {id}]`, names no message (#368).
