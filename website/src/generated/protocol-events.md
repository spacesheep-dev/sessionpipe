<!-- GENERATED from proto/sessionpipe/v1/*.proto by tools/doors; do not edit. Run `npm run schemas`. -->

| Event | Tier | Fields | Description |
| --- | ---: | --- | --- |
| `session.started` | 0 | `source` | `session.started`: a session began. |
| `session.heartbeat` | 0 | _none_ | `session.heartbeat`: the session is still there. |
| `session.ended` | 0 | `reason` | `session.ended`: the session is over. |
| `session.backfill` | 0 | `started_at`, `last_at`, `turns` | `session.backfill`: a session from before the hooks were installed, read from the harness's files. |
| `session.forgotten` | 0 | _none_ | `session.forgotten`: the person asked every receiver to forget the session. |
| `turn.started` | 0 | `turn_id`, `submitted_by`, `injected`, `prompt_chars` (T1) | `turn.started`: a prompt was submitted. |
| `turn.ended` | 0 | `turn_id`, `reason`, `ms`, `background`, `error` (T1) | `turn.ended`: the model stopped, was interrupted, or failed. |
| `turn.transcript` | 2 | `turn`, `user`, `assistant`, `at`, `injected` | `turn.transcript`: what the person asked and what the assistant answered (tier 2). |
| `turn.progress` | 2 | `turn`, `user`, `assistant`, `at`, `injected` | `turn.progress`: the turn still running: its prompt and what the assistant has said so far. |
| `tool.started` | 1 | `tool`, `call_id`, `turn_id`, `agent_id`, `input` (T3) | `tool.started`: a tool call began (tier 1; its input at tier 3). |
| `tool.ended` | 1 | `tool`, `call_id`, `turn_id`, `agent_id`, `ms`, `ok`, `error`, `input` (T3), `output` (T3) | `tool.ended`: a tool call finished (tier 1; its input and output at tier 3). |
| `files.changed` | 1 | `paths` | `files.changed`: files a turn wrote. |
| `attention.needed` | 0 | `attention_id`, `kind`, `tool` (T1), `message` (T1), `agent_id` (T1) | `attention.needed`: the session waits on the person. |
| `attention.cleared` | 0 | `attention_id`, `how` | `attention.cleared`: the session no longer waits. |
| `subagent.started` | 1 | `agent_id`, `agent_type` | `subagent.started`: the session started a subagent. |
| `subagent.ended` | 1 | `agent_id`, `agent_type`, `background` | `subagent.ended`: a subagent finished. |
| `context.compacted` | 1 | `trigger` | `context.compacted`: the harness compacted the context. |
| `limits.observed` | 1 | `windows`, `plan`, `account_id` | `limits.observed`: the account's usage limits as the harness last reported them: one per window. |
| `delegation.started` | 0 | `ask_id`, `via`, `harness`, `to`, `text` (T1) | `delegation.started`: the daemon on this machine took an ask from this session (CONTROL.md §13), or a command with `reply_to` naming it (§6). |
| `delegation.ended` | 0 | `ask_id`, `to`, `ok`, `ms`, `error`, `relayed`, `reply` (T2) | `delegation.ended`: the asked agent's turn ended, or the ask failed before one. |
| `native` | 3 | _unfiltered (whole payload)_ | `native`: a harness's raw hook line, tier 3 only. |
