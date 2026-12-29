// SPDX-License-Identifier: Apache-2.0
// GENERATED from proto/sessionpipe/v1/*.proto by tools/doors; do not edit. `npm run schemas` rewrites it.
// The wire's shapes as TypeScript: snake_case keys, numbers for every integer, enums as their words.

/** Pool actions accepted on the local socket (`sessionpipe pool ...`). */
export type PoolOp = "status" | "on" | "off" | "enable" | "disable" | "remove" | "order" | "refresh" | "login.begin" | "login.complete" | "import";

/** Permission ceiling an `ask` caller may request (narrower than machine mode, never wider). */
export type LocalAskPermission = "read" | "safe";

/** Decision returned to a parked PermissionRequest hook. */
export type LocalDecisionBehavior = "allow" | "deny";

/** Outcome of a pool operation on the local socket. */
export type LocalPoolOutcome = "delivered" | "refused" | "failed" | "unsupported";

/** Service manager supervising the running control daemon. */
export type LocalCopyVia = "launchd" | "systemd" | "supervisor" | "schtasks";

/** A waiter parks on the local socket until a message arrives for its session. */
export interface LocalWaitRequest {
  /** Discriminator (`wait`). */
  op: "wait";
  /** Session reference (`<harness>:<id>`). */
  session: string;
  /** Waiter process id, if reported. */
  pid?: number | undefined;
  /** True when invoked by `sessionpipe channel`. */
  channel?: boolean | undefined;
}

/** A Stop hook asks the daemon for a queued message to deliver at the turn boundary. */
export interface LocalStopRequest {
  /** Discriminator (`stop`). */
  op: "stop";
  /** Session reference (`<harness>:<id>`). */
  session: string;
  /** Whether the stop hook is currently active. */
  active: boolean;
  /** Permission mode reported by the hook payload. */
  mode?: string | undefined;
}

/** A UserPromptSubmit hook asks for unread notes left by forked copies of this session. */
export interface LocalNotesRequest {
  /** Discriminator (`notes`). */
  op: "notes";
  /** Session reference (`<harness>:<id>`). */
  session: string;
}

/** A PermissionRequest hook parks until a verified answer or closing event arrives. */
export interface LocalPermissionRequest {
  /** Discriminator (`permission`). */
  op: "permission";
  /** Session reference (`<harness>:<id>`). */
  session: string;
  /** Unique attention id for the pending permission prompt. */
  attention: string;
  /** Tool name requesting permission. */
  tool?: string | undefined;
  /** Thread or subagent identifier (`""` for the main thread). */
  agent?: string | undefined;
  /** Epoch milliseconds when the hook fired. */
  at?: number | undefined;
}

/** A worker reports a hook event to update turn state, mode, and attention closure. */
export interface LocalEventRequest {
  /** Discriminator (`event`). */
  op: "event";
  /** Session reference (`<harness>:<id>`). */
  session: string;
  /** Harness event name (for example, `UserPromptSubmit`, `Stop`, `PostToolUse`). */
  event: string;
  /** Transcript path reported by the hook, if any. */
  transcript?: string | undefined;
  /** Working directory reported by the hook, if any. */
  cwd?: string | undefined;
  /** Permission mode reported by the hook payload. */
  mode?: string | undefined;
  /** Thread or subagent identifier (`""` for the main thread). */
  agent?: string | undefined;
  /** Tool call identifier (`tool_use_id`), if any. */
  call?: string | undefined;
  /** Epoch milliseconds when the hook fired. */
  at?: number | undefined;
  /** Count of background subagents still running at Stop. */
  background?: number | undefined;
}

/** Request current daemon status (`sessionpipe control status`). */
export interface LocalStatusRequest {
  /** Discriminator (`status`). */
  op: "status";
}

/** Request the daemon to restart onto a newly installed copy once idle (`sessionpipe update`). */
export interface LocalRestartRequest {
  /** Discriminator (`restart`). */
  op: "restart";
}

