- An image given as a `data:` URL now counts toward `maxLiveImageBytes`,
  `maxCompressionImageBytes` and `imageByteCeiling` at the length of the base64
  membrane makes of it (#387). It counted the characters after the comma,
  though membrane percent-decodes the payload and encodes one that isn't
  base64. So 3,000 raw bytes counted 3,000 instead of 4,000, and 1,000
  percent-encoded bytes counted 3,000 instead of 1,336, and a limit could
  replace an image that fit or keep one that didn't. A `data:` URL with no
  comma holds no image and counts 0. A base64 payload without percent-escapes
  counts as before. In a store that holds such images, the first compile after
  the upgrade can keep or replace other images than the last one did, and the
  provider's cache then misses from the first changed message on.
