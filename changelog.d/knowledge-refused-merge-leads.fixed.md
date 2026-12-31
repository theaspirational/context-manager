- `KnowledgeStrategy` asks the model to keep items marked `[LEAD]` in a merge
  retried after a refusal too (#556). Those retries show the summaries
  themselves and take another instruction, which left that out, so an
  unresolved question could drop out of the merged memory. The sentence
  follows that instruction, built in or from the `merge` and `witnessedMerge`
  templates. Merges that weren't refused don't change.
