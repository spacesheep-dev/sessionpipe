// SPDX-License-Identifier: Apache-2.0
// What an adapter is: the only vendor-specific code in the tree, one file per
// harness. It maps a hook invocation to protocol events, says where its config
// lives and how to write the hooks there, reads its transcript for tier 2, and
// gathers facts (title, url, model, account) from the harness's own files.
import type { DataOf, Session } from "../types.js";

export interface HookInput {
  /** [harness, event, ...] as the hook was invoked. */
  argv: string[];
  stdin: string;
  env: Record<string, string | undefined>;
  cwd: string;
}

/** An event as an adapter emits it: no id/time/seq/tier yet (core adds them). */
export interface AdapterEvent {
  type: string;
  data: Record<string, unknown>;
  /** The harness's own event name, for `harness.event`. */
  harnessEvent: string;
}

export interface HookResult {
  session: { id: string } & Partial<Session>;
  events: AdapterEvent[];
  /** The transcript file, when the payload names it (tier-2 reads). */
  transcript?: string;
  /** What the harness must see on stdout, if anything. */
  stdout?: string;
  /** Hints for the facts pass (pids, workspaces, a desktop id). */
  hints?: Record<string, unknown>;
}

export interface Turn {
  user: string;
  assistant: string;
  at: number;
  endLine: number;
  /** The ask reached the session from somewhere other than its own keyboard — another
   *  local session handed it over or a channel pushed it, the two ways a control
   *  daemon reaches a session in place (spec/CONTROL.md §6.3, §8). The words are the
   *  person's; the arrival was not. */
  injected?: true;
  /** The harness's own id for the turn's prompt, where its transcript records one (Claude
   *  Code's `promptId`, the `prompt_id` of its hooks): what `turn.started` named the turn. */
  id?: string;
  /** The person stopped the turn before it finished, and the transcript says so. Such a
   *  turn is whole as it stands, with whatever it had said (nothing, sometimes): no hook
   *  fires for it, so the file is the only thing that knows. */
  interrupted?: true;
  /** The turn failed before it finished (the model's service refused it, or never
   *  answered), and the transcript says so. Whole as it stands, like an interrupted one:
   *  the next prompt is another turn's. */
  failed?: true;
}

/** How a turn ended, as the harness's own file says it: for a turn no hook ended. `error`
 *  is the harness's error class (PROTOCOL.md §4, `turn.ended`), never its message. */
export interface TurnEnd {
  reason: "stop" | "interrupt" | "error";
  error?: string;
}

export interface TranscriptRead {
  turns: Turn[];
  /** The line the cursor may advance to once every turn is delivered. */
  line: number;
  /** A prompt after the last turn with no reply yet (a turn that just began), with the
   *  harness's own id for it where its transcript records one (as `Turn.id`). */
  open?: { user: string; at: number; injected?: true; id?: string };
  /** The last of `turns`, for a caller that may have to hold it back because the file is
   *  still being written: the line it starts on (where the cursor stops if it is held),
   *  and `said`, the assistant's last words in it when nothing of that turn follows them
   *  (no tool call, no tool result). A harness names a turn's last words as the turn ends
   *  (Claude Code's `last_assistant_message`); until `said` is those words, the end of the
   *  turn is not in the file yet. Absent when there are no turns. */
  tail?: { start: number; said?: string };
  /** The file itself says its last turn is over: the harness wrote what it writes as a
   *  turn ends, and nothing of another turn came after it. Claude Code's: an assistant
   *  message that waits on no tool; Codex's: `task_complete`; Grok Build's:
   *  `turn_completed`. Absent when the last turn may still be running, and from every
   *  reader whose file cannot say. */
  ended?: true;
  /** The file itself says its last turn is NOT over yet, and where that turn starts: the
   *  harness writes a record as a turn begins and another as it ends (Codex's
   *  `task_started`, `task_complete`) and has not written the second for this one. A Stop
   *  that was answered with a block goes on with the same turn; until it is over that turn
   *  is held back, with the cursor before it, so it is sent once and whole. Absent when the last
   *  turn is over, when there is none, when the file holds no record of the turn's start
   *  either (a Codex too old to write one), and from every reader whose file cannot say. */
  growing?: { start: number };
}

export interface SessionFacts extends Partial<Session> {
  first_ask?: string;
  started_at?: number;
  last_at?: number;
  harness_version?: string;
}

export interface BackfillRow {
  session: { id: string } & Partial<Session>;
  started_at: number;
  last_at: number;
  turns?: number;
  /** The file the row was read from, for what `remoteFacts` asks about it and for the
   *  words `sessionpipe backfill` sends a tier-2 sink. The path itself is never sent. */
  transcript?: string;
}

