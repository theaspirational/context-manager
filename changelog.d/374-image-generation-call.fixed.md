- An image inside an OpenAI Responses `image_generation_call` is now counted,
  priced and replaced as any other image. membrane keeps such a call as a text
  block with no text that carries the raw item, so its base64 `result` cost 0
  tokens and no image limit saw it (#374). It now costs 1,600 tokens, as a
  generated image does. It counts toward `maxLiveImages`, `maxLiveImageBytes`,
  `imageStripDepthTokens` and the image ceilings in the memory strategy and in
  windowed passthrough, and toward the memory strategy's
  `imageStripHysteresisRatio`. Past a limit, the whole call is replaced by the
  window's placeholder, and the reasoning that led to it gives up its id, as
  after any other edit. A call without an image, such as a failed one, and
  every other opaque item (a web search call, a compaction item) stay as they
  were.
- An `image_generation_call` is no longer lost where other images are kept:
  after the cut `maxMessageTokens` makes in a long message, and, with
  `adaptiveResolution`, in a long message stored in parts, which used to store
  the text without the call.
- A compression request shows the placeholder where an `image_generation_call`
  was, instead of leaving it out without a word, and a stretch of such calls
  with little text is summarized instead of being recorded as a quiet stretch
  in which nothing happened.
- **Hosts whose stores hold such calls:** the first compile after the upgrade
  can fold or strip more, since these images now take room, and the provider's
  cache then misses from the first changed message on. The calibration's
  pricing epoch is 8: with `adaptiveResolution`, a multiplier learned before
  the upgrade is discarded in a store that holds such a call. It restarts from
  1 until the calibration accepts a provider sample, which can change the
  folding again. This change leaves other stores' multipliers as they are.
