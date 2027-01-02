- `resetHeadWindow()` without a text, and `generateTransitionSummary()`, no
  longer bridge a topic change with an empty or cut-off summary (#555).
  - The model's answer is judged as a chunk's or a merge's is. A refusal, an
    answer cut off at the token limit, one without text or a malformed one
    makes the call reject and say why. Nothing is stored, and the head window
    stays where it was. A literal `<thinking>` preamble is stripped, as there.
  - The request lists only higher-level summaries that aren't merged yet.
    Before, it could repeat a merged summary beside the one that holds it.
  - Where there is nothing to summarize (no text in the head window and no
    summary above L1, as in a young store with `headWindowTokens: 0`), no call
    is made and the method rejects. Before, the model was asked to summarize
    nothing. A first message too long for the request's head text is now cut
    to fit; before, it was left out, and with it the whole head. A message
    without text (a tool call, an image) no longer adds its bare name there.
  - `resetHeadWindow()` refuses a blank transition text, also one the host
    passes (`''`) or another strategy returns. Omit the text to have it written.
