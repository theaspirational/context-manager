- A `document` block that carries a `tokenEstimate` is now priced at it (#376).
  Every document was priced at 1,000 tokens before calibration, whatever it
  held, and one without an estimate still is. The estimate must be a finite
  number, 0 or more. membrane's `DocumentContent` doesn't declare the field, so
  TypeScript writers cast. So that it outlasts storing, the store keeps it in a
  new optional field, `tokenEstimate`, on a document's blob reference
  (`BlobReference`): the block reads back with it, and `blockAsStored` returns
  it. Without an estimate, a document is stored, read and priced as before, and
  an older release reads a newer store and ignores the field. A document that
  was stored at the top level of a message or entry before this release lost
  its estimate then, and stays at 1,000, so a digest of `blockAsStored` for the
  same block with its estimate no longer matches that stored copy. One inside a
  tool result kept its estimate and is now priced at it, which can change what
  such a store folds or drops; its learned calibration multiplier is kept.
