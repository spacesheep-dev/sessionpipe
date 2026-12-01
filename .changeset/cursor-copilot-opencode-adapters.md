---
"sessionpipe-core": minor
"sessionpipe": minor
---

Cursor, GitHub Copilot CLI, and OpenCode adapters (`sessionpipe install --cursor`, `--copilot-cli`, `--opencode`)

- **Cursor (`cursor`)**: writes `"version": 1` and flat `{command, timeout}` hook entries into `~/.cursor/hooks.json` (`$CURSOR_CONFIG_DIR/hooks.json` when set) across 11 agent lifecycle events (`sessionStart`, `beforeSubmitPrompt`, `preToolUse`, `postToolUse`, `postToolUseFailure`, `afterFileEdit`, `subagentStart`, `subagentStop`, `preCompact`, `stop`, `sessionEnd`), reads Cursor's `.jsonl` agent transcripts and backfills recent sessions under `<dataDir>/projects/*/agent-transcripts/*/*.jsonl`. Because Cursor also imports `~/.claude/settings.json` hooks by default, `claude-code` (`notClaudeCode` and `hook.ts` `controlAsk`) now detects Cursor payloads by `cursor_version` + `conversation_id` and stays out.
- **GitHub Copilot CLI (`copilot-cli`)**: writes `"version": 1` and flat `{type: "command", command, timeoutSec: 5}` entries into `~/.copilot/hooks/sessionpipe.json` (`$COPILOT_HOME/hooks/sessionpipe.json` when set) across 13 camelCase events (`sessionStart`, `userPromptSubmitted`, `preToolUse`, `postToolUse`, `postToolUseFailure`, `permissionRequest`, `notification`, `agentStop`, `subagentStart`, `subagentStop`, `preCompact`, `errorOccurred`, `sessionEnd`), reads `session-state/<id>/events.jsonl` (and legacy `<id>.jsonl`), and backfills recent sessions. Reports `inactive` when `disableAllHooks: true`.
- **OpenCode (`opencode`)**: writes a zero-dependency dual V2/V1 ESM plugin module at `~/.config/opencode/plugins/sessionpipe.js` (`$OPENCODE_CONFIG_DIR` / `$XDG_CONFIG_HOME` when set) forwarding OpenCode's server event stream and hooks into `hook.js opencode <event>`, and reads transcripts, facts, and backfill read-only from `opencode.db` (`session_v2`, `session_message`, `session_part`).
