---
"sessionpipe": minor
"sessionpipe-core": minor
"sessionpipe-conformance": minor
---

Agent ownership (`agent_id`), per-turn permission narrowing, and remote stop-agent

- `start` accepts an optional `agent_id` (`1..128` printable ASCII, no whitespace) that stamps `SESSIONPIPE_AGENT_ID` into the launched harness environment, records the session's owner in `state.json` once the session opens, and carries ownership through `session.started` / `session.status` telemetry and sub-agent spawns via `ask`.
- `prompt` accepts an optional `permission` (`read` | `safe` | `edits` | `auto`) that can only narrow the pairing's baseline (and any narrower session mode in `inherit` mode, such as `plan` or `dontAsk`). Busy held SDK sessions and live driven queues refuse an explicit `permission` that would run at a wider level rather than silently widening.
- `cancel` accepts `agent_id` (mutually exclusive with `session`) to stop every running and queued session owned by that agent on this machine, including in-flight starts and ACP sessions still opening or fetching attachments.
- `hello` and `pair` advertise additive capability booleans `prompt_permission` and `agent_id` so receivers can discover support before sending the new fields. Existing verifiers fail closed (`bad_fields`) on unknown fields, and wire changes are strictly additive (`buf breaking` clean).
