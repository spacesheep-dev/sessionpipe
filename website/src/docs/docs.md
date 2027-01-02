# Docs

Everything the `sessionpipe` command does, and how the parts that run on their own behave. New
here? [Get started](/get-started/) is the five-minute version; [the protocol](/protocol/) is the
contract a receiver implements.

The usage lines below are read from the CLI's own `--help` table when the site is built, so they
are the ones your copy prints (`sessionpipe <command> --help`). The longer sections are the
package READMEs, included as they are in the repository.

## Commands

### Set up

{{usage connect}}

The whole setup against a receiver that offers pairing, in one command and one approval. It
shows six digits; approve them on any device where you're signed in to the receiver. You get
hooks for every agent and every Claude Code account here, a sink at tier 2, signed messages,
keys in the keychain, a daemon that outlives logout, and the last 30 days backfilled. Run it
again and it only fixes what's missing.

{{usage install}}

Finds the agents on this machine, writes their hooks and backfills 30 days into the local
outbox. Nothing is sent until a sink exists. `--<harness>` hooks one even if it isn't detected;
`--sink URL --tier N` adds a sink first.

{{usage uninstall}}

Removes the hook entries sessionpipe wrote and nothing else: every other byte of a config
file stays as it was, its layout included. One thing goes with them: an empty `hooks`
object or event list that sessionpipe's entries went into, which uninstall cannot tell
from one install made. The outbox stays under the state folder and is pruned after 30 days.

### Destinations

{{usage sink add}}

Adds a destination: an HTTPS receiver, an OpenTelemetry OTLP/HTTP collector (`otlp:http(s)://…` or
`otlp+http(s)://…`), a file, or stdout. For a receiver it reads `/.well-known/sessionpipe`, caps
the tier at the receiver's `max_tier`, and stores the token. For an OTLP sink it exports filtered
events as OTLP/HTTP JSON traces (`/v1/traces`) and logs (`/v1/logs`) with OpenTelemetry GenAI
(`gen_ai.*`) and `sessionpipe.*` attributes — or only one signal when the URL ends in `/v1/logs`
or `/v1/traces` ([OTLP binding](/protocol/otlp/)). Pass `--token` for a bearer token or repeatable
`--header "Name: Value"` flags for vendor headers (Grafana Cloud, Honeycomb, Datadog). `--pii`
turns on the PII pass for this sink. `--tools` says which tool events it is sent: `all` (the
default) sends every one; `main` sends the main thread's as they happen and a subagent's finished
calls at most one per session per minute (and the one that answers its permission prompt); `beat`
thins the main thread's the same way. Left unset, a sink sends what the receiver's well-known file
asks for (`tools`), read again once a day, so a receiver that meters requests gets `main` without
anyone touching the machine. `replay --tools all` sends every one once. The local outbox keeps
every event either way. A receiver also gets at most one request a second from the machine, with
everything that piled up meanwhile in it.

```sh
# Local OpenTelemetry Collector / Grafana LGTM (both /v1/traces and /v1/logs)
sessionpipe sink add otlp:http://localhost:4318 --tier 1 --name otel

# Local Jaeger (traces only — point directly at /v1/traces)
sessionpipe sink add otlp:http://localhost:4318/v1/traces --tier 1 --name jaeger

# Grafana Cloud OTLP (move headers to your OS keychain with `sessionpipe secrets move keychain`)
sessionpipe sink add otlp:https://otlp-gateway-prod-us-east-0.grafana.net/otlp \
  --tier 1 --header "Authorization: Basic <base64-instance-id:api-token>" --name grafana

# Honeycomb (traces only)
sessionpipe sink add otlp+https://api.honeycomb.io/v1/traces \
  --tier 1 --header "x-honeycomb-team: <api-key>" --name honeycomb

# Datadog OTLP
sessionpipe sink add otlp:https://otlp.datadoghq.com \
  --tier 1 --header "dd-api-key: <api-key>" --name datadog
```

