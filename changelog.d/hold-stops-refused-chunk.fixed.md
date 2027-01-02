- A compression hold placed while a chunk is compressing now stops that chunk
  also when the model refuses or gives no usable answer. Before, the held
  message was sent again with the next request, and the chunk could be
  quarantined. Now no further request is sent while the hold stands and
  nothing is quarantined; compression of the chunk resumes after the release
  (#403).
