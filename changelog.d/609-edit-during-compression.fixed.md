- A message edited while a compression call is out no longer keeps a summary
  of its old text when its hold is released before the call returns (#609).
  The answer is dropped, with a log line, and the chunk is compressed again
  from the new text. The same goes for a merge over the message whose request
  shows it raw. A refusal of the old text doesn't count against the new one
  either. Each edit made during a call costs another request, held or not, so
  keep a message you edit repeatedly on hold. An edit that changes nothing a
  summary is written from, such as one of a message's thinking alone, drops
  nothing.