/** Pause daemon intake if nothing is currently held (`sessionpipe update` before replacing service). */
export interface LocalQuiesceRequest {
  /** Discriminator (`quiesce`). */
  op: "quiesce";
}

/** Ask the daemon what accounts and binary copy it sees from its own service environment. */
export interface LocalHealthRequest {
  /** Discriminator (`health`). */
  op: "health";
}

/** Forward a pool operation to the running daemon (`sessionpipe pool ...`). */
export interface LocalPoolRequest {
  /** Discriminator (`pool`). */
  op: "pool";
  /** Pool action to execute. */
  action: PoolOp;
  /** Target account id or email, when the action takes one. */
  account?: string | undefined;
  /** Complete account order list for `order`. */
  order?: string[] | undefined;
  /** Authorization code for `login.complete`. */
  code?: string | undefined;
}

/**
 * `sessionpipe trigger resume <name>` at the terminal, for a rule the machine paused itself (its
 * session was gone, spec/CONTROL.md §14.7): the daemon lets go of its own pause; `ok`, or `none`
 * when it had none. It never touches the rules file, the person's.
 */
export interface LocalTriggerRequest {
  /** Discriminator (`trigger`). */
  op: "trigger";
  /** What to do with the rule (`resume`). */
  action: "resume";
  /** The rule's name. */
  name: string;
}

/** Ask another local coding agent to perform a task (`sessionpipe ask`, spec/CONTROL.md §13). */
export interface LocalAskRequest {
  /** Discriminator (`ask`). */
  op: "ask";
  /** Asking session reference (`<harness>:<id>`), when known. */
  from?: string | undefined;
  /** Target harness name to ask. */
  harness: string;
  /** Existing `<harness>:<id>` to continue instead of starting a fresh session. */
  session?: string | undefined;
  /** Task prompt text (1 to 20,000 characters). */
  text: string;
  /** Absolute working directory for the delegated task. */
  cwd: string;
  /** Ancestor session chain, outermost first (from `SESSIONPIPE_ASK_CHAIN`). */
  chain: string[];
  /** Optional permission ceiling narrower than the machine's mode. */
  permission?: LocalAskPermission | undefined;
  /** Optional model identifier to pass to the target harness. */
  model?: string | undefined;
  /** Caller process id, if reported. */
  pid?: number | undefined;
}

/** Union of every request line accepted on the daemon's local socket. */
export type LocalRequest = LocalWaitRequest | LocalStopRequest | LocalNotesRequest | LocalPermissionRequest | LocalEventRequest | LocalStatusRequest | LocalRestartRequest | LocalQuiesceRequest | LocalHealthRequest | LocalPoolRequest | LocalAskRequest | LocalTriggerRequest;

/** Signed-in status of one Claude Code account as seen from the daemon's environment. */
export interface LocalAccountHealth {
  /** Account config directory path. */
  dir: string;
  /** True when signed in, false when signed out, null when unknown. */
  signed_in: boolean | null;
}

/** Binary path and restart supervisor reported by the running daemon. */
export interface LocalCopyInfo {
  /** Real path to the running daemon's `cli.js`. */
  cli: string;
  /** Service manager that restarts this process on exit, or null when self-supervised. */
  via: LocalCopyVia | null;
}

/** Health snapshot returned by the daemon on `op: "health"`. */
export interface LocalHealth {
  /** Sign-in status for every Claude Code config directory the daemon sees. */
  accounts: LocalAccountHealth[];
  /** Running binary path and supervisor details. */
  copy?: LocalCopyInfo | undefined;
}

/** Delivered message handed to a waiting `sessionpipe wait` or `sessionpipe channel`. */
export interface LocalMessageReply {
  /** Discriminator (`message`). */
  op: "message";
  /** Prompt text delivered to the waiter. */
  text: string;
  /** Control command id. */
  id: string;
}

/** Stop hook reply instructing Claude Code to block stopping and process the queued prompt. */
export interface LocalBlockReply {
  /** Discriminator (`block`). */
  op: "block";
  /** Queued prompt text returned as the stop-block reason. */
  reason: string;
  /** Control command id. */
  id: string;
}

