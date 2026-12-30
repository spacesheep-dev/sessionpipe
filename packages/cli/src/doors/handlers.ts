// SPDX-License-Identifier: Apache-2.0
// Shared door handlers (RFC 0001 §4): one handler per `Service.Method`, never told which
// door (CLI, MCP, socket) called it. Returns typed JSON payloads or throws `CallError`.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import {
  ASK_CHAIN_ENV,
  configFile,
  type ErrorCode,
  type Event,
  filterEvent,
  Outbox,
  readConfig,
  type SinkConfig,
  type SinkFolderFilter,
  type Tier,
} from "@sessionpipe/core";
import { parseSessionRef } from "@sessionpipe/core/control";
import { problems } from "@sessionpipe/core/schema";
import { type AskRequest, ask, askMany, socketPath } from "../control/local.js";
import { askOn, readControl } from "../control/store.js";
import { waitSession } from "../control/wait.js";
import { compileSinkPolicies } from "../run.js";
import { doorById, mcpDoors } from "./table.js";

const HARNESS_RE = /^[a-z][a-z0-9-]{0,39}$/;
/** Maximum bytes read from the tail of each outbox file on a bounded `tail` call. */
const TAIL_MAX_BYTES = 256 * 1024;
/** Maximum newest session files scanned on a bounded `tail` call. */
const TAIL_MAX_SESSIONS = 25;
const SENSITIVE_QUERY_RE = /^(?:token|access_token|api_?key|key|secret|password|auth)$/i;

/** Structured refusal thrown by a door handler and mapped per door. */
export class CallError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CallError";
  }
}

/** Map a proto ErrorCode to a process exit code (RFC 0001 §1). */
export function exitCodeFor(code: ErrorCode): number {
  if (code === "invalid_argument") return 2;
  if (code === "daemon_offline" || code === "unavailable") return 3;
  return 1;
}

export interface DoorContext {
  version: string;
  stateDir: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  statusReport: () => Promise<Record<string, unknown>>;
  doctorReport: () => Promise<Record<string, unknown>>;
  poolReport: () => Promise<Record<string, unknown>>;
  socketAsk?: typeof ask | undefined;
  socketAskMany?: typeof askMany | undefined;
}

export type DoorHandler = (args: Record<string, unknown>, ctx: DoorContext) => Promise<Record<string, unknown>>;

/** Strip embedded URL credentials and sensitive query parameters before displaying or returning URLs. */
export function redactUrl(raw: string): string {
  const isOtlp = /^otlp[:+]https?:\/\//i.test(raw);
  const inner = isOtlp ? raw.slice(5) : raw;
  if (!/^https?:\/\//i.test(inner)) return raw;
  try {
    const u = new URL(inner);
    let changed = false;
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
      changed = true;
    }
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(k)) {
        u.searchParams.set(k, "REDACTED");
        changed = true;
      }
    }
    if (!changed) return raw;
    const cleaned = u.toString();
    return isOtlp ? `${raw.slice(0, 5)}${cleaned.replace(/\/$/, "")}` : cleaned;
  } catch {
    return raw;
  }
}

/** Strip inline credentials and URL secrets from configured sinks for `--json` and MCP output. */
export function sanitizeSinks(sinks: readonly SinkConfig[]) {
  const filters = compileSinkPolicies(sinks);
  return sinks.map((s, i) => {
    const filter = filters[i] as SinkFolderFilter;
    const headerNames = s.header_names?.length ? s.header_names : s.headers ? Object.keys(s.headers) : [];
    return {
      name: s.name,
      url: redactUrl(s.url),
      tier: s.tier,
      ...(s.pii ? { pii: true } : {}),
      ...(s.token_in ? { token_in: s.token_in } : {}),
      ...(headerNames.length ? { header_names: headerNames } : {}),
      ...(s.tools ? { tools: s.tools } : {}),
      ...(s.paused ? { paused: s.paused } : {}),
      ...(Array.isArray(s.exclude_folders) &&
      s.exclude_folders.length &&
      s.exclude_folders.every((x) => typeof x === "string")
        ? { exclude_folders: [...s.exclude_folders] }
        : {}),
      ...(filter.kind === "invalid" ? { exclude_folders_error: filter.reason } : {}),
    };
  });
}

/** Read events from the tail of one outbox JSONL file within a strict byte cap. */
export function readTailEvents(file: string, maxBytes: number): Event[] {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return [];
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return [];
    const size = st.size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const got = readSync(fd, buf, 0, buf.length, start);
    let text = buf.subarray(0, got).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      if (nl < 0) return [];
      text = text.slice(nl + 1);
    }
    const events: Event[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Event;
        if (parsed && typeof parsed === "object" && typeof parsed.time === "string") events.push(parsed);
      } catch {}
    }
    return events;
  } finally {
    closeSync(fd);
  }
}

