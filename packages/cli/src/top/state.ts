// SPDX-License-Identifier: Apache-2.0
// Pure state reducer and selectors for `sessionpipe top`. No filesystem, no timers, no
// TTY I/O: every state transition is deterministic and directly unit-testable.
import { type Event, type LimitWindow, redactSecrets } from "@sessionpipe/core";
import { clean } from "../style.js";
import type { EventEntry, SessionRow, SessionStatus, SortMode, TokenUsage, TopAction, TopState } from "./types.js";

const TICKER_MAX = 50;
const SESSION_EVENTS_MAX = 25;
const RECENT_TOOLS_MAX = 8;
const FILES_CHANGED_MAX = 12;
const MAX_DATE_MS = 8.64e15;

/** Maximum length for stored/exported prompt summaries (after secret redaction). */
export const MAX_PROMPT_CHARS = 256;

/** A session that has had no events for this long without a live process drops from
 *  "running" to "idle" so a crashed hook or killed terminal doesn't look active forever. */
export const STALE_RUNNING_MS = 10 * 60_000;

export const STATUS_RANK: Record<SessionStatus, number> = {
  permission: 0,
  attention: 1,
  running: 2,
  idle: 3,
  ended: 4,
};

const SORT_ORDER: readonly SortMode[] = ["status", "recent", "harness"];

export interface CreateTopStateOptions {
  machine: string;
  version: string;
  now: number;
  harnessesDetected?: readonly string[];
  harnessesHooked?: readonly string[];
  harnessFilter?: string | null;
  showEnded?: boolean;
}

const cleanToken = (s: string): string => clean(s).replace(/\t/g, " ").trim();
const cleanFilter = (s: string | null | undefined): string | null => (s ? cleanToken(s) || null : null);

export function createTopState(o: CreateTopStateOptions): TopState {
  return {
    sessions: new Map(),
    ticker: [],
    daemon: null,
    harnessesDetected: (o.harnessesDetected ?? []).map(cleanToken).filter(Boolean),
    harnessesHooked: (o.harnessesHooked ?? []).map(cleanToken).filter(Boolean),
    selectedKey: null,
    harnessFilter: cleanFilter(o.harnessFilter),
    showEnded: o.showEnded ?? true,
    expanded: false,
    showHelp: false,
    sortBy: "status",
    now: o.now,
    machine: cleanToken(o.machine),
    version: cleanToken(o.version),
  };
}

/** Short, readable folder label from a working directory or git remote URL. */
export function projectName(cwd?: string, repo?: string): string {
  if (cwd) {
    const parts = cleanToken(cwd).split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? "~";
  }
  if (repo) {
    const parts = cleanToken(repo).split(/[/:]/).filter(Boolean);
    const last = parts.at(-1);
    return last ? (last.endsWith(".git") ? last.slice(0, -4) || "—" : last) : "—";
  }
  return "—";
}

function safeDateMs(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_DATE_MS ? v : fallback;
}

/** Format an epoch millisecond timestamp as RFC 3339 UTC without ever throwing RangeError. */
export function safeIso(ms: number): string {
  return new Date(safeDateMs(ms, 0)).toISOString();
}

function parseTime(iso: string | undefined, fallback: number): number {
  const fb = safeDateMs(fallback, 0);
  if (!iso) return fb;
  return safeDateMs(Date.parse(iso), fb);
}

function formatClock(ms: number): string {
  return safeIso(ms).slice(11, 19);
}

/** Validate untrusted `limits.observed` windows array defensively. */
export function parseLimits(v: unknown): LimitWindow[] {
  if (!Array.isArray(v)) return [];
  const out: LimitWindow[] = [];
  for (const w of v) {
    if (
      typeof w === "object" &&
      w !== null &&
      !Array.isArray(w) &&
      typeof (w as { id?: unknown }).id === "string" &&
      typeof (w as { used_percent?: unknown }).used_percent === "number" &&
      Number.isFinite((w as { used_percent: number }).used_percent)
    ) {
      const rec = w as LimitWindow;
      out.push({ ...rec, id: cleanToken(rec.id) });
    }
  }
  return out;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Sanitize and redact an untrusted string value (strips ANSI/OSC/CSI/bidi/control chars and secrets). */
const str = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const c = redactSecrets(clean(v).replace(/\t/g, " ")).trim();
  return c || undefined;
};

