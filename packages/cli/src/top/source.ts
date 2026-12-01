// SPDX-License-Identifier: Apache-2.0
// Local data collector for `sessionpipe top`. Reads directly from the local outbox,
// live harness session registries, recent adapter sessions, and (when running) the
// local control daemon socket. Makes zero network requests and writes nothing.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import {
  ADAPTERS,
  type Adapter,
  claudeDirs,
  codexControl,
  type Event,
  Outbox,
  processAlive,
  readConfig,
  tilde,
} from "@sessionpipe/core";
import type { Status } from "../control/daemon.js";
import { ask, socketPath } from "../control/local.js";
import type { DaemonInfo, LiveRegistryRow } from "./types.js";

/** Initial scan reads at most this many trailing bytes of any single outbox file so a
 *  multi-hundred-MB session never stalls `sessionpipe top` on startup. */
const INITIAL_TAIL_BYTES = 256 * 1024;
/** Maximum outbox files tracked on startup. */
const MAX_OUTBOX_SESSIONS = 60;
/** Default lookback window for adapter backfill discovery (24 hours). */
const DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
/** How often adapter backfill scans run in live mode (every 5 s; outbox + live pids run every tick). */
const BACKFILL_EVERY_MS = 5_000;

export interface TopPollResult {
  events: Event[];
  registry: LiveRegistryRow[];
  daemon: DaemonInfo | null;
}

export interface TopSourceDeps {
  state: string;
  env?: NodeJS.ProcessEnv;
  adapters?: readonly Adapter[];
  claudeDirs?: (env?: NodeJS.ProcessEnv) => string[];
  pidAlive?: (pid: number) => boolean;
  threadLocked?: (id: string, env?: NodeJS.ProcessEnv) => boolean;
  daemonStatus?: () => Promise<Status | null>;
  windowMs?: number;
  maxSessions?: number;
  backfillEveryMs?: number;
}

/** Find the first byte offset at or after `from` that starts a whole JSONL line. */
export function alignToNextLine(file: string, from: number): number {
  if (from <= 0) return 0;
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return from;
  }
  try {
    const buf = Buffer.alloc(64 * 1024);
    let pos = from;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) return pos;
      const nl = buf.subarray(0, n).indexOf(0x0a);
      if (nl >= 0) return pos + nl + 1;
      pos += n;
    }
  } finally {
    closeSync(fd);
  }
}

/** Read live Claude Code process registries (`<configDir>/sessions/<pid>.json`). */
export function readClaudeLiveRegistry(
  dirs: readonly string[],
  pidAlive: (pid: number) => boolean = processAlive,
): LiveRegistryRow[] {
  const out: LiveRegistryRow[] = [];
  for (const dir of dirs) {
    const sessionsDir = path.join(dir, "sessions");
    let names: string[];
    try {
      names = readdirSync(sessionsDir).filter((n) => /^\d+\.json$/.test(n));
    } catch {
      continue;
    }
    for (const n of names) {
      const file = path.join(sessionsDir, n);
      let raw: Record<string, unknown>;
      let mtimeMs: number;
      try {
        raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        mtimeMs = statSync(file).mtimeMs;
      } catch {
        continue;
      }
      const id = typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : null;
      if (!id) continue;
      const pid = Number(raw.pid ?? n.slice(0, -5));
      if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) continue;
      const startedAt =
        typeof raw.startedAt === "number"
          ? raw.startedAt
          : typeof raw.startedAt === "string" && Number.isFinite(Date.parse(raw.startedAt))
            ? Date.parse(raw.startedAt)
            : mtimeMs;
      out.push({
        harness: "claude-code",
        id,
        live: true,
        pid,
        ...(typeof raw.cwd === "string" && raw.cwd ? { cwd: tilde(raw.cwd) } : {}),
        ...(typeof raw.name === "string" && raw.name.trim() ? { title: raw.name.trim() } : {}),
        ...(typeof raw.status === "string" && raw.status ? { status: raw.status } : {}),
        startedAt,
        lastAt: mtimeMs,
      });
    }
  }
  return out;
}

/** Detect which harnesses are installed and which are configured with hooks. */
export function detectHarnesses(
  adapters: readonly Adapter[] = ADAPTERS,
  env: NodeJS.ProcessEnv = process.env,
): { detected: string[]; hooked: string[] } {
  const detected = adapters.filter((a) => a.detect(env)).map((a) => a.name);
  const cfg = readConfig();
  const hooked = Object.entries(cfg.harnesses)
    .filter(([, h]) => h.enabled)
    .map(([name]) => name);
  return { detected, hooked };
}

/** Query the local control daemon's status socket without blocking when absent. */
export async function queryDaemonStatus(state: string, env: NodeJS.ProcessEnv = process.env): Promise<Status | null> {
  const sock = socketPath(state, env);
  if (process.platform !== "win32" && !existsSync(sock)) return null;
  const reply = await ask(sock, { op: "status" }, 250);
  return reply?.op === "status" ? (reply.status as Status) : null;
}

function mapDaemonStatus(st: Status | null): DaemonInfo | null {
  if (!st) return null;
  return {
    running: true,
    pid: st.pid,
    version: st.version,
    busy: st.busy,
    midTurn: st.mid_turn,
    waiting: st.waiting,
    attentions: st.attentions,
    sdk: st.sdk,
  };
}

