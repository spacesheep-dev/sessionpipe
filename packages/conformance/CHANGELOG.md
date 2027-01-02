# @sessionpipe/conformance

## 0.23.0

### Minor Changes

- 4981dbb: Agent ownership (`agent_id`), per-turn permission narrowing, and remote stop-agent
  
  - `start` accepts an optional `agent_id` (`1..128` printable ASCII, no whitespace) that stamps `SESSIONPIPE_AGENT_ID` into the launched harness environment, records the session's owner in `state.json` once the session opens, and carries ownership through `session.started` / `session.status` telemetry and sub-agent spawns via `ask`.
  - `prompt` accepts an optional `permission` (`read` | `safe` | `edits` | `auto`) that can only narrow the pairing's baseline (and any narrower session mode in `inherit` mode, such as `plan` or `dontAsk`). Busy held SDK sessions and live driven queues refuse an explicit `permission` that would run at a wider level rather than silently widening.
  - `cancel` accepts `agent_id` (mutually exclusive with `session`) to stop every running and queued session owned by that agent on this machine, including in-flight starts and ACP sessions still opening or fetching attachments.
  - `hello` and `pair` advertise additive capability booleans `prompt_permission` and `agent_id` so receivers can discover support before sending the new fields. Existing verifiers fail closed (`bad_fields`) on unknown fields, and wire changes are strictly additive (`buf breaking` clean).

## 0.22.1

No changes in this release.

## 0.22.0

No changes in this release.

## 0.21.0

No changes in this release.

## 0.20.1

No changes in this release.

## 0.20.0

No changes in this release.

## 0.19.1

No changes in this release.

## 0.19.0

No changes in this release.

## 0.18.6

No changes in this release.

## 0.18.5

No changes in this release.

## 0.18.4

No changes in this release.

## 0.18.3

No changes in this release.

## 0.18.2

No changes in this release.

## 0.18.1

No changes in this release.

## 0.18.0

No changes in this release.

## 0.17.0

No changes in this release.

## 0.16.1

No changes in this release.

## 0.16.0

### Patch Changes

- 2b42b0d: conformance: a fixture run reads only the folder it was given, and holds an event's data to the fixture exactly
  
  Four changes to `sessionpipe-conformance`, from a security scan of the repository's tooling.
  
  An event's `data` now has to match the fixture field for field: a field the adapter sends that the fixture does not name is a miss (`[0].data.output: not in the fixture`). Before, the fixture's fields were compared and anything extra passed, so an adapter could start sending more than its fixtures vouch for and still read as conformant. `"*"` is still a wildcard for a value, and a session's facts are compared as before (the fixture's fields; a harness's environment adds others).
  
  A symbolic link under the folder you name is an error that names the link (exit code 2), instead of being followed to a file or a folder somewhere else on the machine.
  
  A fixture whose fields are the wrong kind (`input.argv` that is not a list of strings, an `expect` entry that is not an object, an `env` that is not a map of strings) is a `FAIL` row that says which, instead of an exception that ends the run.
  
  Control characters in a fixture's path or in an error are printed as `\xNN`, so a file name cannot move the cursor or recolour the terminal of whoever runs the suite.

## 0.15.0

No changes in this release.

## 0.14.2

No changes in this release.

## 0.14.1

No changes in this release.

## 0.14.0

No changes in this release.

## 0.13.8

No changes in this release.

## 0.13.7

No changes in this release.

## 0.13.6

No changes in this release.

## 0.13.5

No changes in this release.

## 0.13.4

No changes in this release.

## 0.13.3

No changes in this release.

## 0.13.2

No changes in this release.

## 0.13.1

### Patch Changes

- 898c7af: `sessionpipe-conformance` runs a single fixture file as well as a folder, takes `HTTPS://` in any case, and says in one line which path it could not read (the target, or an entry under it) or that a folder holds no `.json` fixtures (exit 2), instead of a stack trace. A file that is not an adapter fixture (a control vector, a delivery or redaction fixture), is not JSON, or cannot be read is a failure row naming why, instead of "no adapter undefined" or a throw that ends the run.

## 0.13.0

No changes in this release.

## 0.12.0

### Minor Changes

