- Compressing a chunk takes less CPU when its request recalls a lot of summary
  text (#592). The strategy serialized the whole request again for each hash,
  size and estimate it needed. It now keeps what one serialization gives until
  the next provider call comes back, since a host's hook may have changed the
  request by then.
  The hashes, sizes and quarantine keys are the same, so a stored quarantine
  still holds its chunk. The time still grows with the text a request recalls.