{{usage sink list}}

The sinks on this machine.

{{usage sink remove}}

Removes one.

{{usage sink test}}

Sends a heartbeat and then its `session.forgotten`, so the receiver keeps no phantom session
from the test.

{{usage secrets}}

Where each key on this machine lives (the macOS Keychain, a desktop session's Secret Service
keyring, or a `0600` file), and the best store this session can reach.

{{usage secrets move}}

Moves sink and control keys to that store. A key it can't read here, or one the store refuses,
stays where it is, and the command says which.

### Watch and check

{{usage top}}

A zero-account, local live terminal dashboard of every coding-agent session on this computer across
Claude Code, Codex, Gemini CLI, Antigravity, Devin, Grok Build and Autopilot. Shows running, idle,
ended and highlighted permission-waiting sessions, project folder, model, elapsed time, tool
activity, token and cost counters when present, and a live event ticker or expandable session detail
view. Navigate with `↑`/`↓` or `j`/`k`, `Enter` or `d` to toggle detail, `f` or `Tab` to filter by
harness, `s` to change sort order, `a` to hide or show ended sessions, `?` for shortcuts, and `q` to
quit. Reads directly from the local outbox, live harness registries and (when running) the local
control daemon, with no sink or server required. `--once` prints one snapshot and exits (the default
when stdout is not a TTY); `--json` prints the structured snapshot.

{{usage tail}}

Follows the local outbox, one event per line, filtered to a tier (1 unless you say): exactly
what a sink at that tier would receive. No server needed. `--all` starts from the beginning of
each session instead of now; `--json` prints the filtered events whole.

{{usage status}}

