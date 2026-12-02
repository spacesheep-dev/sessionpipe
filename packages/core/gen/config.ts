// SPDX-License-Identifier: Apache-2.0
// GENERATED from proto/sessionpipe/v1/*.proto by tools/doors; do not edit. `npm run schemas` rewrites it.
// The wire's shapes as TypeScript: snake_case keys, numbers for every integer, enums as their words.

/** Secret backend where a sink's token and signing secret are stored outside config.json. */
export type TokenStore = "keychain" | "secret-service";

/** Which tool events a sink receives (spec/HTTP.md, issue #208). */
export type ToolEventMode = "all" | "main" | "beat";

/** One configured destination for session events in config.json. */
export interface SinkConfig {
  /** Short unique name identifying this sink on this machine. */
  name: string;
  /** Destination URL (`https://...`, `otlp:URL`, `otlp+http(s)://...`, `file:PATH`, or `stdout`). */
  url: string;
  /** Maximum privacy tier sent to this sink (0 to 3). */
  tier: 0 | 1 | 2 | 3;
  /** Whether PII redaction is enabled for this sink. */
  pii?: boolean | undefined;
  /** Deprecated per-sink control flag; control is configured per machine (spec/CONTROL.md §2). */
  control?: boolean | undefined;
  /** Bearer token sent to an HTTP receiver (inline only when no external store is used). */
  token?: string | undefined;
  /** Standard Webhooks signing secret (`whsec_...`). */
  secret?: string | undefined;
  /** External secret store holding `token` and `secret` when not stored inline. */
  token_in?: TokenStore | undefined;
  /** Maximum tier advertised by the receiver's well-known file. */
  max_tier?: 0 | 1 | 2 | 3 | undefined;
  /** Tool event cadence requested by the receiver's well-known file. */
  receiver_tools?: ToolEventMode | undefined;
  /** RFC 3339 timestamp when the receiver's well-known document was last fetched. */
  well_known_at?: string | undefined;
  /** RFC 3339 timestamp when a worker last attempted to refresh the well-known document. */
  well_known_checked_at?: string | undefined;
  /** Reason this sink is paused, when delivery has been halted. */
  paused?: string | undefined;
  /** Local override for which tool events this sink receives. */
  tools?: ToolEventMode | undefined;
  /** Extra HTTP headers for OTLP sinks (inline only when no external store is used). */
  headers?: Record<string, string> | undefined;
  /** Lowercase names of OTLP headers whose values live in `token_in`. */
  header_names?: string[] | undefined;
}

/** Per-harness installation state stored in config.json. */
export interface HarnessConfig {
  /** Whether sessionpipe hooks are enabled for this harness. */
  enabled?: boolean | undefined;
  /** Config files created from scratch during `sessionpipe install`, removed on uninstall. */
  created?: string[] | undefined;
  /** Whether Claude Code's status line is managed by sessionpipe (`install --status-line`). */
  status_line?: boolean | undefined;
}

/** Machine-level configuration stored in `~/.config/sessionpipe/config.json` (mode 0600). */
export interface Config {
  /** Human-readable name for this machine (defaults to the hostname without local suffixes). */
  machine?: string | undefined;
  /** Configured event destinations; empty means events stay local in the outbox. */
  sinks: SinkConfig[];
  /** Per-harness installation settings keyed by harness name. */
  harnesses: Record<string, HarnessConfig>;
  /** Whether the background control daemon checks npm once a day for newer releases. */
  update_check?: boolean | undefined;
  /** Number of days to retain local outbox files before pruning. */
  keep_days?: number | undefined;
  /** Whether sessionpipe may read a harness's sign-in to fetch remote session titles. */
  remote_titles?: boolean | undefined;
}

/** Record of a completed automatic or manual self-update. */
export interface UpdateApplied {
  /** Version that was running before the update. */
  from: string;
  /** Version installed and restarted onto. */
  to: string;
  /** RFC 3339 timestamp when the update completed. */
  at: string;
  /** Elapsed milliseconds for the install step. */
  ms: number;
}

/** Record of a failed automatic update attempt. */
export interface UpdateFailure {
  /** Target version that failed to install. */
  version: string;
  /** RFC 3339 timestamp when the attempt failed. */
  at: string;
  /** Error message summarizing why installation failed. */
  error: string;
}

/** Auto-update state persisted in `state/control/update.json`. */
export interface UpdateRecord {
  /** RFC 3339 timestamp of the last npm registry check. */
  checked_at?: string | undefined;
  /** Latest version returned by the registry, or null when the check failed. */
  latest?: string | null | undefined;
  /** Error from the last check, or null when it succeeded. */
  error?: string | null | undefined;
  /** Version of the daemon that performed the check. */
  running?: string | undefined;
  /** Reason automatic updates are disabled in the daemon's environment, or null when active. */
  off?: string | null | undefined;
  /** Newer release waiting for the daemon to become idle before installing. */
  pending?: string | null | undefined;
  /** Details of the most recent completed update, if any. */
  updated?: UpdateApplied | null | undefined;
  /** Details of the most recent failed update attempt, if any. */
  failed?: UpdateFailure | null | undefined;
}
