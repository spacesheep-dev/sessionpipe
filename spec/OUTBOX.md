# The outbox

> This document describes the sender's local state, not the wire. It is Apache-2.0 with the code, not part of the CC BY protocol. The words MUST, SHOULD and MAY are used as in RFC 2119. Status: **Describes the reference client as of 0.13.3**; a second implementation (RFC 0002) MUST produce the same files.

The outbox is where a sender's events wait between the hook that produced them and the
sinks that deliver them. It is also read directly by a receiver on the same machine
(sessionpipe-gui's outbox source, `sessionpipe tail`), so its layout is an interface,
not an implementation detail. Three promises from [PROTOCOL.md §6](PROTOCOL.md): never
lose, never duplicate, redact before anything is written.

## 1. Layout

Under the state directory (`$SESSIONPIPE_STATE`, else `$XDG_STATE_HOME/sessionpipe`, else
`~/.local/state/sessionpipe`; on Windows `%LOCALAPPDATA%\sessionpipe`), every directory
`0700` and every file `0600`:

| Path | Holds |
|---|---|
| `outbox/<harness>/<session>.jsonl` | the session's events, one JSON object per line, append-only |
| `outbox/<harness>/<session>.seq` | the next `session.seq`, as decimal text |
| `facts/<harness>/<session>.json` | per-session machine facts, including the frozen `origin` record for folder exclusions |
| `cursors/<sink>.json` | one sink's byte offsets into session files: `{"<harness>/<session>": <offset>}` |
| `locks/<name>.lock` | a lock: `"<pid> <16 hex>"` |
| `jobs/<id>.json` | a hook's job for the worker (hook and worker only; not read by anything else); a payload over 1 MiB follows the job's JSON line, after its `\n`, as it came |

`<harness>`, `<session>` and `<sink>` in a file name are the **safe id** of the value:
every character outside `A-Za-z0-9_.-` replaced by `_`, cut to 160 characters. The
cursor key uses the raw values, not the safe ids.

## 2. Writing

- **Append only.** An event is written as `JSON.stringify(event)` followed by `\n`, in one
  `append` call per batch. A later append MUST NOT rewrite earlier bytes. Two processes
  appending to one file MUST NOT tear a line: the writer appends whole lines in one write.
- **A line a reader can read.** A line longer than 2 796 202 UTF-16 code units (8 MiB / 3:
  as UTF-8 it might not fit the largest read, §3) would stop every read of its session at
  it. Such an event is written with its `data` cut as the filter cuts it for every sink
  (`user`, `assistant`, `input`, `output`, `message`, a delegation's `text` and `reply`), and
  every other value of `data` whose JSON is longer than 64 KiB cut to that, as text, with
  `…`. Its strings are already redacted, so each sink is sent what the whole event would
  have given it. An event that fits is written as it is.
- **After a cut line.** When the file's last byte is not `\n`, an earlier append was cut
  short (a full disk, a file-size limit, a killed process). The next append MUST begin
  with `\n`, in the same write, so the cut line ends there and only its event is lost.
  Two writers that hold no lock can each take the other's write in progress for a cut
  line; that leaves a blank line, which a reader skips (§3).
- **seq.** `nextSeq` reads `<session>.seq`; if it is missing, empty or not a decimal, the
  counter is recovered as one more than the last line of the session file that carries a
  numeric `session.seq`, or 0 when none does. The file is then written with the next
  value. The counter survives pruning: a session resumed after its file was pruned counts
  on from where it was, so a receiver's `(harness, session id, seq)` dedup never takes new
  events for old ones.
- **A session lock** (`locks/<safe harness>-<safe session>.lock`) is held while a worker
  writes facts and appends to that session (draining runs without holding the session lock,
  under `flush`), so two workers never interleave.
- **Frozen origin (`facts.origin`).** Before redacting and appending a session's first
  event (live or backfilled), the sender captures an immutable `origin` record under the
  session lock in `facts/<harness>/<session>.json`:
  - `status`: `"resolved"` (carries raw `cwd` and resolved `real_cwd`), `"failed"` (carries
    `reason` and optional `cwd`, when the initial path was invalid, redacted, unresolvable,
    or collided on `safeId`), or `"unknown"` (initial event had no `cwd`).
  - `raw_id`: the raw `session.id` that owns the file; a later event with a different raw
    `session.id` mapping to the same safe id transitions `origin` to `status: "failed"`
    with `reason: "session_id_collision"`, failing closed for restricted sinks.
  - `parent_id`: the subagent's parent session id when known.
  - `confirmed_root`: `false` when a harness whose subagent `parent_id` may arrive on a
    delayed opener (OpenCode, Antigravity) has not yet delivered an opener or `parent_id`;
    restricted sinks hold delivery without advancing cursors until an opener confirms a
    root (`confirmed_root: true`) or supplies `parent_id`.
  - Once written, `cwd` and `real_cwd` are immutable: delivery uses `real_cwd` directly
    without re-resolving symlinks, and a later hook cannot replace a `"failed"` or
    `"unknown"` origin with an allowed directory.

## 3. Reading

A reader keeps a byte offset per session file and reads from it:

- Lines are read whole. A trailing line without `\n` is a write in progress and MUST be
  left for the next read; the offset stops before it.
- A blank line is skipped and its bytes consumed. A line that is not JSON is skipped and
  its bytes consumed.
- Offsets count **bytes**, not characters.
- A read takes at most `maxEvents` events; it reads in chunks of 1 MiB and MUST read on
  until the batch is full or the file ends, so a run of lines that parse to nothing never
  stops it. One line longer than a chunk gets a larger one, doubling up to 8 MiB; a line
  longer than 8 MiB stops the read before it, without hanging.
- A read from an offset at or past the end of the file, or of a session with no file,
  returns no events and the offset it was given.

`sessions()` lists every `*.jsonl` under `outbox/`, newest modification first; a
stray file that is not `.jsonl` is skipped.

## 4. Cursors

One file per sink. The map moves **only when the sink acknowledged** a batch (a 2xx),
except for tool events thinned for that sink (`--tools main|beat`) and sessions excluded by
that sink's local `exclude_folders` list ([PROTOCOL.md §4](PROTOCOL.md#4-event-vocabulary)). It is written whole to
`<file>.<pid>.tmp` and renamed into place. A missing file, one cut off mid-write, or one
holding anything but an object reads as an empty map, never as "past anything". A failed
delivery re-reads the same bytes; a crash between the append and the cursor move loses
nothing, because the next drain re-reads.

For a session excluded on a sink, the drain advances that sink's cursor past the session's
bytes without a transport 2xx, subject to three rules:

- The cursor advances only to a complete `\n`-terminated line boundary (`completeOffset`),
  never past a partial trailing write in progress.
- Excluded cursor advances are tracked independently of in-flight delivery batches and are
  committed even when an unrelated allowed batch fails and retries.
- Before weakening or removing an exclusion on a sink, the client sweeps any unread
  excluded backlog under the `flush` lock so previously excluded history is not delivered
  unless the person explicitly replays from the start.

Cursors do not advance when `exclude_folders` is invalid (delivery is held) or when a
subagent's `parent_id` is transiently unresolved (held until the parent arrives).

## 5. Locks

`locks/<name>.lock` is created with `O_EXCL` (`wx`) holding `"<pid> <nonce>"`. It is stale
when its process is gone or it is older than 5 minutes (a worker lives 15 seconds). A stale
lock is taken over by **renaming it aside first**: of two takers that both judged it stale,
one rename wins; a taker that moved a fresh lock made in between puts it back and stands
down. The release deletes the file only while it still holds this taker's content, so a
lock taken over cannot be wiped by its old holder. `processAlive(pid)`: a pid that cannot
be read counts as running, and the age rule decides.

Named locks today: `flush` (the drain, `prune`, `replay`, `forget`, and exclusion updates),
`config` (serialized `config.json` read-modify-write mutations), `relax` (append barrier
held while relaxing exclusions and sweeping excluded cursors), and one per session (§2).

## 6. Pruning

Files whose modification time is older than the window (30 days by default) are removed,
and every sink's cursor keys into them go first, under the `flush` lock. The `.seq` file
stays (§2). While a drain holds the lock nothing is pruned. A prune never throws.

## 7. Vectors

[`conformance/outbox/read.json`](../conformance/outbox/read.json) holds byte-level
read cases (a partial trailing line, a blank line, a corrupt line, multibyte characters, a
read from past the end) with the events and offsets a reader MUST return. The reference
client runs them in `packages/core/test/outbox-vectors.test.ts`; a second implementation
runs the same file.
