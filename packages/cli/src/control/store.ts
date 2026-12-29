// SPDX-License-Identifier: Apache-2.0
// What the control daemon keeps on disk:
//   config/control.json   the receivers this machine is paired with: machine id,
//                         the machine's own token, the enrolled keys, folders, mode (0600)
//   state/control/nonces.jsonl  every verified nonce for 25 h, fsync'd before a
//                               command runs (a failed write refuses it)
//   state/control/acks.jsonl    acks not yet accepted by their receiver
//   state/control/state.json    forks: which copy a message to a session goes to, and
//                               the options each session the daemon started runs with;
//                               and, from a stop to the next start, what the daemon knew
//                               only from having been told (sessions mid-turn, runs that
//                               just ended)
//   state/control/turns-seed.json  the same for a daemon too old to write it, left by
//                                  `sessionpipe update` for the one that replaces it
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { AGENT_ID_RE, configFile, stateDir, untilde } from "@sessionpipe/core";
import {
  COPY_WHYS,
  type CopyWhy,
  levelRank,
  MODEL_RE,
  NONCE_TTL_MS,
  type RunLevel,
  type TrustedKey,
} from "@sessionpipe/core/control";
import {
  controlAccount,
  defaultRunner,
  type Runner,
  type SecretStore,
  type StoreName,
  secretDel,
  secretGet,
  secretSet,
} from "../secrets.js";
import { endStillCounts, HOOKS_WORD_MS, stillRecent } from "./route.js";

export interface PairedReceiver {
  /** The receiver's origin, as the person typed it. */
  url: string;
  /** Absolute control endpoint (from the well-known file). */
  control: string;
  rpId: string;
  machine: string;
  /** The machine's own bearer (polls, acks, hello, off): opens nothing else. Empty
   *  when it lives in a store this process can't read right now. */
  token: string;
  /** The token lives in this store, not in control.json (secrets.ts). */
  token_in?: SecretStore;
  keys: (TrustedKey & { name?: string; added_at: string })[];
  paired_at: string;
}

/** How sessions run when a message arrives (CONTROL.md §2): the person's choice at
 *  this machine, never a receiver's. */
export const MODES = ["safe", "auto", "inherit"] as const;
export type ControlMode = (typeof MODES)[number];
export const parseMode = (m: unknown): ControlMode | null =>
  (MODES as readonly unknown[]).includes(m) ? (m as ControlMode) : null;

export interface ControlConfig {
  name: string;
  /** Folders sessions may run in; compared on whole path segments, real paths. */
  folders: string[];
  mode: ControlMode;
  receivers: PairedReceiver[];
  /** Caps this machine keeps whatever a receiver sends (defaults in daemon.ts,
   *  LIMITS): new sessions running at once and per hour, headless Claude Code runs
   *  at once, copies of sessions made in a day. */
  limits?: { start_concurrent?: number; start_per_hour?: number; headless?: number; copies_per_day?: number };
  /** Whether a session here may ask another agent through the daemon (CONTROL.md §13).
   *  On unless `sessionpipe ask off` set it false; the daemon says which in its hello. */
  ask?: boolean;
}

/** `ask` as the config means it: on when unsaid. */
export const askOn = (c: Pick<ControlConfig, "ask">): boolean => c.ask !== false;

/** The real folder `folder` names (absolute, or `~` / `~/…` under this user's home), when it is
 *  one of `folders` or inside one, compared on whole path segments of real paths; else null. */
export function allowedIn(folder: string, folders: readonly string[]): string | null {
  const dir = untilde(folder);
  if (!path.isAbsolute(dir)) return null;
  let r: string;
  try {
    r = realpathSync.native(dir);
    if (!statSync(r).isDirectory()) return null;
  } catch {
    return null;
  }
  for (const f of folders) {
    let rf = f;
    try {
      rf = realpathSync.native(f);
    } catch {}
    if (r === rf || r.startsWith(rf.endsWith(path.sep) ? rf : rf + path.sep)) return r;
  }
  return null;
}

