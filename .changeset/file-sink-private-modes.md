---
"sessionpipe": patch
"sessionpipe-core": patch
---

A `file:` sink creates its events file `0600`, and a folder it has to make for it `0700`, like the outbox it drains. `log` and `timing.jsonl` are created `0600`. Before, all of these took the umask (`0644` and `0755` by default). Only what is newly created changes: a sink file, a sink folder and a state root that already exist keep the mode they have, and nothing is chmodded. To tighten an existing sink file, `chmod 600` it once. An existing `timing.jsonl` and `log` keep their mode too, and so does `log.1`, which is the old `log` renamed when it passes 1 MiB. The `log` created after that is `0600`. The same holds for a sink file: if something moves it aside to rotate it, the next one is created `0600`, so a reader that runs as another user and relied on the old mode loses access until the folder or the file is opened to it again. On Windows nothing changes.
