- `getSummary`, `searchSummaries` and `getSummariesInRange` (the strategy's
  `listSummariesInRange`) now return copies (#604). Before, `getSummary` and
  `searchSummaries` returned the entry the strategy holds, and the range
  listing returned its `sourceIds`, so a change to any of them changed memory
  without a store write: compiles could use text the store didn't have, and a
  later write of that entry could save the change.
  This is a change in the API. A host or strategy subclass that changed a
  returned summary to change memory no longer does: use `editSummaryText` with
  `apply: true` to change a summary's text, and keep any notes about a summary
  in your own map by its id. A subclass's `summaries` still holds the entries
  themselves.
