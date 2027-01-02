- **Tries of a group the model refused are counted right, and start after a
  hold** (#584).
  - A try that a compression hold keeps back is made once the hold is released
    or times out. It waited for the next merge to land.
  - Two managers on a store that send the same try at once count it as one. It
    counted as two, so the next could wait for 400 more summaries instead of 50.
    If either answer is a provider's policy block, that model gets no further
    try of the group. One case is left out, with
    `compressionMergeSplitFallback` on: a block that comes after the other
    manager's refusal has split the group, or decided the part both had sent,
    doesn't stop that model.
  - Where two managers send a merge's last attempt at once and the first answer
    hands it to `compressionFallbackModel`, the second no longer counts as that
    model's answer, which quarantined the group before the model was asked.
