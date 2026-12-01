---
"sessionpipe": minor
"sessionpipe-core": minor
---

RFC 0001 Steps 3–6: define the CLI command surface (`client_service`, `sink_service`, `control_service`, `pool_service`, `agent_service`), `config.proto`, and the daemon's local socket (`local.proto`) in `proto/sessionpipe/v1/`; generate `shared/doors.json`, `packages/core/gen/{config,doors,local,local-schemas}.ts`, and website reference tables under `website/src/generated/`; replace `help.ts` with the proto-backed doors table; add `sessionpipe sink list --json`; and ship the native stdio MCP door (`sessionpipe mcp`).