/** Stateful incremental collector for `sessionpipe top`. */
export class TopSource {
  private readonly outbox: Outbox;
  private readonly offsets = new Map<string, number>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly adapters: readonly Adapter[];
  private readonly getClaudeDirs: (env?: NodeJS.ProcessEnv) => string[];
  private readonly pidAlive: (pid: number) => boolean;
  private readonly isThreadLocked: (id: string, env?: NodeJS.ProcessEnv) => boolean;
  private readonly getDaemonStatus: () => Promise<Status | null>;
  private readonly windowMs: number;
  private readonly maxSessions: number;
  private readonly backfillEveryMs: number;
  private initialized = false;
  private lastBackfillAt = 0;
  private cachedBackfill: LiveRegistryRow[] = [];

  constructor(deps: TopSourceDeps) {
    this.outbox = new Outbox(deps.state);
    this.env = deps.env ?? process.env;
    this.adapters = deps.adapters ?? ADAPTERS;
    this.getClaudeDirs = deps.claudeDirs ?? claudeDirs;
    this.pidAlive = deps.pidAlive ?? processAlive;
    this.isThreadLocked = deps.threadLocked ?? codexControl.threadLocked;
    this.getDaemonStatus = deps.daemonStatus ?? (() => queryDaemonStatus(deps.state, this.env));
    this.windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxSessions = deps.maxSessions ?? MAX_OUTBOX_SESSIONS;
    this.backfillEveryMs = deps.backfillEveryMs ?? BACKFILL_EVERY_MS;
  }

  /** Poll outbox deltas, live registries, recent harness sessions, and daemon status. */
  async poll(now = Date.now()): Promise<TopPollResult> {
    const events = this.readOutboxDelta();
    const registry = this.readRegistry(now);
    const daemon = mapDaemonStatus(await this.getDaemonStatus());
    return { events, registry, daemon };
  }

  private readOutboxDelta(): Event[] {
    const refs = this.outbox.sessions().slice(0, this.maxSessions);
    const batch: Event[] = [];
    for (const ref of refs) {
      const k = `${ref.harness}/${ref.session}`;
      let from = this.offsets.get(k);
      if (from === undefined) {
        if (!this.initialized) {
          const file = this.outbox.file(ref);
          let size = 0;
          try {
            size = statSync(file).size;
          } catch {
            continue;
          }
          from = size > INITIAL_TAIL_BYTES ? alignToNextLine(file, size - INITIAL_TAIL_BYTES) : 0;
        } else {
          from = 0;
        }
      }
      for (;;) {
        const { events, offset } = this.outbox.read(ref, from, 500);
        from = offset;
        batch.push(...events);
        if (events.length < 500) break;
      }
      this.offsets.set(k, from);
    }
    this.initialized = true;
    return batch.sort((a, b) => a.time.localeCompare(b.time));
  }

  private readRegistry(now: number): LiveRegistryRow[] {
    const byKey = new Map<string, LiveRegistryRow>();
    // 1. Refresh recent sessions from detected adapters periodically (local files only).
    if (!this.lastBackfillAt || now - this.lastBackfillAt >= this.backfillEveryMs) {
      this.lastBackfillAt = now;
      const since = now - this.windowMs;
      const rows: LiveRegistryRow[] = [];
      for (const a of this.adapters) {
        if (!a.detect(this.env)) continue;
        let found: ReturnType<Adapter["backfill"]>;
        try {
          found = a.backfill(since, this.env);
        } catch {
          continue;
        }
        for (const r of found) {
          const live = a.name === "codex" ? this.isThreadLocked(r.session.id, this.env) : false;
          rows.push({
            harness: a.name,
            id: r.session.id,
            live,
            ...(r.session.cwd ? { cwd: tilde(r.session.cwd) } : {}),
            ...(r.session.repo ? { repo: r.session.repo } : {}),
            ...(r.session.branch ? { branch: r.session.branch } : {}),
            ...(r.session.model ? { model: r.session.model } : {}),
            ...(r.session.title ? { title: r.session.title } : {}),
            startedAt: r.started_at,
            lastAt: r.last_at,
            ...(r.turns !== undefined ? { turns: r.turns } : {}),
          });
        }
      }
      this.cachedBackfill = rows;
    }
    for (const r of this.cachedBackfill) byKey.set(`${r.harness}:${r.id}`, r);

    // 2. Live Claude Code process registry (runs every tick, very fast).
    const claudeLive = readClaudeLiveRegistry(this.getClaudeDirs(this.env), this.pidAlive);
    for (const r of claudeLive) {
      const key = `${r.harness}:${r.id}`;
      const prev = byKey.get(key);
      byKey.set(key, {
        ...prev,
        ...r,
        cwd: r.cwd ?? prev?.cwd,
        title: r.title ?? prev?.title,
        startedAt: prev?.startedAt !== undefined ? Math.min(prev.startedAt, r.startedAt!) : r.startedAt,
        lastAt: prev?.lastAt !== undefined ? Math.max(prev.lastAt, r.lastAt!) : r.lastAt,
      });
    }
    return [...byKey.values()];
  }
}
