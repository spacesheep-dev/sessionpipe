# 005 · Command protos, `doors.json`, `local.proto`, `sessionpipe mcp`, and generated reference docs

- **Status:** Accepted
- **Decided:** 2026-12-01, RFC 0001 steps 3–6

## Context

After steps 1–2, `proto/sessionpipe/v1/` defined the wire protocol (`events`, `http`, `control`) and generated `schemas/v1/*.json` plus `packages/core/gen/{v1,registry,schemas}.ts`. Four hand-maintained surfaces remained outside the proto:

1. `config.json` / `update.json` shapes and the CLI command usage table (`packages/cli/src/help.ts`), which `website/build.mjs` compiled via `esbuild` `transformSync`.
2. The daemon's local socket protocol (`packages/cli/src/control/local.ts`), typed by hand with no runtime schema check.
3. A native MCP door (`sessionpipe mcp`) so agents can invoke `status`, `doctor`, `tail`, `sink_list`, `control_status`, `pool`, `ask`, `ask_status`, and `version` without shelling out.
4. Generated protocol, privacy-tier, harness-registry, and CLI/MCP reference tables for `sessionpipe.org`.

## Decisions

- **Command surface + `config.proto` (Step 3).** Added `config.proto` and five service protos (`client_service.proto`, `sink_service.proto`, `control_service.proto`, `pool_service.proto`, `agent_service.proto`) plus method/field/harness options in `options.proto`. `tools/doors` writes `packages/core/gen/config.ts`, `packages/core/gen/doors.ts`, and `shared/doors.json`. `packages/cli/src/help.ts` is deleted; `packages/cli/src/doors/table.ts` and `website/build.mjs` both read the proto-generated doors table directly. `packages/core/src/config.ts` and `packages/cli/src/control/autoupdate.ts` re-export their types from `gen/config.ts`.
- **Local socket protocol (Step 4).** Added `local.proto` defining every `LocalRequest` and `LocalReply` arm with exact wire parity (`op` consts, nullable fields, enums). `tools/doors` writes `packages/core/gen/local.ts` (types only, so `dist/hook.js` stays node-builtins-only with zero runtime bytes added) and `packages/core/gen/local-schemas.ts` (JSON Schemas for runtime validation in `packages/cli/src/control/socket-door.ts`).
- **Native stdio MCP door (Step 5).** Added `packages/cli/src/doors/handlers.ts` (shared `Service.Method` handlers + `CallError` + Gate 3 completeness check) and `packages/cli/src/mcp.ts` (`sessionpipe mcp`, zero-dependency newline-delimited JSON-RPC 2.0). Tool names, descriptions, input schemas, and safety annotations come straight from `DOORS`.
- **Generated website reference docs (Step 6).** `tools/doors/src/docs.ts` writes `website/src/generated/{protocol-events,privacy-tiers,adapters-table,cli-commands}.md`, verified in CI by `npm run schemas -- --check` and rendered onto `/protocol/reference/` by `website/build.mjs`.

## What follows

- All six steps of RFC 0001 are complete.
- RFC 0002 (Rust core, starting with R1 `sp-hook`) is now unblocked on the proto and command-surface side; only adding the Rust toolchain in CI remains before R1 begins.