export const controlFile = (env: NodeJS.ProcessEnv = process.env) =>
  path.join(path.dirname(configFile(env)), "control.json");
export const controlState = (env: NodeJS.ProcessEnv = process.env) => path.join(stateDir(env), "control");

export function writePrivate(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  // 0600 before it takes the file's name: a temporary file left by a crash keeps its mode.
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {}
}

export function readControl(env: NodeJS.ProcessEnv = process.env, run: Runner = defaultRunner): ControlConfig | null {
  try {
    const j = JSON.parse(readFileSync(controlFile(env), "utf8")) as ControlConfig;
    if (!j || !Array.isArray(j.receivers)) return null;
    return {
      name: j.name || "machine",
      folders: j.folders ?? [],
      mode: parseMode(j.mode) ?? "safe",
      receivers: j.receivers.map((r) =>
        r.token_in ? { ...r, token: secretGet(r.token_in, controlAccount(r.machine), run) ?? "" } : r,
      ),
      ...(j.limits ? { limits: j.limits } : {}),
      ...(typeof j.ask === "boolean" ? { ask: j.ask } : {}),
    };
  } catch {
    return null;
  }
}

/** How many receivers this machine is paired with, from control.json alone (no
 *  keychain read: `status` shouldn't ask one). */
export function pairedCount(env: NodeJS.ProcessEnv = process.env): number {
  try {
    const j = JSON.parse(readFileSync(controlFile(env), "utf8")) as { receivers?: unknown };
    return Array.isArray(j.receivers) ? j.receivers.length : 0;
  } catch {
    return 0;
  }
}

/** A token kept in a store is never written back into the file. */
export const writeControl = (c: ControlConfig, env: NodeJS.ProcessEnv = process.env) =>
  writePrivate(controlFile(env), {
    ...c,
    receivers: c.receivers.map((r) => {
      if (!r.token_in) return r;
      const { token: _t, ...rest } = r;
      return rest;
    }),
  });

/** Move every paired receiver's token into `to` (or back into control.json). A token
 *  this process can't read is left where it is. */
export function moveControlSecrets(
  to: StoreName,
  o: { env?: NodeJS.ProcessEnv; run?: Runner } = {},
): { moved: string[]; kept: string[] } {
  const run = o.run ?? defaultRunner;
  const cfg = readControl(o.env, run);
  const moved: string[] = [];
  const kept: string[] = [];
  if (!cfg) return { moved, kept };
  const drop: { store: SecretStore; machine: string }[] = [];
  for (const r of cfg.receivers) {
    if ((r.token_in ?? "file") === to) continue;
    if (!r.token) {
      kept.push(r.url);
      continue;
    }
    if (to !== "file" && !secretSet(to, controlAccount(r.machine), r.token, run)) {
      secretDel(to, controlAccount(r.machine), run);
      kept.push(r.url);
      continue;
    }
    if (r.token_in) drop.push({ store: r.token_in, machine: r.machine });
    if (to === "file") delete r.token_in;
    else r.token_in = to;
    moved.push(r.url);
  }
  writeControl(cfg, o.env);
  for (const d of drop) secretDel(d.store, controlAccount(d.machine), run);
  return { moved, kept };
}

/** Forget a receiver's token wherever it is (control off). */
export function dropControlSecret(r: PairedReceiver, run: Runner = defaultRunner): void {
  if (r.token_in) secretDel(r.token_in, controlAccount(r.machine), run);
}

/** Nonces the machine has run, for NONCE_TTL_MS. `seen()` records a new nonce
 *  durably BEFORE it answers false; a write that fails throws, and the verifier
 *  refuses the command (`nonce_store`). */
