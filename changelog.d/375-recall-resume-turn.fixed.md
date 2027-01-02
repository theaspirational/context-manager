- Compiles now separate a recall answer from a raw turn of the agent's right
  after it (#375). The formatter built the two into one assistant turn, so the
  memory read as something the agent had just said. The Context Manager's
  `[CM] The conversation resumes.` now goes between them, as it already does in
  compression and merge requests, with and without `adaptiveResolution`.
  - The turn is optional: it goes in only while the finished context with it
    fits the input budget, where one is enforced, and the request limit. So no
    compile is refused or folds differently because of it, and where it doesn't
    fit, the two are still joined. They are too across a message the formatter
    leaves out, such as an empty one. The render stats count the turn, in
    `middleRaw`'s tokens.
  - A store whose context has such a place sends different bytes once after the
    upgrade, from the first such place on: its first request misses the
    provider's prompt cache there, and with `thinkingBinding` the agent's stored
    replies after it lose their signed thinking for good, as when a fold
    changes. Both can also happen near a limit, when a turn comes or goes. Any
    other store sends what it sent before.
