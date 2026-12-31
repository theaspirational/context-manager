- `KnowledgeStrategy` also asks the model to keep items marked `[LEAD]` in a
  merge retry that shows the summaries themselves, as after a refusal (#556).
  Those retries take another instruction, which left that out, so an
  unresolved question could drop out of the merged memory. The sentence
  follows that instruction, built in or from the `merge` and `witnessedMerge`
  templates. First attempts don't change. If you exported such a retry with
  `exportMemoryRequest` before upgrading, export it again: a text written for
  the old request is refused.