/** The command a hook entry runs: absolute node, absolute script, then args. */
export type HookCommand = (args: string[]) => { argv: string[]; command: string };

export interface InstallReport {
  file: string;
  changed: boolean;
  note?: string;
  /** The file did not exist before this install; uninstall may delete it when empty. */
  created?: boolean;
  /** Our entries did not go in (not plain JSON, another tool's slot, a write the system
   *  refused); `note` says why. With `changed` too: a write that failed part way. */
  skipped?: boolean;
}

export interface InstallOptions {
  /** No sink takes tier ≥ 1: hook one tool event per harness (the heartbeat needs
   *  one), not every one — each hook is a Node start the harness waits for. */
  lean?: boolean;
  /** Files sessionpipe created on an earlier install (from the config), so
   *  uninstall may delete them once they are empty again. */
  created?: string[];
  /** Claude Code: make sessionpipe its status line, the one place it reports the
   *  account's limits (`limits.observed`); false takes ours away again. */
  statusLine?: boolean | undefined;
}

export type InstalledState = "current" | "stale" | "missing" | "misplaced" | "inactive";

export interface InstalledReport {
  file: string;
  state: InstalledState;
  /** Why (an inactive harness, a slot another tool holds). */
  note?: string;
}

export interface Adapter {
  readonly name: string;
  /** The harness's own event names this adapter hooks. */
  readonly events: readonly string[];
  /** Is the harness on this machine (a config dir exists)? */
  detect(env?: NodeJS.ProcessEnv): boolean;
  /** Config files the installer would write. */
  configFiles(env?: NodeJS.ProcessEnv): string[];
  install(cmd: HookCommand, env?: NodeJS.ProcessEnv, opts?: InstallOptions): InstallReport[];
  uninstall(env?: NodeJS.ProcessEnv, opts?: InstallOptions): InstallReport[];
  /** Is our hook present, current, and will the harness run it? */
  installed(cmd: HookCommand, env?: NodeJS.ProcessEnv, opts?: InstallOptions): InstalledReport[];
  fromHook(input: HookInput): HookResult | null;
  readTranscript(file: string, fromLine: number): TranscriptRead;
  /** `env` is the hook's own environment, not necessarily this process's: a job swept
   *  by a worker that a different harness's hook spawned has to resolve the harness's
   *  home from the job, the way `install` and `backfill` already do. */
  facts(
    session: { id: string } & Partial<Session>,
    transcript: string | undefined,
    hints: Record<string, unknown>,
    state: FactsState,
    env?: NodeJS.ProcessEnv,
  ): SessionFacts;
  /** What only the harness's own service knows about a session (claude.ai's name for a
   *  Claude Code session), asked over the network with the person's own sign-in. The
   *  worker calls it after `facts`, and only when the person turned it on (config.json
   *  `remote_titles`); never on the hook path. What it returns replaces what `facts`
   *  found; an empty object leaves it. Never rejects: a service it can't ask, or a
   *  sign-in it can't read, is an empty object. */
  remoteFacts?(
    session: { id: string } & Partial<Session>,
    local: SessionFacts,
    transcript: string | undefined,
    state: FactsState,
    env?: NodeJS.ProcessEnv,
  ): Promise<Partial<SessionFacts>>;
  backfill(sinceMs: number, env?: NodeJS.ProcessEnv): BackfillRow[];
  /** How the turn `turnId` ended, read from the transcript, for a harness that fires no
   *  hook when a turn fails (Codex: no Stop and no notify for a turn its model's service
   *  refused). Null while the file does not say the turn is over. */
  turnEnd?(transcript: string, turnId: string): TurnEnd | null;
  /** How the tool call `callId` ended, read from the transcript, for a harness whose
   *  post-tool hook carries the tool's output and not whether it failed (Codex). Null
   *  only while the result may still come (the file holds the call and not yet its
   *  result); where there is nothing to read as ok or not, the answer has no `ok`.
   *  `error` is a short class (`exit 3`), never the tool's output. */
  toolResult?(transcript: string, callId: string): { ok?: boolean; error?: string } | null;
  /** The account's limits as the transcript last recorded them (`limits.observed` data),
   *  for a harness that writes them there; null when it holds none. */
  limits?(transcript: string, about?: { state: FactsState; session: string }): DataOf<"limits.observed"> | null;
}

export type FactsReadResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly file: string; readonly code: string };

/** Small per-session memory the facts pass keeps under <state>/facts/. */
export interface FactsState {
  get(harness: string, session: string): Record<string, unknown>;
  readChecked?(harness: string, session: string): FactsReadResult;
  save(harness: string, session: string, patch: Record<string, unknown>): void;
}