Whether this computer is fine, in a few lines: a verdict, then the background service, the
agents and their hooks, the sinks and what each has waiting, who can message it, and the
self-update state. `--json` is described [below](#status-json).

{{usage doctor}}

Everything `status` checks, plus a live hook benchmark, each Claude Code account's sign-in
(as the background service sees it), the disk, and what the service's log says went wrong.
It ends with what to fix: one sentence and, where there is something to run, one command
each, in the order to run them. It exits 1 when there is a command to run and 0 otherwise;
`doctor --json` exits 0 whatever it finds.

### History

{{usage backfill}}

Reads the last N days of sessions from the agents' own files into the outbox, each as a
`session.backfill`. With a sink at tier 2 or higher it also queues the words no hook sent of
Claude Code, Codex and Grok Build sessions (a Codex Desktop thread, a session from before the
hooks), one `turn.transcript` per exchange, secrets removed, and remembers where it stopped: run
it again and only what is new goes. The other agents' backfill has no transcript to read, so
their sessions get no words this way. A session's last turn goes once its file says the turn
ended and has been quiet for ten minutes, or once nothing has written it for a day; a turn a
hook still holds open waits for its end. `install` and `connect` backfill without the words.

{{usage replay}}

Sends what's waiting to a sink now, without waiting out a backoff. `--from-start` rewinds the
sink's cursor first, so everything in the outbox goes again. `--tools all|main|beat` replaces the
sink's tool-event setting for this replay only; the line it prints says how many tool events were
thinned. Runs under the drain's lock, as `forget` does.

{{usage forget}}

Asks every sink to delete one session (a `session.forgotten` event), then removes it from the
local outbox and from every sink's cursor, so a session that goes on is sent from its start.
Both wait for a running drain (up to 10 s); past that they change nothing, say so and exit 1.

### Session names

{{usage titles}}

Which one holds. A session the Claude app starts here is named by claude.ai a few seconds
after its first message, and that name never reaches the machine; out of the box sessionpipe
reads local files only, so such a session goes out under your first prompt.

{{usage titles on}}

Claude Code sessions with a claude.ai link take claude.ai's name, read with the sign-in Claude
Code keeps and sent to `api.anthropic.com` alone. It also asks about the last N days' sessions
and renames the ones a receiver already has. A name you gave the session (`/rename`) still wins.

{{usage titles refresh}}

Asks again about the last N days' sessions.

{{usage titles off}}

Local files only again (the default).

### Accounts

{{usage pool}}

The account pool: the accounts in order, the room each has left in its 5-hour and weekly
windows, and when each resets. Nothing here runs until you ask for it; `install` and `connect`
never touch the pool.

{{usage pool add}}

`--import` copies every Claude Code login on this machine into the pool; `--login` signs in to
another account (a URL, then the code to `--code -`). Credentials live in sessionpipe's own
secrets store and never appear on an event or on the terminal.

{{usage pool on}}

Points every Claude Code on this machine at the pool through the `env` block of its
`settings.json`, and installs the daemon's service if it isn't there. New sessions use the pool
from the moment it returns; running ones at their next start.

{{usage pool off}}

Removes exactly what `pool on` wrote; the accounts stay.

{{usage pool order}}

The complete order: each request goes to the first account that has room.

{{usage pool enable}}

{{usage pool disable}}

Takes an account out of the rotation, or puts it back, without forgetting it.

{{usage pool remove}}

Forgets the account and its credentials.

{{usage pool refresh}}

Reads usage from the vendor now, for one account or all of them; otherwise the daemon reads it
every five minutes while the pool is on.

### Messages to your sessions

{{usage control pair}}

Pairs this machine with a receiver for signed messages and installs the daemon. Asks once, at
this terminal, whether sessions you message run in safe, auto or inherit mode.

{{usage control mode}}

Changes that answer; the running daemon picks it up within seconds.

{{usage control status}}

Who the background service hears, what it holds right now and what it can do. At a terminal
this is a page to read; piped or with `--json` it is the JSON it always printed.

{{usage control keys}}

The device keys enrolled here; `remove <id>` forgets one.

{{usage control keys remove}}

{{usage control off}}

Tells the receiver, then forgets its token and keys.

{{usage control run}}

The daemon itself, in the foreground: what launchd, systemd or (on Windows) the scheduled
task starts. One runs per machine; a
second one finds the first, says so and exits 0.

{{usage wait}}

Parks in a session's background so a message reaches it in place, in about 60 ms with no
network. Claude Code's session id comes from `CLAUDE_CODE_SESSION_ID`.

### Agents that ask agents

{{usage ask}}

From inside a session: hands the task to another agent on this machine (an agent by name
for a new session, or `<harness>:<id>` to continue one) and prints its answer on stdout,
with the child's id and progress on stderr. The request goes over the daemon's local
socket, never through a receiver; the daemon runs the agent in an allowed folder at
`safe` (or `read`; never wider than the machine's mode), caps it as it caps a start, and
stops a chain at two deep.
Exit 0 with the answer, 1 when refused or failed, 2 for a usage error.

{{usage ask on}}

Turns asking on (it is on once control is set up) and runs the daemon as a service, with or
without a receiver.

{{usage ask off}}

Turns it off; the service goes too when no receiver needs it.

{{usage ask status}}

On or off, the daemon, the agents it can ask, the folders they may run in.

{{usage ask setup}}

Writes a short section into every Claude Code `CLAUDE.md` and Codex's `AGENTS.md`, between
`<!-- sessionpipe ask -->` markers, so a session knows the command exists; `--remove` takes it
out byte for byte. Hooks still inject nothing.

{{usage channel}}

The same reach, as a Claude Code channel: run it with `--channels` and a message arrives in
the live session's own thread and permission mode, the way the app's other channels do.

{{usage mcp}}

Runs a stdio Model Context Protocol (MCP) server exposing sessionpipe's proto-defined tools
(`status`, `doctor`, `tail`, `sink_list`, `control_status`, `pool`, `ask`, `ask_status`, and
`version`) so coding agents can inspect sessions or delegate tasks without shelling out.

### Agent Skills

```sh
sessionpipe skills [list] [--json]
sessionpipe skills inspect <slug> [--json]
sessionpipe skills add <path-or-git-repo> [--ref <branch>] [--subpath <dir>] [--collection <id>] [--harness <id>...] [--link] [--overwrite]
sessionpipe skills adopt <slug> [--from <harness>] [--harness <id>...] [--collection <id>]
sessionpipe skills link <slug> [--harness <id>...] [--force]
sessionpipe skills unlink <slug> [--harness <id>...]
sessionpipe skills remove <slug> [--canonical] [--force]
sessionpipe skills collections [list|create|delete]
sessionpipe skills sync [collection-id] [--overwrite]
sessionpipe skills pack <slug> --out <file.tar.gz>
sessionpipe skills unpack <file.tar.gz> <slug> [--harness <id>...] [--overwrite]
```

Manages reusable [Agent Skills](https://agentskills.io) from one canonical on-disk library
(`~/.agents/skills/<slug>/`) with collection metadata in `~/.config/sessionpipe/skills.json`
(respecting `XDG_CONFIG_HOME`, Windows `%APPDATA%`, `SESSIONPIPE_SKILLS_DIR`, and
`SESSIONPIPE_SKILLS_STATE`). Projections link cleanly across Claude Code (`~/.claude/skills`),
Codex (`~/.codex/skills`, native `~/.agents/skills`), Gemini CLI (`~/.gemini/skills`),
Antigravity (`~/.gemini/antigravity-cli/skills`, native `~/.agents/skills`), and Cursor
(`~/.cursor/skills`), and discover read-only `~/.claude/skills/synced/*` skills without
modifying them.

Paired machines also include a compact `skills` inventory in every control `hello` (never
carrying local filesystem paths) and accept signed remote `skill` commands (`install`, `link`,
`unlink`, `adopt`, `remove`) over `/files/<sha256>` ([Control spec](/protocol/control/)).
Prompt-only bundles (`SKILL.md`, `references/`, `assets/` with no executable bits) install on a
day grant; any bundle containing `scripts/`, executable files, or paths outside those prompt
folders is refused (`confirm_required`) unless signed with a fresh passkey or device-key
`confirm`.

### Triggers

{{usage triggers}}

{{usage triggers on}}

{{usage triggers off}}

{{usage triggers status}}

{{usage trigger add}}

{{usage trigger list}}

{{usage trigger pause}}

{{usage trigger resume}}

{{usage trigger remove}}

{{usage trigger test}}

{{usage trigger line}}

Rules live in `~/.config/sessionpipe/triggers.json` (`0600`) and run only after you turn them on
at this computer's terminal. A clock rule (`--every`) fires on a local schedule with no receiver;
a notice rule (`--on <receiver> --topic <t>`) fires when a paired receiver sends a small unsigned
notice matching your filters (`--event`, `--when`, `--subject`). Every command that widens what
this computer runs (`triggers on`, `trigger add`, `trigger resume`) prints the plain-English
effect, refuses inside a harness session, and waits for a typed `yes`. Narrowing (`triggers off`,
`trigger pause`, `trigger remove`) runs without confirmation. Every event emitted by a triggered
run carries `session.triggered_by` set to the rule's name.

### Agent-owned sessions

A signed `start` command can pass `agent_id` (1 to 64 lowercase letters, digits, `_` or `-`,
starting with a letter or digit) to mark the new session as owned by a specific agent
([Control spec](/protocol/control/)). The daemon persists that single-owner (`1:N`) mapping
across restarts and sets `SESSIONPIPE_AGENT_ID` in the environment of every run of the session,
including resumes and copies, so hooks emit `session.agent_id` at tier 0 (unredacted). Another
`agent_id` cannot claim a session that already has an owner (`scope`). `agent_id` tracks
ownership and lineage only; cryptographic agent identification is a separate layer.

- **Tree-scoped `ask` guardrail.** When an agent-owned session runs `sessionpipe ask` against an
  existing session, the daemon resolves the caller's `from` / `chain` and refuses targets owned by
  another agent or unowned human sessions with `scope`. Because `from` and `chain` are
  caller-supplied on the local socket's trust boundary, treat this as a guardrail rather than
  isolation. Spawning a new child session via `ask` inherits the caller's `agent_id`, keeping the
  delegation tree under one owner.
- **Per-turn permission narrowing.** A signed `prompt` command (to a machine whose `/hello` says
  `prompt_permission: true`) can include `permission` (`read`, `safe`, `edits`, or `auto`) to run
  that single turn at `narrower(sessionBaseline, sessionMode, promptPermission, machineMode)`. Any
  attempt to widen above the session's recorded baseline or the machine's mode is refused with
  `permission`. In `inherit` mode, a session left in a narrower mode by the person (such as `plan`)
  keeps the narrower of the two. The session's recorded baseline never changes: later prompts
  without `permission` return to it. Both `taken` and `delivered` acks carry `applied` with the
  effective permission.
- **Remote stop agent.** A signed `cancel` targeting `sessionpipe:agent` with `agent_id` (to a
  machine whose `/hello` says `agent_id: true`) stops every active or in-hand run (including
  opening/reopening ACP sessions), interrupts and closes held SDK or ACP sessions, and denies
  parked permission prompts owned by that agent across the machine, leaving other agents' runs and
  human sessions untouched. Older machines without `agent_id` / `prompt_permission` fail closed
  (`bad_fields`).

### Self-update

{{usage update}}

Leaves the whole computer current in one step: the copy you type, the copy the background
service runs and the hooks all on the newest release, the service running it and hearing
from its receivers. If it can't get there it says what is wrong and the one command to run
next; if the service is busy with a turn of its own, it restarts by itself when that ends.

{{usage reinstall}}

The repair. Whatever state this computer's sessionpipe is in (several copies, several
versions, an install that was cut off, hooks or a service that name what is gone), it
leaves one clean copy of the newest release, in use everywhere, and removes the rest.
Pairings and settings are never touched. When the installed command is itself what is
broken: `npx -y sessionpipe@latest reinstall`. On macOS and Linux; on Windows it changes
nothing and names `sessionpipe update`.

{{usage update off}}

{{usage update on}}

The background service's own daily update, off or back on.

{{usage version}}

## Control

{{include packages/cli/README.md#Control}}

## Updates

{{include packages/cli/README.md#Updates}}

## Session names from claude.ai

{{include packages/cli/README.md#Session names from claude.ai}}

## The pool

{{include packages/cli/README.md#The pool}}

## Status JSON {#status-json}

{{include packages/cli/README.md#Help and status JSON}}

## Conformance

{{include conformance/README.md}}

## For agents

Every page on this site is also plain Markdown, so an agent can read it without a browser or
a scraper. Hand it the first file below and it can find the rest.

| File | What it is |
|------|------------|
| [`/agent.md`](/agent.md) | Context for an agent helping a person with sessionpipe: what it is, every command, and the rules to follow (tiers, approvals, keys). Paste it into Claude Code, Codex or any agent. |
| [`/llms.txt`](/llms.txt) | The index, in the [llms.txt](https://llmstxt.org) format, linking each page's Markdown. |
| [`/llms-full.txt`](/llms-full.txt) | The whole site in one file: this page, the protocol, the changelog. |
| `<page>/index.md` | Any page's Markdown, such as [`/docs/index.md`](/docs/index.md). Each page links it in its `<head>` as `rel="alternate" type="text/markdown"`, and has a button that copies it. |
| [`/schema/v1/`](/schema/) | JSON Schemas for every message, at the URLs their `$id`s name. |
| [`/changelog/feed.xml`](/changelog/feed.xml) | Releases, as an Atom feed. |

All of it is rebuilt from the repository on every deploy, the same way the pages are, and
the Markdown carries absolute links so a copied page still works on its own.
