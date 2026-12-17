---
"sessionpipe": minor
"sessionpipe-core": minor
---

Add per-sink folder exclusions (`exclude_folders` on `SinkConfig`, issue #400).

- Configure excluded folders per sink via `sessionpipe sink add ... --exclude-folder <dir>` or manage them on an existing sink with `sessionpipe sink exclude <name> [add|remove <dir>… | clear]`.
- Matching follows `CONTROL.md §14.1` (NFC, case-insensitive on macOS and Windows, Windows trailing dots/spaces, real paths with symlinks followed, local `~` expansion).
- Decisions are fixed at each session's pre-redaction starting real path and apply across verified subagent `parent_id` chains, failing closed on unknown, unreadable, or unresolvable origins, unconfirmed late-parent sessions, raw session ID collisions, duplicate or case-colliding sink cursor names, or invalid `exclude_folders` configuration.
- Relaxing exclusions (`remove`/`clear`) sweeps unread excluded cursors under the `config`, `flush`, and `relax` append-barrier locks before writing `config.json` atomically, aborting if enumeration, facts, or mixed session histories cannot be evaluated safely.
- `sessionpipe forget` skips sinks whose exclusions hide the session or have invalid exclusion config by default (`--all` sends `session.forgotten` to every active sink).
- Older clients ignore unknown keys in `config.json`; require `sessionpipe >= 0.23.0` on any machine using `exclude_folders`.
