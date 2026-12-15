---
"sessionpipe-core": patch
---

A text cut at its cap never leaves half of an astral character

`cap` and `capTail` cut by UTF-16 units, so an emoji or other astral character on the cap boundary was left as a lone surrogate before or after the ellipsis. That is not valid UTF-8 or JSON, and a strict receiver rejects the event. The head cap now drops a trailing high surrogate, and the tail cap a leading low one.