/** Redact secrets first, then bound a prompt/reply summary so raw transcripts are never dumped. */
export function capPrompt(v: unknown, max = MAX_PROMPT_CHARS): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : s;
}

/** Extract optional token and cost counters from an event's `data` block when present. */
export function extractUsage(data: Record<string, unknown>): { usage: TokenUsage; cumulative: boolean } | null {
  const nested =
    data.usage && typeof data.usage === "object" && !Array.isArray(data.usage)
      ? (data.usage as Record<string, unknown>)
      : null;
  const src = nested ?? data;
  const input = num(src.input_tokens ?? src.prompt_tokens);
  const output = num(src.output_tokens ?? src.completion_tokens);
  const cacheRead = num(src.cache_read_input_tokens ?? src.cache_read_tokens);
  const cacheWrite = num(src.cache_creation_input_tokens ?? src.cache_write_tokens);
  const rawTotal = num(src.total_tokens ?? data.tokens);
  const totalCost = num(data.total_cost_usd ?? src.total_cost_usd);
  const turnCost = num(data.cost_usd ?? src.cost_usd ?? data.cost);
  const costUsd = totalCost ?? turnCost;
  const hasTokens = input !== undefined || output !== undefined || rawTotal !== undefined;
  if (!hasTokens && costUsd === undefined) return null;
  const i = input ?? 0;
  const o = output ?? 0;
  const total = rawTotal ?? i + o + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return {
    usage: {
      input: i,
      output: o,
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      total,
      ...(costUsd !== undefined ? { costUsd } : {}),
    },
    cumulative: totalCost !== undefined || num(data.total_tokens) !== undefined,
  };
}

