<!-- GENERATED from proto/sessionpipe/v1/*.proto by tools/doors; do not edit. Run `npm run schemas`. -->

### CLI commands

| Command | Group | Doors | `--json` | Summary |
| --- | --- | --- | :---: | --- |
| `sessionpipe connect` | Set up | cli |  | Pair with a receiver, install hooks, configure a sink, and backfill recent sessions in one step. |
| `sessionpipe install` | Set up | cli |  | Install sessionpipe hooks for detected or named harnesses without configuring a sink. |
| `sessionpipe uninstall` | Set up | cli |  | Remove sessionpipe hook entries from harness configurations, leaving other settings untouched. |
| `sessionpipe status` | Check | cli, mcp | yes | Show a concise summary of installed harnesses, sinks, outbox, control daemon, and updates. |
| `sessionpipe doctor` | Check | cli, mcp | yes | Run full machine diagnostics across hooks, sinks, secrets, control daemon, and installed copies. |
| `sessionpipe top` | Check | cli | yes | Show a live local terminal dashboard of coding-agent sessions across every harness. |
| `sessionpipe tail` | Check | cli, mcp | yes | Stream or inspect local events from the machine's outbox as they happen. |
| `sessionpipe backfill` | Where events go | cli |  | Queue recent historical sessions from installed harnesses into the local outbox. |
| `sessionpipe forget` | Where events go | cli |  | Delete one session locally and at sinks that see it (pass --all for every active sink). |
| `sessionpipe replay` | Where events go | cli |  | Drain or replay queued events from the local outbox to configured sinks. |
| `sessionpipe update` | Set up | cli |  | Bring this whole computer up to date now, or toggle the background service's daily update. |
| `sessionpipe update off` | Set up | cli |  | Disable automatic daily updates in the background control daemon. |
| `sessionpipe update on` | Set up | cli |  | Enable automatic daily updates in the background control daemon. |
| `sessionpipe reinstall` | Set up | cli |  | Repair installation by replacing every local copy with one clean latest release. |
| `sessionpipe titles` | Where events go | cli |  | Show or manage remote Claude Code session title fetching. |
| `sessionpipe titles on` | Where events go | cli |  | Enable remote session title fetching and refresh recent sessions. |
| `sessionpipe titles off` | Where events go | cli |  | Disable remote session title fetching. |
| `sessionpipe titles refresh` | Where events go | cli |  | Refresh remote session titles for recent Claude Code sessions. |
| `sessionpipe mcp` | Agents asking agents | cli |  | Serve sessionpipe's MCP-enabled tools over stdio using JSON-RPC 2.0. |
| `sessionpipe version` |  | cli, mcp |  | Print the installed sessionpipe version. |
| `sessionpipe sink add` | Where events go | cli |  | Add an HTTP receiver, OTLP collector, file, or stdout sink to config.json. |
| `sessionpipe sink list` | Where events go | cli, mcp | yes | List every configured event sink and its privacy tier. |
| `sessionpipe sink remove` | Where events go | cli |  | Remove a named sink from config.json and delete its stored credentials. |
| `sessionpipe sink test` | Where events go | cli |  | Send one test heartbeat event to a named sink and report whether it succeeded. |
| `sessionpipe sink exclude` | Where events go | cli |  | Show or change folders excluded from delivery to a named sink. |
| `sessionpipe secrets` | Where events go | cli |  | Show which secret store currently holds each sink's credentials. |
| `sessionpipe secrets move` | Where events go | cli |  | Move stored sink tokens and signing secrets to keychain, secret-service, or config.json. |
| `sessionpipe control pair` | Messages from your devices | cli |  | Pair with a receiver at this terminal and enroll a trusted device key. |
| `sessionpipe control mode` | Messages from your devices | cli |  | Set the machine's control permission mode (`auto`, `safe`, or `inherit`). |
| `sessionpipe control status` | Messages from your devices | cli, mcp, socket | yes | Show the background control daemon's live status, paired receivers, and held sessions. |
| `sessionpipe control keys` | Messages from your devices | cli |  | List the device public keys trusted by this machine. |
| `sessionpipe control keys remove` | Messages from your devices | cli |  | Revoke a trusted device key by its identifier. |
| `sessionpipe control off` | Messages from your devices | cli |  | Stop taking remote control messages from one or all paired receivers. |
| `sessionpipe control run` | Messages from your devices | cli |  | Run the control daemon in the foreground (used by launchd, systemd, or manual runs). |
| `sessionpipe pool` | Several Claude accounts | cli, mcp, socket | yes | Show the account pool in priority order and the quota room each account has left. |
| `sessionpipe pool on` | Several Claude accounts | cli, socket |  | Point every Claude Code on this machine at the pool and install the daemon service if missing. |
| `sessionpipe pool off` | Several Claude accounts | cli, socket |  | Remove pool routing from Claude Code settings while keeping configured accounts intact. |
| `sessionpipe pool add` | Several Claude accounts | cli, socket |  | Add an account to the pool by importing local logins or completing a browser login. |
| `sessionpipe pool remove` | Several Claude accounts | cli, socket |  | Remove an account from the pool by id or email. |
| `sessionpipe pool enable` | Several Claude accounts | cli, socket |  | Enable a disabled pool account so requests can route to it. |
| `sessionpipe pool disable` | Several Claude accounts | cli, socket |  | Disable a pool account without removing its credentials. |
| `sessionpipe pool order` | Several Claude accounts | cli, socket |  | Set the complete priority order for accounts in the pool. |
| `sessionpipe pool refresh` | Several Claude accounts | cli, socket |  | Read fresh quota usage from the vendor for one or all pool accounts now. |
| `sessionpipe ask` | Agents asking agents | cli, mcp, socket | yes | Hand a task to another coding agent on this machine and return its answer. |
| `sessionpipe ask on` | Agents asking agents | cli |  | Allow local coding sessions to ask another agent on this machine. |
| `sessionpipe ask off` | Agents asking agents | cli |  | Disallow local coding sessions from asking another agent on this machine. |
| `sessionpipe ask status` | Agents asking agents | cli, mcp | yes | Show whether agent-to-agent `ask` is enabled, which agents are reachable, and allowed folders. |
| `sessionpipe ask setup` | Agents asking agents | cli |  | Write or remove agent instructions for `sessionpipe ask` in ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md. |
| `sessionpipe wait` | Agents asking agents | cli, socket |  | Block until a remote message arrives for this session, then print it to stdout. |
| `sessionpipe channel` | Agents asking agents | cli, socket |  | Run the Claude Code channel bridge (`--channels`) pushing incoming messages into a live session. |
| `sessionpipe triggers` | Your rules | cli | yes | Whether this computer runs the person's trigger rules; off until they are turned on. |
| `sessionpipe triggers on` | Your rules | cli |  | Let the rules run here by themselves, at this computer's terminal, with a typed yes. |
| `sessionpipe triggers off` | Your rules | cli |  | Stop every rule: a run that waits is dropped, a running one stopped. |
| `sessionpipe triggers status` | Your rules | cli | yes | On or off, the rules, the background service, and the level they run at here. |
| `sessionpipe trigger add` | Your rules | cli |  | Add a rule: on a receiver's notice or a clock, it starts or continues a session. |
| `sessionpipe trigger list` | Your rules | cli | yes | Each rule, the level it runs at here, its runs today and what it did. |
| `sessionpipe trigger pause` | Your rules | cli |  | Pause one rule: it runs nothing until it is resumed. |
| `sessionpipe trigger resume` | Your rules | cli |  | Let a paused rule run again, at this computer's terminal, with a typed yes. |
| `sessionpipe trigger remove` | Your rules | cli |  | Take one rule away, with what it did. |
| `sessionpipe trigger test` | Your rules | cli | yes | What a sample notice, or a tick, would run; runs nothing. |
| `sessionpipe trigger line` | Your rules | cli | yes | The one `trigger add` command that makes the rule again, alone on stdout; changes nothing. |

### MCP tools (`sessionpipe mcp`)

| Tool | Method | Read-only | Summary |
| --- | --- | :---: | --- |
| `status` | `ClientService.Status` | yes | Show a concise summary of installed harnesses, sinks, outbox, control daemon, and updates. |
| `doctor` | `ClientService.Doctor` | yes | Run full machine diagnostics across hooks, sinks, secrets, control daemon, and installed copies. |
| `tail` | `ClientService.Tail` | yes | Stream or inspect local events from the machine's outbox as they happen. |
| `version` | `ClientService.Version` | yes | Print the installed sessionpipe version. |
| `sink_list` | `SinkService.List` | yes | List every configured event sink and its privacy tier. |
| `control_status` | `ControlService.Status` | yes | Show the background control daemon's live status, paired receivers, and held sessions. |
| `pool` | `PoolService.Status` | yes | Show the account pool in priority order and the quota room each account has left. |
| `ask` | `AgentService.Ask` | no | Hand a task to another coding agent on this machine and return its answer. |
| `ask_status` | `AgentService.AskStatus` | yes | Show whether agent-to-agent `ask` is enabled, which agents are reachable, and allowed folders. |
