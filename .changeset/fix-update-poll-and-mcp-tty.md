---
"sessionpipe": patch
---

Fix `sessionpipe update` stalls and false "stopped answering" failures, and add an interactive TTY hint for `sessionpipe mcp`:

- Use `wait=1` on a newly started daemon's initial control poll (before switching to 25 s long-polls) so healthy receivers confirm in ~1 s during `sessionpipe update`, and abort timed-out polls with a clear `poll timed out after 35 s` error message.
- Tolerate transient `null` status probes (requiring 4 consecutive misses before reporting the daemon stopped answering) and stop waiting after 5 s once unreachable receivers remain in an error state instead of stalling for 40 s.
- Print a 1-line startup hint to `stderr` when `sessionpipe mcp` is run interactively in a TTY (keeping piped MCP stdio untouched).
