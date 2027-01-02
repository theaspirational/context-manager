- Summaries of history the agent only inherited (`witnessedBeforeSequence`) are
  asked for as a witness in reading mode, by `KnowledgeStrategy` and at a topic
  change too (#372).
  - Reading mode (a portion of a much larger message, and a merge of such
    portions) and `KnowledgeStrategy`'s merge instruction asked for the agent's
    own memory there, against the witnessed reminder after them, and
    `KnowledgeStrategy`'s phase prompts didn't say whose history it is. Each
    now has a witnessed variant, and `KnowledgeStrategy`'s keep the `[LEAD]`
    rule. Configured `readingChunk` and `readingMerge` templates are still used
    for both kinds of history.
  - The request for a transition summary (`resetHeadWindow()` without a text,
    `generateTransitionSummary()`) now ends with `identityReminder`, or with
    `witnessedIdentityReminder` when all it shows is inherited; the built-in
    text then says so too. Before, it carried neither reminder.
  - Summaries already written don't change. An inherited chunk held back after
    refusals may be tried again with the new wording. If you exported one of
    these requests with `exportMemoryRequest` before upgrading, export it again:
    a text written for the old request is refused.
