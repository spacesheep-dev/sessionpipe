// SPDX-License-Identifier: Apache-2.0
// Local data collector for `sessionpipe top`. Reads directly from the local outbox,
// live harness session registries, recent adapter sessions, and (when running) the
// local control daemon socket. Makes zero network requests and writes nothing.
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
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
  redactSecrets,
  tilde,
} from "@sessionpipe/core";
import type { Status } from "../control/daemon.js";
import { ask, socketPath } from "../control/local.js";
import type { DaemonInfo, LiveRegistryRow } from "./types.js";

/** Initial scan (and any newly-seen or truncated session) reads at most this many trailing
 *  bytes so a multi-hundred-MB session never stalls or OOMs `sessionpipe top`. */
export const INITIAL_TAIL_BYTES = 256 * 1024;
/** Maximum size of a harness live-registry JSON file before it is skipped (64 KB). */
export const MAX_REGISTRY_BYTES = 64 * 1024;
const MAX_DATE_MS = 8.64e15;
/** Maximum outbox files tracked per poll. */
const MAX_OUTBOX_SESSIONS = 60;
/** Default lookback window for adapter backfill discovery (24 hours). */
const DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
/** How often adapter backfill refreshes in live mode (60 s; outbox + live pids run every tick). */
const BACKFILL_EVERY_MS = 60_000;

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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const redactOpt = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed ? redactSecrets(trimmed) : undefined;
};

const stringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

const validDateMs = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_DATE_MS ? v : undefined;

/** Validate a parsed outbox event shape defensively so corrupt/null lines never crash top. */
export function normalizeEvent(raw: unknown): Event | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.type !== "string" || !raw.type) return null;
  if (!isRecord(raw.harness) || typeof raw.harness.name !== "string" || !raw.harness.name) return null;
  if (!isRecord(raw.session) || typeof raw.session.id !== "string" || !raw.session.id) return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  const data = isRecord(raw.data) ? raw.data : {};
  const time = typeof raw.time === "string" ? raw.time : "";
  return { ...(raw as unknown as Event), id, time, data };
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

