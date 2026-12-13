---
"sessionpipe": patch
"sessionpipe-core": patch
---

A Claude Code Remote Control session says its account again

Claude Code 2.1.346 gives a Remote Control session's hooks a transcript two folders deeper (`projects/<slug>/<id>/remote-control/<id>.jsonl`). The config dir was found by counting three folders up, so it was the wrong one, and the session went out with no account, no claude.ai link and no name. It is now the folder that holds `projects`, at any depth.