- 6e4890b: A session waiting on its own background work no longer reads idle on a receiver until the work ends (#153). `turn.ended.background` leaves out sessionpipe's own waiter (`sessionpipe wait`, which ends only when a message arrives, and so held every reachable session at "working"), `subagent.ended` carries `background`, the count once that subagent is out of it, and PROTOCOL.md §4 says a receiver SHOULD keep such a session as working until its next `turn.ended` or `session.ended`, not until the next event, which was always the workflow's own. Fixtures: `harness/claude-code/stop-waiter` (recorded on 2.1.312) and `subagent-stop`.

## 0.11.0

No changes in this release.

## 0.10.0

### Patch Changes

- fae77a5: `session.launched_by`: the session that started this one, as `<harness>:<id>`, read from `SESSIONPIPE_LAUNCHED_BY` in the hook's environment (PROTOCOL.md §3). A script that runs `claude -p` for a session sets it, and a receiver can group the run under its launcher without reading it as a subagent. A subagent keeps its `parent_id` and gets no `launched_by`.

## 0.9.0

### Minor Changes

- d525320: A `devin` adapter: Devin CLI (Cognition) sessions are reported like any other harness. `sessionpipe install` (or `--devin`) writes the eight event names Devin accepts into the `hooks` key of its user config file; the payload maps to the protocol's events, the folder comes from `DEVIN_PROJECT_DIR` (nothing in the payload names it), and tier 2, the model, the title and the times are read read-only from Devin's own SQLite session store — through a new `readers/sqlite.ts` that works on Node 20 too (in-process `node:sqlite`, else a short child process, else the `sqlite3` CLI, else no turns). Eight fixtures recorded from real runs on 3000.11.3. Also: the `claude-code` adapter now drops a payload with no `transcript_path` and a non-UUID session id — that is another harness running our entry in `~/.claude/settings.json`, not Claude Code — and the worker logs a dropped event instead of discarding it in silence when no adapter owns its harness name.
- 3fd0041: Review fixes to the Devin adapter and two gaps it exposed.
  
  `devin`: a turn is now timed by the message's own `metadata.created_at`, not by `message_nodes.created_at` — that column is the time the row batch was last **saved**, one value for the whole chain, rewritten on every save and not monotonic along it, so every turn of a session was reported at the same wrong instant. The chain read is now bounded by the cursor and caps from the newest end: past 4000 nodes the old query kept the 4000 **oldest** and then delivered nothing ever again, and every Stop re-read the chain's root (a 17 kB system prompt and four more system blocks). `installed()` reports `inactive`, not `current`, when the config file holds any event name Devin does not know — Devin then loads no hooks from that file at all, ours included — and `install()` says so too. A `tool_response` that is not an object no longer loses its output. `facts()` takes the hook's environment (new optional argument on the `Adapter` interface), so a job swept by a worker another harness's hook spawned still reads the right config and session store.
  
  `sessionpipe uninstall` takes the same `--<harness>` selection `install` has, removes the shared hook launcher only on a full uninstall, and refuses an all-harnesses uninstall when `SESSIONPIPE_CONFIG`/`SESSIONPIPE_STATE` point away from this machine while other harnesses would still be read from `$HOME` (pass `--all` to mean it). The hook forwards `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `APPDATA` in the job file, beside the per-harness variables already there. The control wait — up to 125 s on a `PermissionRequest` — now applies the same "this is not a Claude Code payload" test the worker does, so our entry in `~/.claude/settings.json` run by another harness returns at once. A payload no adapter claims is logged rather than dropped in silence.
  
  Tests: the Devin session-store tests build their fixture through the `sqlite3` binary where `node:sqlite` is absent, so they run on the Node 20 floor — where the `cli` engine is the only way into a database, and where all seven used to skip. Each engine is asserted where it works and skipped only for itself; `inlineParams` and the adapter's own chain query are covered.

### Patch Changes

- 81764cc: Codex: only the person's own threads become sessions.
  
  - An ephemeral thread is no longer reported: its hooks carry `transcript_path: null` and its notify finds no rollout. Codex Desktop runs its own background work this way (ambient suggestions and their safety review, a new chat's title), and so does `codex exec --ephemeral`. Each used to arrive as an untitled session with no turns, often with `/` as its folder.
  - A subagent's thread is no longer a session of its own. Its parent already reports it (`SubagentStart` / `SubagentStop`, its tool calls), so its notify and its rollout (backfill) report nothing. A fork the person made is still a session.
  - Inside a subagent, Codex sends the parent's `session_id` with the subagent's own rollout. That file is no longer read as the parent's transcript, so the parent's running turn (`turn.progress`) no longer shows a subagent's words.
  - Conformance: a harness fixture with an empty `expect` is a payload the adapter must report nothing for.
- a68bf97: The CLI entry runs only when invoked as the script, so the package can be imported by tests. Output and exit codes are unchanged.

## 0.8.0

### Patch Changes

- ea1d43a: Build on TypeScript 7 (`baseUrl` dropped from every tsconfig; `paths` already resolved relative to the file). Dev-only: published output is unchanged.

## 0.7.0

No changes in this release.

## 0.6.1

No changes in this release.

## 0.6.0

No changes in this release.

## 0.5.0

No changes in this release.

## 0.4.2

No changes in this release.

## 0.4.1

No changes in this release.

## 0.4.0

No changes in this release.

## 0.3.0

No changes in this release.

## 0.2.0

No changes in this release.

## 0.1.1

### Patch Changes

- 08b5d89: READMEs carry the published (unscoped) package names.
- a360ee8: Published under unscoped names (sessionpipe-core, sessionpipe-receiver, sessionpipe-conformance) until the @sessionpipe npm org exists.

## 0.1.0

### Minor Changes

- c75aaa0: Core: adapters for Claude Code, Codex, Gemini CLI and Antigravity; the secrets@1 and pii@1 rulesets and the tier filter; outbox, cursors, locks; file, stdout and HTTP sinks. CLI: install, uninstall, sink, status, doctor, tail, backfill, forget, replay, update; the hook entry imports only node: builtins. Conformance: adapter fixture runner.

### Patch Changes

- Updated dependencies [e918475]
- Updated dependencies [c75aaa0]
  - @sessionpipe/core@0.1.0
