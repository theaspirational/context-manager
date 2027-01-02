- A message edited while a compression call is out no longer keeps a summary
  of its old text when its hold is released before the call returns (#609).
  The answer is dropped, with a log line, and the chunk is compressed again
  from the new text. The same goes for a merge over the message whose request
  shows it raw. A refusal of the old text doesn't count against the new one
  either. A dropped answer is asked for again, once for all the edits made up
  to then. Edits during call after call put the summary off until they stop, so
  keep a message you edit repeatedly on hold. An edit of a message's thinking
  alone, or back to the same text, drops nothing.