export class NonceStore {
  private readonly seenAt = new Map<string, number>();
  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
    } catch {}
    const cut = this.now() - NONCE_TTL_MS;
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const { n, t } = JSON.parse(line) as { n: string; t: number };
        if (typeof n === "string" && t > cut) this.seenAt.set(n, t);
      } catch {}
    }
    this.compact();
  }

  seen = (nonce: string): boolean => {
    const t = this.seenAt.get(nonce);
    if (t !== undefined && t > this.now() - NONCE_TTL_MS) return true;
    const at = this.now();
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const fd = openSync(this.file, "a", 0o600);
    try {
      appendFileSync(fd, `${JSON.stringify({ n: nonce, t: at })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.seenAt.set(nonce, at);
    return false;
  };

  /** Rewrite the file with only the live window (on start, and daily). */
  compact(): void {
    const cut = this.now() - NONCE_TTL_MS;
    for (const [n, t] of this.seenAt) if (t <= cut) this.seenAt.delete(n);
    if (!existsSync(this.file) && !this.seenAt.size) return;
    const body = [...this.seenAt].map(([n, t]) => JSON.stringify({ n, t })).join("\n");
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.file}.tmp`, body ? `${body}\n` : "", { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  get size(): number {
    return this.seenAt.size;
  }
}

export interface Ack {
  receiver: string;
  id: string;
  outcome: "taken" | "delivered" | "expired" | "unsupported" | "failed" | "refused";
  at: string;
  mode?: string;
  session?: string;
  code?: string;
  detail?: string;
  reply?: string;
  /** A start's taken and delivered: what it ran with (CONTROL.md §6, Options). */
  applied?: StartOptions;
  /** This answer came from a COPY of the session the command named, not from it: the
   *  person's words went somewhere other than the conversation they were looking at,
   *  and they are owed that fact (CONTROL.md §6 `fork`). */
  copy_of?: string;
}

/** What a session the daemon started runs with: its level and, when one was asked for,
 *  its model. Recorded at the start; every later run of the session reads it. */
export interface StartOptions {
  /** A level, or `inherit`: started on an inherit machine with none named. */
  permission: RunLevel;
  model?: string;
}

/** A recorded entry as read back from disk, or null when it isn't one. */
export function startOptionsOf(v: unknown): StartOptions | null {
  const o = v as { permission?: unknown; model?: unknown } | null;
  if (!o || typeof o !== "object" || (levelRank(o.permission) < 0 && o.permission !== "inherit")) return null;
  return {
    permission: o.permission as RunLevel,
    ...(typeof o.model === "string" && MODEL_RE.test(o.model) ? { model: o.model } : {}),
  };
}

/** Acks not yet accepted: appended before they are sent, rewritten when sent, so a
 *  daemon restart re-sends rather than forgets (every message is acked exactly once
 *  with a final outcome; a duplicate is tolerated by the receiver). */
export class AckOutbox {
  constructor(private readonly file: string) {}
  all(): Ack[] {
    try {
      return readFileSync(this.file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Ack);
    } catch {
      return [];
    }
  }
  add(a: Ack): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    appendFileSync(this.file, `${JSON.stringify(a)}\n`, { mode: 0o600 });
  }
  keep(left: Ack[]): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.file}.tmp`, left.map((a) => JSON.stringify(a)).join("\n") + (left.length ? "\n" : ""), {
      mode: 0o600,
    });
    renameSync(`${this.file}.tmp`, this.file);
  }
}

/** A permission mode as a hook payload spells it (core's CLAUDE_MODES is the list the
 *  daemon acts on; this is only the shape a stored value has to keep). */
const MODE_SHAPE = /^[A-Za-z]{1,40}$/;

/** How long a message written into a live session's own inbox keeps that lane shut for
 *  it (CONTROL.md §6.3): Claude Code holds an unmatched message that long before
 *  dropping it, and a hold can be released, so a second write inside the window would
 *  mean the person's words arriving twice. It outlives the daemon that wrote it, so a
 *  restart — an update installs one — cannot turn a resend into a second frame. */
export const HOLD_TTL_MS = 300_000;

/** A copy the daemon made because it could not reach the original (CONTROL.md §6
 *  `fork`), and what the person is owed about it: which session it is, when it was made
 *  and why there is one at all. Daemons up to 0.10.0 wrote the id alone. */
export interface Copy {
  id: string;
  at: string;
  /** In the machine's own words, for the ack and the board: why a copy, not the session. */
  reason: string;
  /** What held the session when the copy was made, as the machine found it: an open
   *  window, another process's run, or only a write too recent to account for (route.ts
   *  `Holder`). Absent on a record a daemon up to 0.13.3 wrote: those all say the session
   *  "was open", whether it was or not, so their reason is not repeated to anyone. */
  why?: CopyWhy;
  /** When a message last ran in the copy, ISO-8601. A session written to after this has
   *  moved on, and its next message gets a fresh copy rather than this one (daemon.ts
   *  `retireStaleCopy`). Absent on older records: `at` stands for it. */
  used?: string;
}

/** What a copy answered for a session that could not be reached in place: kept for the
 *  session itself, which is told at its next prompt (CONTROL.md §6 `fork`), since nothing
 *  the copy did appears in its own conversation. */
export interface CopyNote {
  at: string;
  ask: string;
  reply: string;
}

/** At most this many notes wait for a session; the oldest are dropped. */
export const COPY_NOTES_KEPT = 8;

export { COPY_WHYS, type CopyWhy };

/** The id alone, as 0.10.0 and earlier wrote it, reads as a copy with nothing else known. */
const asCopy = (v: unknown): Copy | null => {
  if (typeof v === "string" && v) return { id: v, at: "", reason: "" };
  if (!v || typeof v !== "object") return null;
  const c = v as { id?: unknown; at?: unknown; reason?: unknown; why?: unknown };
  if (typeof c.id !== "string" || !c.id) return null;
  const why = COPY_WHYS.find((w) => w === c.why);
  const used = (c as { used?: unknown }).used;
  return {
    id: c.id,
    at: typeof c.at === "string" ? c.at : "",
    reason: typeof c.reason === "string" ? c.reason : "",
    ...(why ? { why } : {}),
    ...(typeof used === "string" && used ? { used } : {}),
  };
};

/** A message written into a session's own inbox that it has not taken yet
 *  (CONTROL.md §6.3), by the session it was written to. */
export interface Parked {
  /** When it was written, ISO-8601. Older than HOLD_TTL_MS is no longer a hold. */
  at: string;
  /** The message's id, so a log or a later ack can name the one that is waiting. */
  id: string;
}

export interface DaemonState {
  /** Original session → the copy its messages go to. */
  copies: Record<string, Copy>;
  /** Claude Code sessions the daemon started → what they run with (Codex and
   *  Antigravity keep theirs in the alias entry, aliases.ts). */
  started: Record<string, StartOptions>;
  /** Session ref → the permission mode its own hooks last reported (CONTROL.md §6, The
   *  session's mode). The daemon's own record, in its own state: no Claude Code home is
   *  written to. Insertion order is the age order, which is how the oldest are dropped. */
  modes: Record<string, string>;
  /** Session ref → a message written into its own inbox that it has not taken. Read back
   *  pruned: only the ones still inside the hold window. */
  parked: Record<string, Parked>;
  /** Session ref → a turn was running in it, by its own hooks' word, when the daemon
   *  last stopped. Written at a stop and read at the next start, so a restart (an
   *  update's) doesn't forget it and copy a session a message should have waited for.
   *  Read back pruned: only those heard from within HOOKS_WORD_MS. Empty again once the
   *  daemon that read it has taken it up: what it says is true of a stop, not of a crash. */
  mid_turn: Record<string, MidTurn>;
  /** Session ref → when a run of it was last known to have finished (ISO-8601), as the
   *  daemon knew at its last stop: a run of its own whose process it saw close, or the
   *  session's own end as its hooks reported it. What the transcript gained up to then
   *  has no writer behind it (CONTROL.md §6, What counts as held), and a daemon that
   *  forgot that across a restart answered the next message in a copy. Written and read
   *  like `mid_turn`; read back pruned to the ends that still count (`endStillCounts`).
   *  Absent: none. */
  ended?: Record<string, string>;
  /** Original session id → what its copies answered that it has not been told yet
   *  (`CopyNote`). Absent: none. */
  copy_notes?: Record<string, CopyNote[]>;
  /** When each copy of the last day was made, ISO-8601, for the day's cap: a session's
   *  copy can be retired and made again, so the copies on record undercount. */
  forks?: string[];
  /** Session ref → when a run asked to copy it, and not known to have run anywhere else,
   *  ended (ISO-8601): the session is held for 90 seconds after that, whatever end its
   *  hooks reported meanwhile (§6). Carried with `ended`, which without it would account
   *  for that run's writes and let the session be resumed. Absent: none. */
  strays?: Record<string, string>;
  /** Session ref (`<harness>:<id>`) → owning agent id (`SESSIONPIPE_AGENT_ID`).
   *  Single-owner (1:N): once a session is owned by an agent, a different agent id cannot
   *  overwrite it. Persisted across restarts. Absent: none. */
  agents?: Record<string, string>;
}

/** A session mid-turn when the daemon stopped. */
export interface MidTurn {
  /** When its hooks were last heard from, ISO-8601. */
  at: string;
  cwd?: string;
  transcript?: string;
}

const isCopyNote = (n: unknown): n is CopyNote =>
  !!n &&
  typeof n === "object" &&
  typeof (n as CopyNote).at === "string" &&
  typeof (n as CopyNote).ask === "string" &&
  typeof (n as CopyNote).reply === "string";

export function readState(file: string, now: number = Date.now()): DaemonState {
  const copies: Record<string, Copy> = {};
  const started: Record<string, StartOptions> = {};
  const modes: Record<string, string> = {};
  const parked: Record<string, Parked> = {};
  const mid_turn: Record<string, MidTurn> = {};
  let ended: Record<string, string> | undefined;
  let strays: Record<string, string> | undefined;
  let copy_notes: Record<string, CopyNote[]> | undefined;
  let forks: string[] | undefined;
  let agents: Record<string, string> | undefined;
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as {
      copies?: unknown;
      copies_v2?: unknown;
      started?: unknown;
      modes?: unknown;
      parked?: unknown;
      mid_turn?: unknown;
      ended?: unknown;
      strays?: unknown;
      copy_notes?: unknown;
      forks?: unknown;
      agents?: unknown;
    };
    if (j.started && typeof j.started === "object")
      for (const [k, v] of Object.entries(j.started)) {
        const o = startOptionsOf(v);
        if (o) started[k] = o;
      }
    if (j.modes && typeof j.modes === "object")
      for (const [k, v] of Object.entries(j.modes)) if (typeof v === "string" && MODE_SHAPE.test(v)) modes[k] = v;
    // A hold whose window has closed is not one: the session can no longer be handed
    // that message, so the lane is open again.
    if (j.parked && typeof j.parked === "object")
      for (const [k, v] of Object.entries(j.parked as Record<string, unknown>)) {
        const p = v as { at?: unknown; id?: unknown };
        const at = typeof p?.at === "string" ? Date.parse(p.at) : Number.NaN;
        if (Number.isFinite(at) && now - at <= HOLD_TTL_MS && typeof p.id === "string")
          parked[k] = { at: p.at as string, id: p.id };
      }
    // A session silent for longer than its hooks' word is good for is no longer mid-turn.
    if (j.mid_turn && typeof j.mid_turn === "object")
      for (const [k, v] of Object.entries(j.mid_turn as Record<string, unknown>)) {
        const m = v as { at?: unknown; cwd?: unknown; transcript?: unknown };
        const at = typeof m?.at === "string" ? Date.parse(m.at) : Number.NaN;
        if (Number.isFinite(at) && now - at < HOOKS_WORD_MS)
          mid_turn[k] = {
            at: m.at as string,
            ...(typeof m.cwd === "string" ? { cwd: m.cwd } : {}),
            ...(typeof m.transcript === "string" ? { transcript: m.transcript } : {}),
          };
      }
    if (j.copy_notes && typeof j.copy_notes === "object")
      for (const [k, v] of Object.entries(j.copy_notes as Record<string, unknown>)) {
        if (!Array.isArray(v)) continue;
        const kept = v.filter(isCopyNote).slice(-COPY_NOTES_KEPT);
        if (!kept.length) continue;
        copy_notes = copy_notes ?? {};
        copy_notes[k] = kept;
      }
    if (Array.isArray(j.forks)) {
      const day = j.forks.filter((t): t is string => typeof t === "string" && now - Date.parse(t) < 24 * 3600_000);
      if (day.length) forks = day;
    }
    if (j.agents && typeof j.agents === "object")
      for (const [k, v] of Object.entries(j.agents as Record<string, unknown>))
        if (typeof v === "string" && AGENT_ID_RE.test(v)) {
          agents = agents ?? {};
          agents[k] = v;
        }
    ended = timesKept(j.ended, now, endStillCounts);
    strays = timesKept(j.strays, now, stillRecent);
    // The richer shape when it is there, the plain id map when it isn't.
    const from = j.copies_v2 && typeof j.copies_v2 === "object" ? j.copies_v2 : j.copies;
    if (from && typeof from === "object")
      for (const [k, v] of Object.entries(from as Record<string, unknown>)) {
        const c = asCopy(v);
        if (c) copies[k] = c;
      }
  } catch {}
  return {
    copies,
    started,
    modes,
    parked,
    mid_turn,
    ...(ended ? { ended } : {}),
    ...(strays ? { strays } : {}),
    ...(copy_notes ? { copy_notes } : {}),
    ...(forks ? { forks } : {}),
    ...(agents ? { agents } : {}),
  };
}

/** A map of session ref → ISO time as state.json keeps one (`ended`, `strays`): the
 *  entries that are times and that `keep` says still decide something, or nothing when
 *  there are none. */
function timesKept(
  v: unknown,
  now: number,
  keep: (at: number, now: number) => boolean,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  if (v && typeof v === "object")
    for (const [k, at] of Object.entries(v as Record<string, unknown>))
      if (typeof at === "string" && keep(Date.parse(at), now)) out[k] = at;
  return Object.keys(out).length ? out : undefined;
}

/** Sessions that were mid-turn under a daemon too old to write that down itself (before
 *  `mid_turn`), left for the daemon that replaces it: `sessionpipe update` asks the old
 *  one for its `status.mid_turn` and writes this just before it is replaced. A file of
 *  its own, because the old daemon rewrites state.json without the key as it stops. */
export const turnsSeedFile = (dir: string): string => path.join(dir, "turns-seed.json");

export function writeTurnsSeed(dir: string, sessions: readonly string[], now: number = Date.now()): void {
  writePrivate(turnsSeedFile(dir), { at: new Date(now).toISOString(), sessions: [...sessions] });
}

/** Take the seed: the sessions it names, each mid-turn as of when it was written, where
 *  that is still within the hooks' word; the file is gone afterwards either way. It never
 *  throws: a daemon takes this as it starts, and a seed it can't read or can't remove (a
 *  folder in its place) is no reason not to start. */
export function takeTurnsSeed(dir: string, now: number = Date.now()): Record<string, MidTurn> {
  const file = turnsSeedFile(dir);
  const out: Record<string, MidTurn> = {};
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { at?: unknown; sessions?: unknown };
    const at = typeof j.at === "string" ? Date.parse(j.at) : Number.NaN;
    if (Number.isFinite(at) && now - at < HOOKS_WORD_MS && Array.isArray(j.sessions))
      for (const s of j.sessions) if (typeof s === "string" && s) out[s] = { at: j.at as string };
  } catch {}
  try {
    rmSync(file, { force: true });
  } catch {}
  return out;
}

/** Both shapes of `copies`, every time. A daemon up to 0.10.0 reads `copies` as a map of
 *  plain session ids and uses what it finds there as a `--resume` target, so writing
 *  only the record would make every message to a session with a copy resume
 *  `[object Object]` after a rollback — and a fleet keeps the previous build precisely
 *  so it can roll back. */
export const writeState = (file: string, s: DaemonState) =>
  writePrivate(file, {
    ...s,
    copies: Object.fromEntries(Object.entries(s.copies).map(([k, c]) => [k, c.id])),
    copies_v2: s.copies,
  });
