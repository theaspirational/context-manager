- A recall pair is priced as it's sent (#305), in the plan, the budget checks
  and the render stats, with and without `adaptiveResolution`:
  - Where `maxMessageTokens` cuts a summary's answer, the pair is priced at the
    cut answer. It was priced at the whole one, so a compile could be refused,
    or fold deeper than it had to, over text it wasn't going to send. For an
    answer with reasoning, what the provider counted past the whole answer's
    estimate stays in the price, since the cap doesn't cut reasoning. Before a
    level has its first summary, what one is expected to cost, which decides
    whether a waiting merge or chunk goes first, is at most the cap too.
  - With `recallEnvelope` `'xml'` or `'bare'`, an answer priced at the
    provider's count, as one that carries reasoning is, has the envelope's tags
    on top of that count. They were left out, so a compile could go past its
    budget by the tags of every such pair. The combined pair of
    `positionedRecallPairs: false` counts them too.
  - The estimator's calibration starts pricing epoch 8. A store holding a
    summary whose answer the cap cuts discards a multiplier learned under an
    earlier epoch, since it was learned low against the uncut price. It
    restarts from a provisional 1, which the first provider sample the sanity
    band accepts replaces. Any other store keeps or discards its multiplier as
    before.
  - A compile near its budget can now be sent where it was refused, or refused
    where it was sent. Where the adaptive plan folds differently, the first
    request after the upgrade misses the provider's prompt cache from the first
    message that changed.
