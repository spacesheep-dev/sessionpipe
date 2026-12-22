# Conformance

- `harness/<name>/*.json` — `{ input: { argv, stdin, env, files }, expect: [events] }`,
  recorded from **real** hook payloads (secrets scrubbed; `npm run fixture-scan` gates it).
  `"*"` in an expected event is a wildcard for `id` and `time`. An empty `expect` is a
  payload the adapter reports nothing for (Codex's ephemeral threads).
- `tiers/<harness>.json` — what `filterEvent` returns for every expected event above at tiers 0–3, with and
  without PII, recorded ONCE from the published sessionpipe-core 0.13.3 (`scripts/tier-goldens.mjs`,
  docs/rfcs/decisions/003); `packages/core/test/tier-goldens.test.ts` holds the tree to it.
- `outbox/read.json` — byte-level read cases for the sender's outbox files (spec/OUTBOX.md §3): a partial
  trailing line, a blank line, a corrupt line, multibyte text. Run by `packages/core/test/outbox-vectors.test.ts`;
  a second implementation of the client runs the same file.
- `redaction/secrets.json`, `redaction/pii.json` — `[{ in, out }]` vectors for the rulesets.
  `secrets.json` also holds `deep` cases for the structured row (spec/PRIVACY.md §2): `in` and
  `out` are JSON values, and `out` gives itself.
- `short-id.json` — `{ harness, id, short_id }` vectors for a session's short id (spec/PROTOCOL.md §3):
  what a receiver shows and searches by must reach these.
- `delivery/*.json` — receiver scenarios: dedup, 413 split, 403 tier, retry, forget, and control
  (spec/CONTROL.md §11 lists each): polls and acks, open pairing, `control.session_tools`,
  `progress` acks, pairing renewal, starts, inherit, the pool, and what a `cancel` is acked
  with (stopped, not ours to stop, nothing to stop).
  A control scenario's `enqueue` step is the receiver's own test door: the runner signs
  the message with a test key it enrolled there, and `{run}` / `{run12}` are the run id.
  A `hello` step posts its `body` as the machine's hello (`POST {control}/hello`, the
  machine's token), so a scenario can say what the machine advertised before a start.
- `sender-403.json` — what a sender does with a 403 (spec/HTTP.md §2, the two 403 rows):
  `{ tier, body, expect: { action, max_tier? } }`, the tier the sink sends at, the 403's body,
  and `lower-tier` to a cap below that tier, or `retry` on the 5xx backoff when there is no cap
  or it lowers nothing. Run by `packages/cli/test/sink-contract.test.ts`.
- `sender-sink-exclude-folder.json` — per-sink folder exclusion delivery scenarios
  (spec/PROTOCOL.md §4, *Per-sink folder exclusions*; spec/OUTBOX.md §4, *Cursors*): two sinks
  (`all` unrestricted, `work` excluding `~/private` and NFC `~/café`), covering nested folders,
  prefix siblings, symlinks, NFC/NFD normalization, platform case sensitivity, subagents inheriting
  root `cwd`, missing `cwd` fail-closed, follow-up events without `cwd` at `offset > 0`, removing
  an exclusion without resurrecting skipped history, and replaying from the start. Run by
  `packages/cli/test/sink-exclude-fixture.test.ts`.
- `remote/<harness>/*.json` — `{ request, response: { status, body }, expect }`, answers **recorded**
  from a harness's own service (scrubbed), for the facts an adapter may ask it for once the person
  turned `remote_titles` on: claude.ai's name for a Claude Code session (spec/ADAPTERS.md, the Facts
  row). `expect.title` is the name a reader must take, or `null` for none. Read by
  `packages/core/test/claude-code.test.ts`. The exception is `pool-*.json`, which are **not
  recordings**: made-up values in the shapes Claude Code 2.1.327's own reader takes, for the
  account pool (spec/ADAPTERS.md, the Pool row), each saying so in `made_up`, as no
  account's real usage answer or headers are kept here. `pool-usage-fable.json` is
  `GET /api/oauth/usage` with a `limits[]` row for Fable (`expect.windows`: what an
  account's room is judged on; `expect.shown`: every window shown; `expect.names`);
  `pool-headers-fable.json` is a response whose `response.headers` carry `7d_oi`. Read by
  `packages/core/test/claude-code-pool.test.ts`.
- `transcripts/<harness>/*.jsonl` — transcript files as the harness writes them, scrubbed, for what
  a reader must keep and skip (spec/ADAPTERS.md, the Transcript row). Read by
  `packages/core/test/transcripts.test.ts`; `codex/picture-attached.jsonl` (a rollout recorded on
  codex-cli 0.171.0 with a picture on its start and on its resume; Codex's own instructions are
  replaced by a note of their length, the folders by neutral ones) by
  `packages/core/test/codex-transcript.test.ts`, for the title and the asks without Codex's picture
  wrapper; `packages/cli/test/turn-settle.test.ts` writes
  `interrupted-turn.jsonl` out a flush at a time, as Claude Code does, for when a turn is whole,
  and `packages/cli/test/delivered-turns.test.ts` replays `stop-hook-delivery.jsonl`,
  `subagent-handback.jsonl` and `copy-of-session.jsonl` a hook at a time, for whose words a
  turn's `user` side is. `stop-block.jsonl` is what Claude Code records around a Stop hook's
  block that carries a control message (spec/CONTROL.md §6 `prompt`): which of its words are
  the reply to that message is held by `packages/cli/test/control-reply.test.ts`, as is
  `stop-hook-ask.jsonl`, the same block carrying another session's ask (§13): the answer is
  found by the mark in the ask's paragraph, and a reader gives that paragraph back plain.
  `codex/failed-then-interrupted.jsonl` (one thread recorded on codex-cli 0.171.0 against a stand-in
  model: a turn the model's service refused, a turn stopped while a command ran, a turn that
  finished; scrubbed the same way) by `packages/core/test/codex-transcript.test.ts` too, for where
  a turn ends and how the rollout says it ended. `codex/command-exits.jsonl` (one turn of four commands,
  recorded the same way: one that fails, one that works, one with a long output that exits 3, one
  the sandbox refused) by that test as well, for how a command exited. `codex/stop-block.jsonl` (one turn
  recorded the same way, with sessionpipe's own Stop hook answered by a stand-in daemon: the
  turn's last words, the message the hook blocked with as Codex writes it down, and the answer to
  it) by that test too, for the message as the person's own turn, and by
  `packages/cli/test/control-reply.test.ts`, for which words are its answer. `codex/queued.jsonl` (a
  window recorded the same way: one turn typed into it, then a message put in Codex's own queue
  for the thread while the window had it, which Codex writes as a turn `turn_trigger: "queue"`
  began) by both tests as well, for the queued message as the person's own turn and for its
  answer, and by `packages/core/test/control-runners.test.ts`. `codex/signed-in.jsonl` (the first line of a
  thread's rollout as codex-cli 0.171.0 writes it under a ChatGPT sign-in, where it names the account
  and the person the thread was created under; recorded with a made-up sign-in, so both ids are
  made up) by `packages/core/test/codex-transcript.test.ts` as well, for a session's `account_id`.
- `control-held.json` — whether a Claude Code session is held, and by what (spec/CONTROL.md §6,
  *What counts as held*): `{ rows, written_ms_ago, ended_ms_ago?, turn_ms_ago?,
  strayed_ms_ago?, expect }`, the registry rows that name it, when its transcript was last
  written, when a run of it is known to have ended, when its own hooks last spoke of a turn
  running in it, and when a run that was asked to copy it and may have run in it ended. Run by
  `packages/cli/test/control-daemon.test.ts`.
- `control-homes.json` — which Claude Code account a session id belongs to when a machine has
  more than one config dir, including accounts that share `projects/` and `sessions/` by symlink
  (spec/CONTROL.md §6.1): `{ stores?, accounts, expect }`, the backing folders and config dirs
  with transcripts, live rows and symlinks, and `{ home }`, `{ ambiguous, live }`, or null. Run
  by `packages/core/test/claude-live-record.test.ts`.
- `control-session-ids.json` — which Claude Code session an id names (spec/CONTROL.md §6):
  `{ filed, asked, found, taken }`, the transcripts in a project folder, the id a command
  names, the file that is that session's (its exact name, or none), and whether the id is
  taken for a new session (in any spelling). Run by `packages/core/test/claude-control.test.ts`.
- `control-attention.json` — when an open attention is over without an `attention.cleared`
  (spec/CONTROL.md §7): `{ asked: { attention_id, agent_id? }, event: { type, agent_id?,
  call_id?, background?, after_ms }, closes }`, the question, a later event of its session,
  and whether that event ends it. A receiver runs it to know when to stop showing Allow /
  Deny; the reference daemon lets go of the prompt's hook by the same answers. Run by
  `packages/cli/test/control-attention.test.ts`.
- `control-acp-mode-env.json` — what an ACP agent's process is given for the machine's mode
  (spec/ADAPTERS.md, *Agents driven through ACP*): `{ harness, mode, env }`, the environment added
  for that run only (`{}`: nothing, the agent's own default). Run by
  `packages/core/test/acp-control.test.ts`.
- `control-ask-codex-rules.json` — the rules file `sessionpipe ask setup` writes for Codex and
  what Codex makes of it (spec/CONTROL.md §13, *From inside a sandbox*): `rules`, the file byte
  for byte; `readings`, `{ command, decision }` as `codex execpolicy check` decides a command
  line (`none`: no rule matched, it stays in the sandbox); `without`, `{ line_starting, command,
  decision }`, the command each line of the file is there to stop; `runs`, command lines a real
  Codex was given and where each ran. Run by `packages/cli/test/ask.test.ts`, which also tries
  `readings` and `without` on a Codex installed where the tests run.
- `turn-end-once.json` — Codex says a turn's end by its `Stop` hook and by its notify when both
  are installed (spec/ADAPTERS.md, *Codex*, Mapping): `{ ends, reported }`, the ends as the
  harness says them, each `[road, turn id]`, and the `turn.ended` events that go out. Run by
  `packages/cli/test/run-turn-end-once.test.ts`.
- `control-claude-folder-rules.json` — what a `safe` run of Claude Code may do that the folder's
  own settings allow (spec/CONTROL.md §3.1), recorded on Claude Code 2.1.327 and the Agent SDK
  0.3.332, through `claude -p` and the SDK as the daemon starts each: `runs`, each `{ name, path,
  trusted, user_allow, argv, stderr, result, expect }`, whether the person had trusted the folder
  in Claude Code, how it was started, what it printed, and what ran, what was denied, why Claude
  Code said it left the folder's allow rules out, and the note after the reply. Run by
  `packages/core/test/claude-control.test.ts`, `packages/cli/test/control-poll.test.ts` and
  `packages/cli/test/control-sdk.test.ts`.
- `control-codex-exec-stream.json` — what `codex exec --json` and `codex exec resume --json` print
  (spec/ADAPTERS.md, *Codex*, Control), recorded on codex-cli 0.171.0: `runs`, each `{ name, exit,
  lines, expect }`, stdout line for line and what a reader takes from it (`session`, `warnings`,
  and `reply` or `failed`). Run by `packages/core/test/control-runners.test.ts`.
- `control-busy-window.json` — when a message waits a moment for a window's hooks before it
  is routed (spec/CONTROL.md §6.3): `{ look, hooks_heard, has_copy, asked_before, expect }`, why
  the window's inbox was no way in, whether its hooks report to the machine, whether the window
  is the session's copy's, whether the message has waited already, and `waits` or `routes`. Run
  by `packages/cli/test/control-daemon.test.ts`.
- `control-cancel-waits.json` — when a `cancel` waits before it acts (spec/CONTROL.md §6
  `cancel`): `{ in_hand, coming: [{ kind, session, signed_ms, ready }], expect }`, what is the
  machine's to stop already, what has arrived and is not in hand yet, and `waits` or `acts`.
  Run by `packages/cli/test/control-daemon.test.ts`.
- `control-file-retry.json` — whether a machine tries a command's file again after a try at it
  failed (spec/CONTROL.md §6 `start`, *Files*): `{ failure, status?, expect }`, how the try
  ended and `retries` or `fails`. Run by `packages/cli/test/control-files.test.ts`.
- `control-hello-at-once.json` — whether a running machine says hello at once when the person
  changes its settings at the machine (spec/CONTROL.md §2): `{ change, expect }`, what was done
  (a receiver paired or removed, the folders, mode, name or asking changed, or nothing) and
  `hello` or `none`. Run by `packages/cli/test/control-poll.test.ts`.
- `control-pictures.json` — which of a command's files is a picture, and which pictures each harness
  is given natively besides the text's list (spec/CONTROL.md §6 `start`, *Pictures*; spec/ADAPTERS.md):
  `facts` is `{ name, type, bytes, expect }`, a file's signed type, its bytes in base64 (as much as
  its header needs) and `{ type, width, height, animated }` or null for a file the text lists and
  nothing more; `takes` is `{ harness, why, picture, expect }`, a picture as saved and whether that
  harness (`codex`, `acp` for an agent that says it takes images, `claude-code-sdk`, `claude-code`,
  `antigravity`) is given it. Run by `packages/core/test/pictures.test.ts`.
- `control-marks.json` — what a machine names a message by when it hands it to a live session
  (spec/CONTROL.md §6 `prompt`): `{ id, mark, channel }`, the receiver's unsigned `id`, the mark
  it makes for a frame and for a channel's tag, and null for every id that is not a whole ULID.
  Run by `packages/core/test/frames.test.ts` and `packages/cli/test/control-reply.test.ts`.
- `control-order.json` — the order a machine delivers one session's control messages in
  (spec/CONTROL.md §6 `prompt`): `{ steps: [{ arrive | done | drop }], expect: [ids] }`, a
  poll's messages arriving together, the running one finishing, one being refused. Run by
  `packages/cli/test/control-line.test.ts`; a second implementation of the machine runs the
  same file.
- `triggers/*.json` — the person's trigger rules, the notices a receiver sends, their acks, the
  hello's topics and the clock (spec/CONTROL.md §14). A scenario file is `{ spec, note, cases }`;
  a case is `{ name, machine, triggers, steps }` and what the machine knew before it:
  - `machine`: `{ mode, folders, harnesses, receivers, places, levels? }`, the machine's mode
    (`safe`, `auto`, `inherit`), its allowed folders, the harnesses it runs headlessly, the
    receivers it is paired with (by host), `places` (`{ home, config, state, harnesses, system, platform }`,
    what a rule's folder is checked against: CONTROL.md §14.1, *The folder's floor*) and, where a
    case needs it, `levels` (per harness, the levels it takes here, as a hello's
    `start.<harness>.permissions`; absent, the harness takes every level. A case with Codex gives
    `levels.codex`, `[read, safe, auto]`: Codex has no `edits`);
  - `triggers`: `<config>/triggers.json` exactly (`null`: no file). `triggers_ok: false` marks a
    file the machine must refuse whole, and so read as triggers off;
  - optional: `sessions` (`{ "<harness>:<id>": { level, held, folder } }`, the sessions a rule
    continues, their recorded level, whether a window holds one, and the folder the session runs
    in, which a run of a rule continuing it uses (one with no `folder` is a session whose folder
    the machine can't tell: refused `folder`); a session not listed is gone), `seen`
    (notice ids already seen, `{ receiver, id, at }`), `today` (the rules' runs earlier that local
    day, `{ rule, subject, state, at, result }`), `starts` (`{ running, last_hour, headless? }`, the
    starts counted against the machine's caps: in progress, and in the sliding hour, the latter
    made at the first step's instant; and the headless turns no trigger made in the machine's
    slots), `limits` (`{ start_concurrent?, headless? }`, 2 and 3 when absent), `last_tick` (per clock rule; a rule with none was first seen when it first appeared, or at its resume or new `every`, and an interval's first tick is one interval after it), `zone` (the machine's time
    zone, for the day and the clock).
  Each step has an `at` and at most one of: `poll` (`{ receiver, body }`, a poll answer that
  receiver gave), `hello` (the receiver a hello goes to now), `change` (the rules file as the
  person changed it at the machine), `tick` (a clock rule's time came), `wake` with `asleep` (the
  machine slept from `asleep` and woke at `at`), `release` (a window let go of that session),
  `sessions` (sessions as they are now: each named one replaced, or `null` when gone),
  `start_ended` (that many starts no trigger made ended), `headless_ended` (that many headless
  turns no trigger made ended), `run_ended` (the indexes of triggered runs that ended), `machine` (the machine's settings as the person changed them at its terminal,
  the fields given), `resume` (the person ran `trigger resume` for that rule), `permission` (a
  triggered run raised a prompt); a step with none is time passing to `at`. Within a step, waiting
  runs whose deadline passed (a deadline is exclusive) are settled first, refused for what they
  waited for (`busy`, `held`, `start_limit`), then every waiting run that may begin does, in the
  order taken, then what the step does, then again every waiting run that may begin. A `hello`
  goes only to a receiver in `machine.receivers`. Its `expect` holds what must follow: `acks`
  (`{ id, outcome, code?, session? }`, the machine's clock aside; `"<harness>:*"` is a session the
  run made), `runs` (`{ rule, run, env }`, `run` being `config.proto`'s `TriggerRun` and `env` what
  the run's environment gains), `triggers` (a hello's), `hello: true` (a hello goes out at once),
  `history` (`{ rule, result, code?, subject?, state? }`, lines a rule's history gains, every
  run and refusal of a rule that took the cause, a notice's with its subject and state; `result`
  is `ran`, `refused`, `failed`, `missed` or `dropped`, in the order written within one rule), and `unacked` (ids past the fiftieth), `cancelled` (the
  indexes, in the case's order, of the triggered runs a `triggers off` cancels), `paused` (rules
  the machine paused), `message_acks` (the poll's messages, which the command path acks) and
  `answered_by_machine` where a case says them. An absent list means none, and `hello` absent
  means no hello goes out at once. Acks are compared by `id`: their order within a step is not
  part of the protocol. `rules-file.json` (`{ places, cases: [{ name, file, ok, places? }] }`, a
  case's own `places` where it has one) and `subject-patterns.json` (`{ pattern, ok,
  matches?, misses? }`) are the reader's alone, and `trigger-line.json` (`{ cases: [{ name,
  rule, line, argv }] }`) is `trigger line`'s, run by `packages/core/test/trigger-line.test.ts`. Run by `packages/core/test/trigger-fixtures.test.ts`
  against the definition's functions and a small model of CONTROL.md §14.7, which checks every
  expectation of every step; the daemon's tests run the same files against the daemon. Only a
  daemon can show: a clock in a time zone other than UTC (every case here is `UTC`), a waiting
  run that outlives a restart, real paths against the allowlist, the levels a harness's binary
  takes, a hello and an ack actually sent and retried, and that a permission prompt is left to
  the harness (`answered_by_machine: false`).
- `control-vectors/*.json` — signed control commands, valid and broken, and enrollment
  proofs, each with the verdict every verifier must reach (spec/CONTROL.md §5). Run by
  `packages/core/test/control-vectors.test.ts`; `npm run vectors` writes the ones not yet
  there and keeps the rest (`SESSIONPIPE_WRITE_VECTORS=all` rewrites every one).

Filled in M1. Run with `npm run conformance`, or against a live receiver with
`npx sessionpipe-conformance https://host`.