function mergeUsage(
  prev: TokenUsage | undefined,
  got: { usage: TokenUsage; cumulative: boolean } | null,
): TokenUsage | undefined {
  if (!got) return prev;
  const u = got.usage;
  if (!prev || got.cumulative) return u;
  const cacheRead = (prev.cacheRead ?? 0) + (u.cacheRead ?? 0);
  const cacheWrite = (prev.cacheWrite ?? 0) + (u.cacheWrite ?? 0);
  const costUsd =
    prev.costUsd !== undefined || u.costUsd !== undefined ? (prev.costUsd ?? 0) + (u.costUsd ?? 0) : undefined;
  return {
    input: prev.input + u.input,
    output: prev.output + u.output,
    ...(cacheRead > 0 ? { cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
    total: prev.total + u.total,
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/** Concise one-line description of an event for the live ticker and session timeline. */
export function formatEventSummary(e: Event): string {
  const d = e.data;
  switch (e.type) {
    case "session.started":
      return `started (${str(d.source) ?? "startup"})`;
    case "session.heartbeat":
      return "heartbeat";
    case "session.ended":
      return `ended (${str(d.reason) ?? "exit"})`;
    case "session.backfill": {
      const title = str(e.session.title);
      return title ? `backfill "${title.slice(0, 48)}"` : "backfill";
    }
    case "session.forgotten":
      return "forgotten";
    case "turn.started": {
      const chars = num(d.prompt_chars);
      return chars !== undefined ? `turn started (${chars} chars)` : "turn started";
    }
    case "turn.ended": {
      const reason = str(d.reason) ?? "stop";
      const err = str(d.error);
      const ms = num(d.ms);
      return `turn ${reason}${err ? ` (${err})` : ""}${ms !== undefined ? ` ${Math.round(ms)}ms` : ""}`;
    }
    case "turn.transcript": {
      const user = str(d.user);
      const turn = num(d.turn);
      return `turn #${turn ?? "?"}${user ? ` "${user.slice(0, 48)}"` : ""}`;
    }
    case "turn.progress": {
      const turn = num(d.turn);
      const chars = typeof d.assistant === "string" ? d.assistant.length : 0;
      return `progress #${turn ?? "?"} (${chars} chars)`;
    }
    case "tool.started":
      return `tool ${str(d.tool) ?? "?"}`;
    case "tool.ended": {
      const tool = str(d.tool) ?? "?";
      const ok = d.ok !== false;
      const ms = num(d.ms);
      return `tool ${tool} ${ok ? "ok" : "err"}${ms !== undefined ? ` ${Math.round(ms)}ms` : ""}`;
    }
    case "files.changed": {
      const paths = Array.isArray(d.paths) ? d.paths.filter((p): p is string => typeof p === "string") : [];
      return paths.length ? `changed ${paths.length} file${paths.length === 1 ? "" : "s"}` : "files changed";
    }
    case "attention.needed": {
      const kind = str(d.kind) ?? "attention";
      const tool = str(d.tool);
      const msg = str(d.message);
      return `${kind}${tool ? ` ${tool}` : ""}${msg ? `: ${msg.slice(0, 48)}` : ""}`;
    }
    case "attention.cleared":
      return `cleared (${str(d.how) ?? "answered"})`;
    case "subagent.started":
      return `subagent +1${str(d.agent_type) ? ` (${str(d.agent_type)})` : ""}`;
    case "subagent.ended":
      return `subagent done${str(d.agent_type) ? ` (${str(d.agent_type)})` : ""}`;
    case "context.compacted":
      return `compacted (${str(d.trigger) ?? "auto"})`;
    case "limits.observed": {
      const wins = parseLimits(d.windows);
      const first = wins[0];
      return first ? `limits ${first.id} ${Math.round(first.used_percent)}%` : "limits observed";
    }
    case "delegation.started":
      return `delegated to ${str(d.harness) ?? "agent"}`;
    case "delegation.ended":
      return `delegation ${d.ok === false ? "failed" : "done"}`;
    default:
      return cleanToken(e.type);
  }
}

function emptySession(harness: string, id: string, at: number): SessionRow {
  return {
    key: `${harness}:${id}`,
    harness,
    id,
    status: "idle",
    live: false,
    registryLive: false,
    project: "—",
    startedAt: at,
    lastAt: at,
    turns: 0,
    recentTools: [],
    toolCount: 0,
    filesChanged: [],
    subagents: 0,
    recentEvents: [],
  };
}

function pushEvent(row: SessionRow, entry: EventEntry): EventEntry[] {
  const next = [...row.recentEvents, entry];
  return next.length > SESSION_EVENTS_MAX ? next.slice(-SESSION_EVENTS_MAX) : next;
}

/** Apply one protocol event to a session row (returning a new row). */
export function applyEvent(prev: SessionRow | undefined, e: Event, now: number): SessionRow {
  const harnessName = cleanToken(e.harness.name);
  const sessionId = cleanToken(e.session.id);
  const at = parseTime(e.time, now);
  const base = prev ?? emptySession(harnessName, sessionId, at);
  const d = e.data;

  const cwd = str(e.session.cwd) ?? base.cwd;
  const repo = str(e.session.repo) ?? base.repo;
  const branch = str(e.session.branch) ?? base.branch;
  const model = str(e.session.model) ?? base.model;
  const effort = str(e.session.effort) ?? base.effort;
  const title = str(e.session.title) ?? base.title;
  const project = projectName(cwd, repo);

  const entry: EventEntry = {
    time: formatClock(at),
    at,
    harness: harnessName,
    session: sessionId,
    type: cleanToken(e.type),
    summary: formatEventSummary(e),
  };

  let status = base.status;
  let live = base.live;
  let startedAt = Math.min(base.startedAt, at);
  let lastAt = Math.max(base.lastAt, at);
  let turnStartedAt = base.turnStartedAt;
  let lastTurnMs = base.lastTurnMs;
  let turns = base.turns;
  let lastPrompt = base.lastPrompt;
  let lastAssistant = base.lastAssistant;
  let currentTool = base.currentTool;
  let recentTools = base.recentTools;
  let toolCount = base.toolCount;
  let filesChanged = base.filesChanged;
  let attention = base.attention;
  let subagents = base.subagents;
  let limits = base.limits;

  switch (e.type) {
    case "session.started":
      startedAt = at;
      if (status === "ended" || status === "permission" || status === "attention") status = "idle";
      attention = undefined;
      currentTool = undefined;
      live = true;
      break;
    case "session.heartbeat":
      live = true;
      if (status === "ended") status = "idle";
      break;
    case "session.ended":
      status = "ended";
      live = false;
      attention = undefined;
      currentTool = undefined;
      turnStartedAt = undefined;
      subagents = 0;
      break;
    case "session.backfill": {
      const bStart = parseTime(str(d.started_at), at);
      const bLast = parseTime(str(d.last_at), at);
      startedAt = prev ? Math.min(base.startedAt, bStart) : bStart;
      lastAt = Math.max(base.lastAt, bLast);
      const bt = num(d.turns);
      if (bt !== undefined) turns = Math.max(turns, bt);
      if (!prev) status = "ended";
      break;
    }
    case "turn.started":
      status = "running";
      live = true;
      turnStartedAt = at;
      turns += 1;
      if (attention && !attention.agentId) attention = undefined;
      break;
    case "turn.ended": {
      const bg = num(d.background) ?? 0;
      const ms = num(d.ms);
      if (ms !== undefined) lastTurnMs = ms;
      else if (turnStartedAt !== undefined) lastTurnMs = Math.max(0, at - turnStartedAt);
      turnStartedAt = undefined;
      currentTool = undefined;
      if (attention && (!attention.agentId || bg === 0)) attention = undefined;
      if (str(d.reason) === "error") {
        status = "attention";
        attention = {
          id: str(d.turn_id) ?? cleanToken(typeof e.id === "string" ? e.id : ""),
          kind: "error",
          message: str(d.error) ?? "turn error",
          at,
          source: "event",
        };
      } else {
        status = bg > 0 ? "running" : "idle";
      }
      live = true;
      break;
    }
    case "turn.transcript": {
      const t = num(d.turn);
      if (t !== undefined) turns = Math.max(turns, t);
      const u = capPrompt(d.user);
      const a = capPrompt(d.assistant);
      if (u) lastPrompt = u;
      if (a) lastAssistant = a;
      break;
    }
    case "turn.progress": {
      const t = num(d.turn);
      if (t !== undefined) turns = Math.max(turns, t);
      const u = capPrompt(d.user);
      const a = capPrompt(d.assistant);
      if (u) lastPrompt = u;
      if (a) lastAssistant = a;
      if (status !== "permission" && status !== "attention") status = "running";
      live = true;
      break;
    }
    case "tool.started": {
      const tool = str(d.tool) ?? "tool";
      currentTool = tool;
      toolCount += 1;
      recentTools = [...recentTools, { tool, active: true, at }].slice(-RECENT_TOOLS_MAX);
      if (status !== "permission") status = "running";
      live = true;
      break;
    }
    case "tool.ended": {
      const tool = str(d.tool) ?? "tool";
      const ok = d.ok !== false;
      const ms = num(d.ms);
      const error = str(d.error);
      if (currentTool === tool) currentTool = undefined;
      // Update matching active entry if it's the most recent one, otherwise append.
      const last = recentTools.at(-1);
      if (last?.active && last.tool === tool) {
        recentTools = [
          ...recentTools.slice(0, -1),
          { tool, active: false, ok, ...(ms !== undefined ? { ms } : {}), ...(error ? { error } : {}), at },
        ];
      } else {
        toolCount += 1;
        recentTools = [
          ...recentTools,
          { tool, active: false, ok, ...(ms !== undefined ? { ms } : {}), ...(error ? { error } : {}), at },
        ].slice(-RECENT_TOOLS_MAX);
      }
      if (attention && at >= attention.at) {
        const callId = str(d.call_id);
        const agentId = str(d.agent_id) ?? "";
        const attAgent = attention.agentId ?? "";
        // When call_id is present, require an exact match against attention.id so a different
        // tool call on the same thread never clears a still-pending permission prompt.
        const clears = callId !== undefined ? callId === attention.id : agentId === attAgent;
        if (clears) {
          attention = undefined;
          status = "running";
        }
      }
      live = true;
      break;
    }
    case "files.changed": {
      const paths = Array.isArray(d.paths) ? d.paths.map(str).filter((p): p is string => !!p) : [];
      if (paths.length) {
        const merged = [...filesChanged];
        for (const p of paths) {
          const idx = merged.indexOf(p);
          if (idx >= 0) merged.splice(idx, 1);
          merged.push(p);
        }
        filesChanged = merged.slice(-FILES_CHANGED_MAX);
      }
      break;
    }
    case "attention.needed": {
      const kind = str(d.kind) ?? "permission";
      const tool = str(d.tool);
      const message = str(d.message);
      const agentId = str(d.agent_id);
      attention = {
        id: str(d.attention_id) ?? cleanToken(typeof e.id === "string" ? e.id : ""),
        kind,
        ...(tool ? { tool } : {}),
        ...(message ? { message } : {}),
        ...(agentId ? { agentId } : {}),
        at,
        source: "event",
      };
      status = kind === "permission" ? "permission" : "attention";
      live = true;
      break;
    }
    case "attention.cleared": {
      const aid = str(d.attention_id);
      if (!attention || !aid || attention.id === aid) {
        attention = undefined;
        status = turnStartedAt !== undefined || currentTool !== undefined ? "running" : "idle";
      }
      break;
    }
    case "subagent.started":
      subagents += 1;
      live = true;
      break;
    case "subagent.ended": {
      const bg = num(d.background);
      subagents = bg !== undefined ? bg : Math.max(0, subagents - 1);
      const agentId = str(d.agent_id);
      if (attention?.agentId && agentId && attention.agentId === agentId) {
        attention = undefined;
        status = turnStartedAt !== undefined ? "running" : "idle";
      }
      break;
    }
    case "limits.observed": {
      const parsed = parseLimits(d.windows);
      if (parsed.length) limits = parsed;
      break;
    }
    default:
      break;
  }

  const usage = mergeUsage(base.usage, extractUsage(d));

  return {
    ...base,
    status,
    live,
    ...(cwd !== undefined ? { cwd } : {}),
    project,
    ...(repo !== undefined ? { repo } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(title !== undefined ? { title } : {}),
    startedAt,
    lastAt,
    ...(turnStartedAt !== undefined ? { turnStartedAt } : { turnStartedAt: undefined }),
    ...(lastTurnMs !== undefined ? { lastTurnMs } : {}),
    turns,
    ...(lastPrompt !== undefined ? { lastPrompt } : {}),
    ...(lastAssistant !== undefined ? { lastAssistant } : {}),
    ...(currentTool !== undefined ? { currentTool } : { currentTool: undefined }),
    recentTools,
    toolCount,
    filesChanged,
    ...(attention !== undefined ? { attention } : { attention: undefined }),
    subagents,
    ...(usage !== undefined ? { usage } : {}),
    ...(limits !== undefined ? { limits } : {}),
    recentEvents: pushEvent(base, entry),
  };
}

function applyStaleness(sessions: Map<string, SessionRow>, now: number): Map<string, SessionRow> {
  let changed = false;
  const next = new Map(sessions);
  for (const [key, row] of sessions) {
    if (row.status === "running" && !row.registryLive && now - row.lastAt > STALE_RUNNING_MS) {
      next.set(key, { ...row, status: "idle", currentTool: undefined, turnStartedAt: undefined, live: false });
      changed = true;
    }
  }
  return changed ? next : sessions;
}

/** Pure reducer for `sessionpipe top`. */
export function reduceTopState(state: TopState, action: TopAction): TopState {
  switch (action.type) {
    case "events": {
      if (!action.events.length) return { ...state, now: action.now };
      const sessions = new Map(state.sessions);
      let ticker = [...state.ticker];
      for (const e of action.events) {
        const harness = cleanToken(e.harness.name);
        const id = cleanToken(e.session.id);
        const key = `${harness}:${id}`;
        if (e.type === "session.forgotten") {
          sessions.delete(key);
          ticker = ticker.filter((ev) => !(ev.harness === harness && ev.session === id));
          continue;
        }
        const updated = applyEvent(sessions.get(key), e, action.now);
        sessions.set(key, updated);
        if (e.type !== "session.backfill") {
          ticker.push(updated.recentEvents.at(-1)!);
        }
      }
      const next: TopState = {
        ...state,
        sessions: applyStaleness(sessions, action.now),
        ticker: ticker.length > TICKER_MAX ? ticker.slice(-TICKER_MAX) : ticker,
        now: action.now,
      };
      return clampSelection(next);
    }

    case "registry": {
      const sessions = new Map(state.sessions);
      const seenLive = new Set<string>();
      for (const r of action.rows) {
        const harness = cleanToken(r.harness);
        const id = cleanToken(r.id);
        const key = `${harness}:${id}`;
        if (r.live) seenLive.add(key);
        const existing = sessions.get(key);
        const cwd = str(r.cwd) ?? existing?.cwd;
        const repo = str(r.repo) ?? existing?.repo;
        const branch = str(r.branch) ?? existing?.branch;
        const model = str(r.model) ?? existing?.model;
        const title = str(r.title) ?? existing?.title;
        const nowMs = safeDateMs(action.now, 0);
        const rStart = safeDateMs(r.startedAt, existing ? existing.startedAt : safeDateMs(r.lastAt, nowMs));
        const rLast = safeDateMs(r.lastAt, existing ? existing.lastAt : rStart);
        const startedAt = existing ? Math.min(existing.startedAt, rStart) : rStart;
        const lastAt = existing ? Math.max(existing.lastAt, rLast) : rLast;
        const regRunning = r.status === "running" || r.status === "busy";
        let status: SessionStatus;
        if (existing) {
          status = existing.status;
          if (r.live && status === "ended") status = regRunning ? "running" : "idle";
          else if (r.live && regRunning && status === "idle") status = "running";
        } else {
          status = r.live ? (regRunning ? "running" : "idle") : "ended";
        }
        const base = existing ?? emptySession(harness, id, startedAt);
        sessions.set(key, {
          ...base,
          status,
          live: r.live || existing?.live || false,
          registryLive: r.live,
          ...(r.pid !== undefined
            ? { pid: r.pid }
            : existing?.pid !== undefined && r.live
              ? { pid: existing.pid }
              : { pid: undefined }),
          ...(cwd !== undefined ? { cwd } : {}),
          project: projectName(cwd, repo),
          ...(repo !== undefined ? { repo } : {}),
          ...(branch !== undefined ? { branch } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(title !== undefined ? { title } : {}),
          startedAt,
          lastAt,
          turns: Math.max(base.turns, r.turns ?? 0),
        });
      }
      // Sessions whose live OS process exited can no longer hold a running turn or prompt.
      for (const [key, row] of sessions) {
        if (row.registryLive && !seenLive.has(key)) {
          sessions.set(key, {
            ...row,
            registryLive: false,
            live: false,
            pid: undefined,
            status: "ended",
            attention: undefined,
            currentTool: undefined,
            turnStartedAt: undefined,
            subagents: 0,
          });
        }
      }
      return clampSelection({ ...state, sessions: applyStaleness(sessions, action.now), now: action.now });
    }

    case "daemon": {
      const d = action.daemon;
      const sessions = new Map(state.sessions);
      const prevDaemonAtts = new Map(
        (state.daemon?.attentions ?? []).map((a) => [cleanToken(a.session), cleanToken(a.id)]),
      );

      if (!d) {
        for (const [key, row] of sessions) {
          if (row.attention?.source === "daemon") {
            sessions.set(key, {
              ...row,
              attention: undefined,
              status: row.turnStartedAt !== undefined || row.currentTool !== undefined ? "running" : "idle",
            });
          }
        }
        return clampSelection({ ...state, daemon: null, sessions, now: action.now });
      }

      const midSet = new Set(d.midTurn.map(cleanToken));
      const waitSet = new Set(d.waiting.map(cleanToken));
      const sdkSet = new Set(d.sdk.map(cleanToken));
      const attMap = new Map(d.attentions.map((a) => [cleanToken(a.session), cleanToken(a.id)]));

      // Clear attentions that the daemon previously held (or sourced) and no longer reports.
      for (const [key, row] of sessions) {
        if (!row.attention) continue;
        const fromDaemon = row.attention.source === "daemon" || prevDaemonAtts.get(key) === row.attention.id;
        if (fromDaemon && attMap.get(key) !== row.attention.id) {
          sessions.set(key, {
            ...row,
            attention: undefined,
            status:
              midSet.has(key) || row.turnStartedAt !== undefined || row.currentTool !== undefined ? "running" : "idle",
          });
        }
      }

      for (const key of new Set([...midSet, ...waitSet, ...sdkSet, ...attMap.keys()])) {
        const sep = key.indexOf(":");
        if (sep <= 0) continue;
        const harness = key.slice(0, sep);
        const id = key.slice(sep + 1);
        const existing = sessions.get(key) ?? emptySession(harness, id, action.now);
        const attId = attMap.get(key);
        let status = existing.status;
        let attention = existing.attention;
        if (attId) {
          status = "permission";
          attention = existing.attention ?? { id: attId, kind: "permission", at: action.now, source: "daemon" };
        } else if (midSet.has(key) && status !== "permission" && status !== "attention") {
          status = "running";
        } else if ((waitSet.has(key) || sdkSet.has(key)) && status === "ended") {
          status = "idle";
        }
        sessions.set(key, {
          ...existing,
          status,
          live: true,
          ...(attention ? { attention } : {}),
        });
      }
      return clampSelection({ ...state, daemon: d, sessions, now: action.now });
    }

    case "tick":
      return { ...state, sessions: applyStaleness(state.sessions, action.now), now: action.now };

    case "move": {
      const list = visibleSessions(state);
      if (!list.length) return { ...state, selectedKey: null };
      const cur = list.findIndex((s) => s.key === state.selectedKey);
      const base = cur < 0 ? 0 : cur;
      const idx = Math.max(0, Math.min(list.length - 1, base + action.delta));
      return { ...state, selectedKey: list[idx]!.key };
    }

    case "selectEdge": {
      const list = visibleSessions(state);
      if (!list.length) return { ...state, selectedKey: null };
      const target = action.edge === "first" ? list[0]! : list[list.length - 1]!;
      return { ...state, selectedKey: target.key };
    }

    case "toggleDetail":
      return { ...state, expanded: !state.expanded, showHelp: false };

    case "closeOverlay":
      if (state.showHelp) return { ...state, showHelp: false };
      if (state.expanded) return { ...state, expanded: false };
      if (state.harnessFilter) return clampSelection({ ...state, harnessFilter: null });
      return state;

    case "cycleHarness": {
      const harnesses = availableHarnesses(state);
      if (!harnesses.length) return { ...state, harnessFilter: null };
      if (!state.harnessFilter) return clampSelection({ ...state, harnessFilter: harnesses[0]! });
      const idx = harnesses.indexOf(state.harnessFilter);
      const nextFilter = idx < 0 || idx + 1 >= harnesses.length ? null : harnesses[idx + 1]!;
      return clampSelection({ ...state, harnessFilter: nextFilter });
    }

    case "setHarness":
      return clampSelection({ ...state, harnessFilter: cleanFilter(action.harness) });

    case "toggleEnded":
      return clampSelection({ ...state, showEnded: !state.showEnded });

    case "cycleSort": {
      const idx = SORT_ORDER.indexOf(state.sortBy);
      const next = SORT_ORDER[(idx + 1) % SORT_ORDER.length]!;
      return { ...state, sortBy: next };
    }

    case "toggleHelp":
      return { ...state, showHelp: !state.showHelp };
  }
}

function clampSelection(state: TopState): TopState {
  const list = visibleSessions(state);
  if (!list.length) return { ...state, selectedKey: null };
  if (state.selectedKey && list.some((s) => s.key === state.selectedKey)) return state;
  return { ...state, selectedKey: list[0]!.key };
}

/** Sorted list of unique harnesses present in sessions or detected on this machine. */
export function availableHarnesses(state: TopState): string[] {
  const set = new Set<string>(state.harnessesDetected);
  for (const s of state.sessions.values()) set.add(s.harness);
  return [...set].sort();
}

/** Filtered and sorted sessions for display. */
export function visibleSessions(state: TopState): SessionRow[] {
  const out: SessionRow[] = [];
  for (const s of state.sessions.values()) {
    if (state.harnessFilter && s.harness !== state.harnessFilter) continue;
    if (!state.showEnded && s.status === "ended") continue;
    out.push(s);
  }
  return out.sort((a, b) => {
    if (state.sortBy === "recent") return b.lastAt - a.lastAt || a.key.localeCompare(b.key);
    if (state.sortBy === "harness") {
      const h = a.harness.localeCompare(b.harness);
      if (h !== 0) return h;
    }
    const r = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (r !== 0) return r;
    if (a.live !== b.live) return a.live ? -1 : 1;
    return b.lastAt - a.lastAt || a.key.localeCompare(b.key);
  });
}

/** Currently selected session row, or null when the list is empty. */
export function selectedSession(state: TopState): SessionRow | null {
  const list = visibleSessions(state);
  if (!list.length) return null;
  return list.find((s) => s.key === state.selectedKey) ?? list[0]!;
}

/** Aggregate status counts across all sessions (or filtered by harness when active). */
export function statusCounts(state: TopState): Record<SessionStatus | "total", number> {
  const counts: Record<SessionStatus | "total", number> = {
    permission: 0,
    attention: 0,
    running: 0,
    idle: 0,
    ended: 0,
    total: 0,
  };
  for (const s of state.sessions.values()) {
    if (state.harnessFilter && s.harness !== state.harnessFilter) continue;
    counts[s.status] += 1;
    counts.total += 1;
  }
  return counts;
}

/** Stable JSON snapshot for `sessionpipe top --json`. */
export function snapshotJson(state: TopState): Record<string, unknown> {
  const sessions = visibleSessions(state);
  const counts = statusCounts(state);
  return {
    version: state.version,
    machine: state.machine,
    at: safeIso(state.now),
    filter: { harness: state.harnessFilter, show_ended: state.showEnded, sort: state.sortBy },
    daemon: state.daemon,
    harnesses: {
      detected: state.harnessesDetected,
      hooked: state.harnessesHooked,
    },
    counts,
    sessions: sessions.map((s) => ({
      key: s.key,
      harness: s.harness,
      id: s.id,
      status: s.status,
      live: s.live,
      ...(s.pid !== undefined ? { pid: s.pid } : {}),
      project: s.project,
      ...(s.cwd !== undefined ? { cwd: s.cwd } : {}),
      ...(s.branch !== undefined ? { branch: s.branch } : {}),
      ...(s.model !== undefined ? { model: s.model } : {}),
      ...(s.effort !== undefined ? { effort: s.effort } : {}),
      ...(s.title !== undefined ? { title: s.title } : {}),
      started_at: safeIso(s.startedAt),
      last_at: safeIso(s.lastAt),
      elapsed_ms: Math.max(0, state.now - (s.turnStartedAt ?? s.startedAt)),
      turns: s.turns,
      tool_count: s.toolCount,
      ...(s.currentTool !== undefined ? { current_tool: s.currentTool } : {}),
      ...(s.subagents > 0 ? { subagents: s.subagents } : {}),
      ...(s.attention !== undefined ? { attention: s.attention } : {}),
      ...(s.usage !== undefined ? { usage: s.usage } : {}),
      ...(s.lastPrompt !== undefined ? { last_prompt: capPrompt(s.lastPrompt) } : {}),
      ...(s.filesChanged.length ? { files_changed: s.filesChanged } : {}),
    })),
    recent_events: state.ticker.filter((e) => !state.harnessFilter || e.harness === state.harnessFilter).slice(-20),
  };
}
