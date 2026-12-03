---
"sessionpipe": patch
---

Fix control daemon `reply_to` lineage leak when `reply_to` is not placed on this machine (#331): only set `SESSIONPIPE_ASKED_BY` (`delegated_by`) and `SESSIONPIPE_ASK_CHAIN` in child processes when the daemon actually placed `reply_to` locally (`handoffs`), matching `spec/CONTROL.md` §6 ("no handoff at all").
