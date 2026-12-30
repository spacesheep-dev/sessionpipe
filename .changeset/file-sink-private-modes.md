---
"sessionpipe": patch
"sessionpipe-core": patch
---

A `file:` sink creates its events file `0600`, and a folder it has to make for it `0700`, like the outbox it drains. `log` and `timing.jsonl` are created `0600`. Before, all of these took the umask (`0644` and `0755` by default). Only what is newly created changes: a sink file, a sink folder and a state root that already exist keep the mode they have, and nothing is chmodded. To tighten an existing sink file, `chmod 600` it once. On Windows nothing changes.
