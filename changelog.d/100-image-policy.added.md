- `imagePolicy: 'live' | 'placeholders'`, an option of every strategy, for a
  model that takes no image input or a route that refuses requests holding
  images (#100, designed by ajaniramon). Under `'placeholders'` every image,
  in the newest message and nested in tool results included, is sent as
  `[image not shown: this context keeps only some images]`: in the compiled
  window, in compression and merge prompts, and in `renderAsNewest`. Budgets
  and prices count it as that text. A transition summary's prompt, which
  carries only text, now names each top-level image of the head this way too.
  The default, `'live'`, sends what was sent before.
  - The store keeps the images, so setting it back to `'live'` sends them
    again. Changing it misses the prompt cache from the first image on, and a
    summary written under `'placeholders'` was written without seeing them.
  - Changing it is a new request regime for L1 compression, so a chunk already
    in the compression quarantine gets a fresh bounded attempt. A merge in the
    merge quarantine is not retried by it; `clearMergeQuarantine` does that.
  - The image limits and ceilings have nothing to decide under it, and no
    line is logged about them. `imageCeilings()` still reports the ceilings.
  - It covers the images the limits count, so not one inside an opaque
    provider item, nor what a host injects or appends itself, such as the
    images of a tool result it adds to a running request.
  - Unset (`undefined` or `null`) is `'live'`. Any other value that is neither
    of the two throws at construction.
  - `PassthroughStrategy` had no options; its constructor now takes this one.
    It has a `renderAsNewest` only under `'placeholders'`.
