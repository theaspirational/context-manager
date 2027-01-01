- **Hosts on the OpenAI Responses API, with a membrane that has the fix for
  antra-tess/membrane#315:** `kv-unified` no longer counts as cached what comes
  after the message that carried a cache mark (#585). From GPT-5.6 on, membrane
  sends a mark on a reply or a tool call at an earlier message, and its receipt
  now says so in `movedTo`. `kv-unified` then counts as cached only what is
  surely before that message's end, often a message or more less than the
  provider cached, so it can fold history differently. With a receipt that has
  no `movedTo`, as on Anthropic and from membrane 0.11.0 and earlier, nothing
  changes.
