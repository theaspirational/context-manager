- `AutobiographicalStrategy` no longer places the head or recent window by
  another branch's chunks after a branch switch. Where both branches had the
  same number of chunks and summaries, and as many messages in the last chunk,
  the ids of the messages the chunks own stayed those of the branch left
  behind. After a recalibration the head window could then end early, and the
  messages it let go of were chunked on their own, late, for good (#405).
  `KnowledgeStrategy`, which extends it, gets the same fix.
