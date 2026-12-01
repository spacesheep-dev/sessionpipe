// SPDX-License-Identifier: Apache-2.0
// Shared door handlers (RFC 0001 §4): one handler per `Service.Method`, never told which
// door (CLI, MCP, socket) called it. Returns typed JSON payloads or throws `CallError`.
import {
  ASK_CHAIN_ENV,
  configFile,
  type ErrorCode,
  type Event,
  filterEvent,
  Outbox,
  readConfig,
  type SinkConfig,
  type Tier,
} from "@sessionpipe/core";
import { problems } from "@sessionpipe/core/schema";
import { type AskRequest, ask, askMany, socketPath } from "../control/local.js";
import { askOn, readControl } from "../control/store.js";
import { doorById, mcpDoors } from "./table.js";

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

export interface CliCapture {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DoorContext {
  version: string;
  stateDir: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  runCliJson: (argv: string[]) => Promise<CliCapture>;
  socketAsk?: typeof ask | undefined;
  socketAskMany?: typeof askMany | undefined;
}

export type DoorHandler = (args: Record<string, unknown>, ctx: DoorContext) => Promise<Record<string, unknown>>;

/** Parse JSON returned by an internal `--json` CLI capture, throwing CallError on failure. */
async function cliJson(ctx: DoorContext, argv: string[], label: string): Promise<Record<string, unknown>> {
  const res = await ctx.runCliJson(argv);
  if (res.code !== 0) throw new CallError("unavailable", res.stderr.trim() || `${label} failed with exit ${res.code}`);
  try {
    return JSON.parse(res.stdout) as Record<string, unknown>;
  } catch {
    throw new CallError("internal", `${label} returned non-JSON output`);
  }
}

function parseAskTarget(target: string): { harness: string; session?: string } {
  const idx = target.indexOf(":");
  if (idx > 0 && idx < target.length - 1) return { harness: target.slice(0, idx), session: target };
  return { harness: target };
}

/** Strip inline credentials from configured sinks for `--json` and MCP output. */
export function sanitizeSinks(sinks: readonly SinkConfig[]) {
  return sinks.map((s) => ({
    name: s.name,
    url: s.url,
    tier: s.tier,
    ...(s.pii ? { pii: true } : {}),
    ...(s.token_in ? { token_in: s.token_in } : {}),
    ...(s.tools ? { tools: s.tools } : {}),
    ...(s.paused ? { paused: s.paused } : {}),
  }));
}

/** Registered handlers keyed by proto `Service.Method`. */
export const HANDLERS: Readonly<Record<string, DoorHandler>> = {
  "ClientService.Version": async (_args, ctx) => ({ version: ctx.version }),

  "ClientService.Status": async (_args, ctx) => ({
    report: await cliJson(ctx, ["status", "--json"], "status"),
  }),

  "ClientService.Doctor": async (_args, ctx) => ({
    report: await cliJson(ctx, ["doctor", "--json"], "doctor"),
  }),

  "ClientService.Tail": async (args, ctx) => {
    const ob = new Outbox(ctx.stateDir);
    const tier = (typeof args.tier === "number" ? args.tier : 2) as Tier;
    const harness = typeof args.harness === "string" && args.harness ? args.harness : undefined;
    const session = typeof args.session === "string" && args.session ? args.session : undefined;
    const limit = typeof args.limit === "number" ? args.limit : 50;
    const matched: Event[] = [];
    for (const ref of ob.sessions()) {
      if (harness && ref.harness !== harness) continue;
      if (session && ref.session !== session && !ref.session.startsWith(session)) continue;
      const { events } = ob.read(ref, 0, 500);
      for (const ev of events) {
        const filtered = filterEvent(ev, tier, false);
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
    return { status: await cliJson(ctx, ["pool", "--json"], "pool") };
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
    const parsed = parseAskTarget(target);
    const rawChain = (ctx.env[ASK_CHAIN_ENV] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const req: AskRequest = {
      op: "ask",
      harness: parsed.harness,
      ...(parsed.session ? { session: parsed.session } : {}),
      text: task,
      cwd: typeof args.cwd === "string" && args.cwd ? args.cwd : ctx.cwd,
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
  const issues = problems(door.input_schema, args);
  if (issues.length) throw new CallError("invalid_argument", issues.join("; "));
  return handler(args, ctx);
}
