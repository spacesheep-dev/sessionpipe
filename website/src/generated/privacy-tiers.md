<!-- GENERATED from proto/sessionpipe/v1/*.proto by tools/doors; do not edit. Run `npm run schemas`. -->

| Tier | Added event types and fields |
| ---: | --- |
| 0 | `session.started`, `session.heartbeat`, `session.ended`, `session.backfill`, `session.forgotten`, `turn.started`, `turn.ended`, `attention.needed`, `attention.cleared`, `delegation.started`, `delegation.ended` |
| 1 | `turn.started` (+`prompt_chars`), `turn.ended` (+`error`), `tool.started`, `tool.ended`, `files.changed`, `attention.needed` (+`tool`, `message`, `agent_id`), `subagent.started`, `subagent.ended`, `context.compacted`, `limits.observed`, `delegation.started` (+`text`) |
| 2 | `turn.transcript`, `turn.progress`, `delegation.ended` (+`reply`) |
| 3 | `tool.started` (+`input`), `tool.ended` (+`input`, `output`), `native` |
