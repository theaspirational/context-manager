- The hierarchical selection, which the autobiographical strategies use while
  `adaptiveResolution` is off (the default), budgets an image the live-image
  limits strip at its placeholder's price, as the adaptive selection does
  (#235). It counted each at the image's full price, about 1,600 tokens, so it
  refused a window that would have fit. Less of the budget now goes to images
  that aren't sent, so a compile can also keep more summaries.
  - To agree with that budget, the limits (`maxLiveImages`,
    `maxLiveImageBytes` and the image ceilings) now count an image in a
    message that a summary stands for, as they do under `adaptiveResolution`.
    So a raw message older than a summarized one, such as one in the head
    window, can show a placeholder where its image was sent before. A stored
    window where this happens misses the prompt cache on its first request
    after the upgrade. `imageStripDepthTokens` and `imageStripHysteresisRatio`
    strip the same images as before.
  - The request limit (`requestLimitTokens`) counts them so too, as does
    `request.selectedTokens`, so it no longer refuses a request for images
    that aren't sent.
