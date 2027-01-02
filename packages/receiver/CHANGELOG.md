# @sessionpipe/receiver

## 0.23.0

No changes in this release.

## 0.22.1

No changes in this release.

## 0.22.0

### Minor Changes

- e999547: The background service takes a receiver's notices and runs the rules they fit
  
  - Every hello says `triggers`: on, with the topics each receiver may send notices on, or off. A hello goes at once when that changes: a rule added, paused, resumed or removed, `sessionpipe triggers on|off`, a pause the machine made, or a second pairing on a rule's receiver. Hellos go one at a time, so the last one a receiver hears is what is so now.
  - Each notice of a poll answer, at most 50, is checked in the order CONTROL.md §14.7 gives: its id, the switch, its shape and times, whether it expired, whether this receiver sent it in the last 25 hours, and the first rule it fits. Its id is recorded on disk before anything runs, so a notice runs at most once, across a restart too. One that can't be recorded is not acked and runs nothing; the receiver sends it again.
  - A notice sent again while its run is still getting ready (a sign-in check, say) is not acked until the run says `taken` or `ran`: the receiver never hears `duplicate` first.
  - Each notice is acked at `POST {control}/notices/ack`, 50 at a time, and its ack is kept on disk until the receiver accepts it. One ack waits per notice: the final one replaces `taken`, and `duplicate` never goes out ahead of it. At most 2 000 wait for one receiver; past that the oldest that is neither `ran` nor `taken` is dropped. An ack goes back to the pairing its notice came from, even when another pairing on the same host was added meanwhile.
  - `sessionpipe triggers off` holds for the next notice at once, before the file watcher notices the change.
  - A run that waits is saved before its notice is told `taken`, so a crash between the two can't leave a `taken` that never gets a final ack.
  - A receiver that sends notices on every answer is polled at most once a second, and this computer remembers at most 20 000 of one receiver's notice ids at a time; past that a new notice waits.
  - Two pairings on one host: neither can trigger a rule, and both are told triggers are off. A second service that doesn't run the rules says off, acks nothing and writes none of their files.
  - `sessionpipe-core` exports `receiverName`, the name a rule gives its receiver, so `trigger add` and the service read it the same way. An address with no host names no receiver.
  - `sessionpipe-receiver` exports the notices half of a receiver as plain functions over one machine's state: `onHello`, `offer`, `forPoll` and `onAcks`, and a file to keep it in. A receiver built on them sends only topics the last hello listed, keeps one notice per subject, and never lets `duplicate` or a later final replace a `ran` it already has.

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

No changes in this release.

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

No changes in this release.

## 0.13.0

No changes in this release.

## 0.12.0

### Minor Changes

- 6e4890b: A session waiting on its own background work no longer reads idle on a receiver until the work ends (#153). `turn.ended.background` leaves out sessionpipe's own waiter (`sessionpipe wait`, which ends only when a message arrives, and so held every reachable session at "working"), `subagent.ended` carries `background`, the count once that subagent is out of it, and PROTOCOL.md §4 says a receiver SHOULD keep such a session as working until its next `turn.ended` or `session.ended`, not until the next event, which was always the workflow's own. Fixtures: `harness/claude-code/stop-waiter` (recorded on 2.1.312) and `subagent-stop`.

## 0.11.0

No changes in this release.

## 0.10.0

No changes in this release.

## 0.9.0

### Minor Changes

- d525320: A `devin` adapter: Devin CLI (Cognition) sessions are reported like any other harness. `sessionpipe install` (or `--devin`) writes the eight event names Devin accepts into the `hooks` key of its user config file; the payload maps to the protocol's events, the folder comes from `DEVIN_PROJECT_DIR` (nothing in the payload names it), and tier 2, the model, the title and the times are read read-only from Devin's own SQLite session store — through a new `readers/sqlite.ts` that works on Node 20 too (in-process `node:sqlite`, else a short child process, else the `sqlite3` CLI, else no turns). Eight fixtures recorded from real runs on 3000.11.3. Also: the `claude-code` adapter now drops a payload with no `transcript_path` and a non-UUID session id — that is another harness running our entry in `~/.claude/settings.json`, not Claude Code — and the worker logs a dropped event instead of discarding it in silence when no adapter owns its harness name.
- 3fd0041: Review fixes to the Devin adapter and two gaps it exposed.
  
  `devin`: a turn is now timed by the message's own `metadata.created_at`, not by `message_nodes.created_at` — that column is the time the row batch was last **saved**, one value for the whole chain, rewritten on every save and not monotonic along it, so every turn of a session was reported at the same wrong instant. The chain read is now bounded by the cursor and caps from the newest end: past 4000 nodes the old query kept the 4000 **oldest** and then delivered nothing ever again, and every Stop re-read the chain's root (a 17 kB system prompt and four more system blocks). `installed()` reports `inactive`, not `current`, when the config file holds any event name Devin does not know — Devin then loads no hooks from that file at all, ours included — and `install()` says so too. A `tool_response` that is not an object no longer loses its output. `facts()` takes the hook's environment (new optional argument on the `Adapter` interface), so a job swept by a worker another harness's hook spawned still reads the right config and session store.
  
  `sessionpipe uninstall` takes the same `--<harness>` selection `install` has, removes the shared hook launcher only on a full uninstall, and refuses an all-harnesses uninstall when `SESSIONPIPE_CONFIG`/`SESSIONPIPE_STATE` point away from this machine while other harnesses would still be read from `$HOME` (pass `--all` to mean it). The hook forwards `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `APPDATA` in the job file, beside the per-harness variables already there. The control wait — up to 125 s on a `PermissionRequest` — now applies the same "this is not a Claude Code payload" test the worker does, so our entry in `~/.claude/settings.json` run by another harness returns at once. A payload no adapter claims is logged rather than dropped in silence.
  
  Tests: the Devin session-store tests build their fixture through the `sqlite3` binary where `node:sqlite` is absent, so they run on the Node 20 floor — where the `cli` engine is the only way into a database, and where all seven used to skip. Each engine is asserted where it works and skipped only for itself; `inlineParams` and the adapter's own chain query are covered.

### Patch Changes

- a68bf97: The CLI entry runs only when invoked as the script, so the package can be imported by tests. Output is unchanged.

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

### Patch Changes

- Updated dependencies [e918475]
- Updated dependencies [c75aaa0]
  - @sessionpipe/core@0.1.0