/** Registered handlers keyed by proto `Service.Method`. */
export const HANDLERS: Readonly<Record<string, DoorHandler>> = {
  "ClientService.Version": async (_args, ctx) => ({ version: ctx.version }),

  "ClientService.Status": async (_args, ctx) => ({
    report: await ctx.statusReport(),
  }),

  "ClientService.Doctor": async (_args, ctx) => ({
    report: await ctx.doctorReport(),
  }),

  "ClientService.Tail": async (args, ctx) => {
    const ob = new Outbox(ctx.stateDir);
    const tier = (typeof args.tier === "number" ? args.tier : 1) as Tier;
    if (tier > 1) {
      throw new CallError(
        "refused",
        "MCP tail is capped at tier 1 (metadata and tool names); run `sessionpipe tail --tier 2` at the terminal for prompts or tool output",
      );
    }
    const harness = typeof args.harness === "string" && args.harness ? args.harness : undefined;
    const session = typeof args.session === "string" && args.session ? args.session : undefined;
    const limit = typeof args.limit === "number" ? args.limit : 50;
    const refs = ob
      .sessions()
      .filter((ref) => {
        if (harness && ref.harness !== harness) return false;
        if (session && ref.session !== session && !ref.session.startsWith(session)) return false;
        return true;
      })
      .slice(0, TAIL_MAX_SESSIONS);
    const matched: Event[] = [];
    for (const ref of refs) {
      for (const ev of readTailEvents(ob.file(ref), TAIL_MAX_BYTES)) {
        const filtered = filterEvent(ev, tier, true);
        if (filtered) matched.push(filtered);
      }
    }
    matched.sort((a, b) => a.time.localeCompare(b.time));
    return { events: matched.slice(-limit) };
  },

  "SinkService.List": async (_args, ctx) => ({
    sinks: sanitizeSinks(readConfig(configFile(ctx.env)).sinks),
  }),

  "ControlService.Status": async (_args, ctx) => {
    const sock = socketPath(ctx.stateDir, ctx.env);
    const rep = await (ctx.socketAsk ?? ask)(sock, { op: "status" }, 2000);
    if (rep?.op === "status") return { running: true, status: rep.status };
    return { running: false };
  },

  "PoolService.Status": async (_args, ctx) => {
    const sock = socketPath(ctx.stateDir, ctx.env);
    const rep = await (ctx.socketAsk ?? ask)(sock, { op: "pool", action: "status" }, 3000);
    if (rep?.op === "pool" && rep.status !== undefined) return { status: rep.status };
    return { status: await ctx.poolReport() };
  },

  "AgentService.AskStatus": async (_args, ctx) => {
    const ctrl = readControl(ctx.env);
    const sock = socketPath(ctx.stateDir, ctx.env);
    const rep = await (ctx.socketAsk ?? ask)(sock, { op: "status" }, 2000);
    const daemonStatus =
      rep?.op === "status" && rep.status && typeof rep.status === "object"
        ? (rep.status as {
            pid?: number;
            version?: string;
            ask?: { harnesses?: string[] };
            start?: Record<string, unknown>;
          })
        : null;
    const agents = daemonStatus?.ask?.harnesses ?? Object.keys(daemonStatus?.start ?? {});
    return {
      status: {
        enabled: !!(ctrl && askOn(ctrl)),
        daemon_running: !!daemonStatus,
        ...(daemonStatus?.pid !== undefined ? { daemon_pid: daemonStatus.pid } : {}),
        ...(daemonStatus?.version !== undefined ? { daemon_version: daemonStatus.version } : {}),
        agents,
        folders: ctrl?.folders ?? [],
      },
    };
  },

  "AgentService.Ask": async (args, ctx) => {
    const target = (args.target as string).trim();
    const task = (args.task as string).trim();
    if (!target || !task) throw new CallError("invalid_argument", "target and task are required");
    let harness = target;
    let session: string | undefined;
    if (target.includes(":")) {
      const ref = parseSessionRef(target);
      if (!ref) throw new CallError("invalid_argument", `${target} is not a valid <harness>:<id> session reference`);
      harness = ref.harness;
      session = target;
    } else if (!HARNESS_RE.test(target)) {
      throw new CallError("invalid_argument", `${target} is not a valid agent harness name`);
    }
    const rawChain = (ctx.env[ASK_CHAIN_ENV] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const from = waitSession(undefined, ctx.env) ?? undefined;
    const cwd = path.resolve(ctx.cwd, typeof args.cwd === "string" && args.cwd ? args.cwd : ".");
    const req: AskRequest = {
      op: "ask",
      harness,
      ...(from ? { from } : {}),
      ...(session ? { session } : {}),
      text: task,
      cwd,
      chain: rawChain,
      ...(args.permission === "read" || args.permission === "safe" ? { permission: args.permission } : {}),
      ...(typeof args.model === "string" && args.model ? { model: args.model } : {}),
      pid: process.pid,
    };
    const sock = socketPath(ctx.stateDir, ctx.env);
    const end = await (ctx.socketAskMany ?? askMany)(sock, req, () => {}, 30 * 60_000);
    if (!end) throw new CallError("daemon_offline", "control daemon is not running or closed the connection");
    if (end.op === "refused") throw new CallError("refused", `${end.code}: ${end.detail}`);
    if (end.op === "failed") throw new CallError("unavailable", end.detail);
    return {
      ask_id: end.ask_id,
      session: end.session,
      text: end.text,
      ms: end.ms,
    };
  },
};

/** Gate 3 (RFC 0001 §9): every MCP door in proto has a handler, and every handler maps to a real door. */
export function assertMcpHandlersComplete(handlers: Readonly<Record<string, DoorHandler>> = HANDLERS): void {
  for (const d of mcpDoors()) {
    if (!handlers[d.id]) throw new Error(`missing handler for MCP door ${d.id}`);
  }
  for (const id of Object.keys(handlers)) {
    if (!doorById(id)) throw new Error(`handler ${id} has no matching door in proto`);
  }
}

/** Validate `args` against the door's proto-generated input schema and invoke its handler. */
export async function invokeDoor(
  id: string,
  args: Record<string, unknown>,
  ctx: DoorContext,
): Promise<Record<string, unknown>> {
  const door = doorById(id);
  const handler = HANDLERS[id];
  if (!door || !handler) throw new CallError("not_found", `unknown door: ${id}`);
  const schema = door.mcp ? door.mcp.input_schema : /* v8 ignore next */ door.input_schema;
  const issues = problems(schema, args);
  if (issues.length) throw new CallError("invalid_argument", issues.join("; "));
  return handler(args, ctx);
}
