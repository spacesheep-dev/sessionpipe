---
"sessionpipe": minor
---

`sessionpipe control deliver own`: a machine can take every message as a prompt of its own (`spec/CONTROL.md` §6). A message for a Claude Code session that is open or mid-turn then runs in a copy instead of being handed to the session as a Stop hook's block, a waiter's output or an inbox request, which Claude Code tells its model not to take as the person's approval: a session asked that way to merge pull requests declined. `any` (the default) is the ladder as before.