/** Read live Claude Code process registries (`<configDir>/sessions/<pid>.json`).
 *  Uses `lstatSync` + a 64 KB size cap to skip symlinks, FIFOs, and oversized files,
 *  and redacts secrets from all ingested fields. */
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
      let mtimeMs: number;
      let parsed: unknown;
      try {
        const st = lstatSync(file);
        if (!st.isFile() || st.size > MAX_REGISTRY_BYTES) continue;
        mtimeMs = st.mtimeMs;
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      const id = typeof parsed.sessionId === "string" && parsed.sessionId ? parsed.sessionId : null;
      if (!id) continue;
      const pid = Number(parsed.pid ?? n.slice(0, -5));
      if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) continue;
      const startedAt =
        validDateMs(parsed.startedAt) ??
        (typeof parsed.startedAt === "string" ? validDateMs(Date.parse(parsed.startedAt)) : undefined) ??
        mtimeMs;
      const cwd = typeof parsed.cwd === "string" && parsed.cwd ? redactSecrets(tilde(parsed.cwd)) : undefined;
      const title = redactOpt(parsed.name);
      const status = redactOpt(parsed.status);
      out.push({
        harness: "claude-code",
        id,
        live: true,
        pid,
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
        ...(status ? { status } : {}),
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
  return reply?.op === "status" && isRecord(reply.status) ? (reply.status as unknown as Status) : null;
}

/** Defensively map an untrusted daemon status payload into `DaemonInfo`. */
export function mapDaemonStatus(st: unknown): DaemonInfo | null {
  if (!isRecord(st)) return null;
  const rawAtts = Array.isArray(st.attentions) ? st.attentions : [];
  const attentions = rawAtts
    .filter(
      (a): a is { session: string; id: string } =>
        isRecord(a) && typeof a.session === "string" && typeof a.id === "string",
    )
    .map((a) => ({ session: a.session, id: a.id }));
  return {
    running: true,
    ...(typeof st.pid === "number" ? { pid: st.pid } : {}),
    ...(typeof st.version === "string" ? { version: st.version } : {}),
    ...(typeof st.busy === "string" || st.busy === null ? { busy: st.busy } : {}),
    midTurn: stringList(st.mid_turn),
    waiting: stringList(st.waiting),
    attentions,
    sdk: stringList(st.sdk),
  };
}

const yieldTurn = (): Promise<void> => new Promise((r) => setImmediate(r));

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
    const registry = await this.readRegistry(now);
    let rawDaemon: unknown = null;
    try {
      rawDaemon = await this.getDaemonStatus();
    } catch {
      rawDaemon = null;
    }
    const daemon = mapDaemonStatus(rawDaemon);
    return { events, registry, daemon };
  }

  private readOutboxDelta(): Event[] {
    let refs: ReturnType<Outbox["sessions"]>;
    try {
      refs = this.outbox.sessions().slice(0, this.maxSessions);
    } catch {
      return [];
    }
    const batch: Event[] = [];
    for (const ref of refs) {
      const k = `${ref.harness}/${ref.session}`;
      const file = this.outbox.file(ref);
      let size = 0;
      try {
        const st = statSync(file);
        if (!st.isFile()) continue;
        size = st.size;
      } catch {
        continue;
      }
      let from = this.offsets.get(k);
      // Bound any newly-seen session or truncated/rotated file to INITIAL_TAIL_BYTES.
      if (from === undefined || size < from) {
        from = size > INITIAL_TAIL_BYTES ? alignToNextLine(file, size - INITIAL_TAIL_BYTES) : 0;
      }
      for (;;) {
        let got: { events: Event[]; offset: number };
        try {
          got = this.outbox.read(ref, from, 500);
        } catch {
          break;
        }
        from = got.offset;
        for (const raw of got.events) {
          const valid = normalizeEvent(raw);
          if (valid) batch.push(valid);
        }
        if (got.events.length < 500) break;
      }
      this.offsets.set(k, from);
    }
    return batch.sort((a, b) => a.time.localeCompare(b.time));
  }

  private async readRegistry(now: number): Promise<LiveRegistryRow[]> {
    const byKey = new Map<string, LiveRegistryRow>();
    // 1. Refresh recent sessions from detected adapters periodically, yielding between
    //    adapters so disk scans never block keyboard input or redraws.
    if (!this.lastBackfillAt || now - this.lastBackfillAt >= this.backfillEveryMs) {
      this.lastBackfillAt = now;
      const since = now - this.windowMs;
      const rows: LiveRegistryRow[] = [];
      let scanned = 0;
      for (const a of this.adapters) {
        if (!a.detect(this.env)) continue;
        if (scanned > 0) await yieldTurn();
        scanned++;
        let found: ReturnType<Adapter["backfill"]>;
        try {
          found = a.backfill(since, this.env);
        } catch {
          continue;
        }
        for (const r of found) {
          const live = a.name === "codex" ? this.isThreadLocked(r.session.id, this.env) : false;
          const cwd = r.session.cwd ? redactSecrets(tilde(r.session.cwd)) : undefined;
          const repo = redactOpt(r.session.repo);
          const branch = redactOpt(r.session.branch);
          const model = redactOpt(r.session.model);
          const title = redactOpt(r.session.title);
          rows.push({
            harness: a.name,
            id: r.session.id,
            live,
            ...(cwd ? { cwd } : {}),
            ...(repo ? { repo } : {}),
            ...(branch ? { branch } : {}),
            ...(model ? { model } : {}),
            ...(title ? { title } : {}),
            startedAt: r.started_at,
            lastAt: r.last_at,
            ...(r.turns !== undefined ? { turns: r.turns } : {}),
          });
        }
      }
      this.cachedBackfill = rows;
    }
    for (const r of this.cachedBackfill) byKey.set(`${r.harness}:${r.id}`, r);

    // 2. Live Claude Code process registry (runs every tick, fast bounded reads).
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
