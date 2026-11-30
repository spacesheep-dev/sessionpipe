---
"sessionpipe": patch
"sessionpipe-core": patch
---

Antigravity subagents and /swarm workers name the conversation that started them (#348)

- Each is a conversation of its own, with hooks that name no parent, and was reported as a session of its own; one nobody typed into had no title. Its events now carry the conversation that started it as `session.parent_id`, read from its own files (the `[Message]` that opens its transcript, its messages, `conversation_summaries.db`), so a receiver that nests sessions by `parent_id` can show it under its parent. Where nobody typed into it, its title is its summaries row's, else the first line of the task it was given, else its agent's name.
- A /swarm worker's brief from its coordinator, titled after the agent that sent it ("Message from @coordinator"), names its parent too, so the worker's first events carry it before its transcript is written. It counts only in a conversation nobody typed into: a coordinator, whose folder holds its workers' replies, is never made one of their children.
- Such a session no longer also carries a launcher or an asker its hooks' environment names (`launched_by`, `delegated_by`, which it can inherit from the conversation that started it): a subagent's lineage is its parent, as PROTOCOL.md §3 has it and as it already was for a subagent whose hook names its parent.
- A subagent already sent keeps what it was sent with. `sessionpipe backfill` sends it again with its parent, unless an earlier backfill has sent it.