/** Permission decision returned to a parked PermissionRequest hook. */
export interface LocalDecisionReply {
  /** Discriminator (`decision`). */
  op: "decision";
  /** Whether to allow or deny the tool call. */
  behavior: LocalDecisionBehavior;
  /** Optional denial reason message. */
  message?: string | undefined;
  /** Control command id. */
  id: string;
}

/** Empty reply meaning nothing is queued or intake could not be paused. */
export interface LocalNoneReply {
  /** Discriminator (`none`). */
  op: "none";
}

/** Unread notes from forked copies returned to a UserPromptSubmit hook. */
export interface LocalNotesReply {
  /** Discriminator (`notes`). */
  op: "notes";
  /** Formatted summary of copy exchanges since the session was last told. */
  text: string;
}

/** Reply informing a parked waiter that a newer waiter replaced it for the same session. */
export interface LocalReplacedReply {
  /** Discriminator (`replaced`). */
  op: "replaced";
}

/** Generic acknowledgement reply (`event`, `restart`, `quiesce`). */
export interface LocalOkReply {
  /** Discriminator (`ok`). */
  op: "ok";
}

/** Live daemon status reply (`op: "status"`). */
export interface LocalStatusReply {
  /** Discriminator (`status`). */
  op: "status";
  /** Opaque status payload returned by the daemon. */
  status: unknown;
}

/** Daemon health reply (`op: "health"`). */
export interface LocalHealthReply {
  /** Discriminator (`health`). */
  op: "health";
  /** Health snapshot reported by the daemon. */
  health: LocalHealth;
}

/** Pool operation reply (`op: "pool"`). */
export interface LocalPoolReply {
  /** Discriminator (`pool`). */
  op: "pool";
  /** Outcome of the pool action. */
  outcome: LocalPoolOutcome;
  /** Machine-readable refusal code, when refused. */
  code?: string | undefined;
  /** Human-readable summary line or login URL. */
  detail: string;
  /** Optional pool status snapshot. */
  status?: unknown | undefined;
  /** Optional import summary for `import`. */
  imported?: unknown | undefined;
}

/** First reply on an `ask` stream confirming the delegated run started. */
export interface LocalAskedReply {
  /** Discriminator (`asked`). */
  op: "asked";
  /** Unique identifier for this ask exchange. */
  ask_id: string;
  /** Target session reference once known. */
  session?: string | undefined;
}

/** Streaming progress update on an `ask` connection. */
export interface LocalProgressReply {
  /** Discriminator (`progress`). */
  op: "progress";
  /** Cumulative answer text produced so far. */
  text: string;
  /** Monotonically rising sequence number. */
  seq: number;
}

/** Final successful answer closing an `ask` connection. */
export interface LocalAnswerReply {
  /** Discriminator (`answer`). */
  op: "answer";
  /** Unique identifier for this ask exchange. */
  ask_id: string;
  /** Session reference that answered the task. */
  session: string;
  /** Final answer text. */
  text: string;
  /** Elapsed wall-clock duration in milliseconds. */
  ms: number;
}

/** Final refusal closing an `ask` connection. */
export interface LocalRefusedReply {
  /** Discriminator (`refused`). */
  op: "refused";
  /** Refusal code (`ask_off`, `harness`, `folder`, `scope`, `depth`, `loop`, `start_limit`, `bad_fields`). */
  code: string;
  /** Plain-language explanation of the refusal. */
  detail: string;
}

/** Final failure closing an `ask` connection. */
export interface LocalFailedReply {
  /** Discriminator (`failed`). */
  op: "failed";
  /** Error detail explaining why the run failed. */
  detail: string;
}

/** Union of every reply line sent by the daemon on its local socket. */
export type LocalReply = LocalMessageReply | LocalBlockReply | LocalDecisionReply | LocalNoneReply | LocalNotesReply | LocalReplacedReply | LocalOkReply | LocalStatusReply | LocalHealthReply | LocalPoolReply | LocalAskedReply | LocalProgressReply | LocalAnswerReply | LocalRefusedReply | LocalFailedReply;
