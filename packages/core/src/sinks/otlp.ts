// SPDX-License-Identifier: Apache-2.0
// OTLP/HTTP JSON sink (spec/OTLP.md): maps ALREADY FILTERED sessionpipe events to
// OpenTelemetry Protocol (OTLP) v1/logs and v1/traces JSON payloads using GenAI
// semantic conventions (`gen_ai.*`) and `sessionpipe.*` attributes. Zero runtime
// dependencies: built on node:crypto and global fetch.
import { createHash } from "node:crypto";
import { KNOWN_TYPES } from "../../gen/registry.js";
import type { SinkConfig } from "../config.js";
import { shortId } from "../short-id.js";
import type { Event, Tier } from "../types.js";
import type { DeliveryResult, Sink } from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;
/** Cap on response body bytes read from an OTLP endpoint (64 KiB). */
export const MAX_RESPONSE_BYTES = 65_536;
/** Cap on Retry-After wait duration (1 hour). */
export const MAX_RETRY_AFTER_MS = 3_600_000;

/** Headers callers may not set via `--header` (transport / framing invariants). */
export const FORBIDDEN_OTLP_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "content-length",
  "host",
  "transfer-encoding",
  "connection",
]);

const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const HEADER_VALUE_RE = /^[\t\x20-\x7e]*$/;
const UNSUPPORTED_SIGNAL = new Set([404, 405, 501]);

export type OtlpSignal = "both" | "logs" | "traces";

export interface OtlpEndpoint {
  /** HTTP(S) target URL without the `otlp:` / `otlp+` scheme prefix. */
  url: string;
  /** Hostname (and optional port), used for default sink naming. */
  host: string;
  /** Lowercase hostname without port, for loopback checks. */
  hostname: string;
  /** True when the inner scheme is plain `http:`. */
  isCleartext: boolean;
  /** Export both logs and traces (base URL), or one explicit `/v1/logs` / `/v1/traces` signal. */
  signal: OtlpSignal;
  /** Resolved OTLP/HTTP JSON logs endpoint. */
  logsUrl: string;
  /** Resolved OTLP/HTTP JSON traces endpoint. */
  tracesUrl: string;
}

export type OtlpAnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: OtlpAnyValue[] } };

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpResource {
  attributes: OtlpKeyValue[];
}

export interface OtlpScope {
  name: string;
  version: string;
}

export interface OtlpLogRecord {
  timeUnixNano: string;
  observedTimeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: { stringValue: string };
  attributes: OtlpKeyValue[];
  traceId: string;
  spanId: string;
  eventName: string;
}

export interface OtlpLogsRequest {
  resourceLogs: {
    resource: OtlpResource;
    scopeLogs: {
      scope: OtlpScope;
      logRecords: OtlpLogRecord[];
    }[];
  }[];
}

export interface OtlpSpanLink {
  traceId: string;
  spanId: string;
  attributes: OtlpKeyValue[];
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  links?: OtlpSpanLink[];
  status: { code: number; message?: string };
}

export interface OtlpTracesRequest {
  resourceSpans: {
    resource: OtlpResource;
    scopeSpans: {
      scope: OtlpScope;
      spans: OtlpSpan[];
    }[];
  }[];
}

export interface OtlpFormatOptions {
  /** InstrumentationScope version (defaults to `"1"`). */
  scopeVersion?: string;
  /** Clock for `observedTimeUnixNano` (defaults to `Date.now`). */
  now?: () => number;
  /** Include non-span lifecycle events as instant spans (used for traces-only endpoints). */
  includeAll?: boolean;
}

export interface OtlpSinkOptions {
  /** InstrumentationScope version (defaults to `"1"`). */
  scopeVersion?: string;
  /** Per-request timeout in ms (defaults to 15 000). */
  timeoutMs?: number;
  /** Fetch implementation (for tests). */
  fetchFn?: typeof fetch;
  /** Clock for `observedTimeUnixNano` (defaults to `Date.now`). */
  now?: () => number;
}

/** Whether `hostname` refers to the local loopback interface. */
export const isLoopbackHost = (hostname: string): boolean => {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
};

/** Whether `raw` is an OTLP URL with embedded `user:pass@` credentials (forbidden). */
export function hasOtlpCredentials(raw: string): boolean {
  if (!/^otlp[:+]https?:\/\//i.test(raw)) return false;
  try {
    const parsed = new URL(raw.slice(5));
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

/** Strip any embedded `user:pass@` credentials from an OTLP or HTTP(S) URL for safe display. */
export function redactUrlCredentials(raw: string): string {
  const isOtlp = /^otlp[:+]https?:\/\//i.test(raw);
  const inner = isOtlp ? raw.slice(5) : raw;
  if (!/^https?:\/\//i.test(inner)) return raw;
  try {
    const u = new URL(inner);
    if (!u.username && !u.password) return raw;
    u.username = "";
    u.password = "";
    const cleaned = u.href.replace(/\/$/, "");
    return isOtlp ? `${raw.slice(0, 5)}${cleaned}` : cleaned;
  } catch {
    return raw;
  }
}

/** Trim trailing `/` characters in linear time (avoids regex backtracking). */
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

/** Parse and validate one `--header` argument (`Name: Value` or `Name=Value`). Never echoes values in errors. */
export function parseOtlpHeader(raw: string): { ok: true; name: string; value: string } | { ok: false; error: string } {
  const m = /^([A-Za-z0-9-]+)[ \t]*[:=][ \t]*([\s\S]*)$/.exec(raw);
  if (!m) return { ok: false, error: "--header takes Name: Value (ASCII header name and value)" };
  const name = (m[1] as string).toLowerCase();
  const value = m[2] as string;
  if (FORBIDDEN_OTLP_HEADERS.has(name)) return { ok: false, error: `--header cannot override ${name}` };
  if (!HEADER_VALUE_RE.test(value))
    return { ok: false, error: `--header ${name} value contains invalid or non-ASCII characters` };
  return { ok: true, name, value };
}

/** Parse `otlp:http(s)://…` or `otlp+http(s)://…` into resolved OTLP/HTTP endpoints. Rejects embedded credentials. */
export function parseOtlpUrl(raw: string): OtlpEndpoint | null {
  if (!/^otlp[:+]https?:\/\//i.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.slice(5));
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const cleanPath = trimTrailingSlashes(parsed.pathname);
  const isCleartext = parsed.protocol === "http:";
  const withPath = (p: string): string => {
    const next = new URL(parsed.href);
    next.pathname = p;
    return next.href;
  };
  if (cleanPath.endsWith("/v1/logs")) {
    const logsUrl = withPath(cleanPath);
    return {
      url: logsUrl,
      host: parsed.host,
      hostname: parsed.hostname,
      isCleartext,
      signal: "logs",
      logsUrl,
      tracesUrl: withPath(`${cleanPath.slice(0, -8)}/v1/traces`),
    };
  }
  if (cleanPath.endsWith("/v1/traces")) {
    const tracesUrl = withPath(cleanPath);
    return {
      url: tracesUrl,
      host: parsed.host,
      hostname: parsed.hostname,
      isCleartext,
      signal: "traces",
      logsUrl: withPath(`${cleanPath.slice(0, -10)}/v1/logs`),
      tracesUrl,
    };
  }
  return {
    url: parsed.href.replace(/\/$/, ""),
    host: parsed.host,
    hostname: parsed.hostname,
    isCleartext,
    signal: "both",
    logsUrl: withPath(`${cleanPath}/v1/logs`),
    tracesUrl: withPath(`${cleanPath}/v1/traces`),
  };
}

/** Whether `raw` is a valid OTLP sink URL (`otlp:http(s)://…` or `otlp+http(s)://…`). */
export const isOtlpUrl = (raw: string): boolean => parseOtlpUrl(raw) !== null;

const hashHex = (input: string, len: number): string => createHash("sha256").update(input).digest("hex").slice(0, len);

/** Deterministic 16-byte (32-hex) trace ID shared by all spans and logs of one session. */
export const sessionTraceId = (harness: string, sessionId: string): string =>
  hashHex(`sessionpipe.trace:${harness}:${sessionId}`, 32);

/** Deterministic 8-byte (16-hex) root span ID for one session. */
export const sessionSpanId = (harness: string, sessionId: string): string =>
  hashHex(`sessionpipe.session-span:${harness}:${sessionId}`, 16);

const turnSpanId = (harness: string, sessionId: string, turnId: string): string =>
  hashHex(`sessionpipe.turn-span:${harness}:${sessionId}:${turnId}`, 16);

const toolSpanId = (harness: string, sessionId: string, callId: string): string =>
  hashHex(`sessionpipe.tool-span:${harness}:${sessionId}:${callId}`, 16);

const delegationSpanId = (harness: string, sessionId: string, askId: string): string =>
  hashHex(`sessionpipe.delegation-span:${harness}:${sessionId}:${askId}`, 16);

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function eventParts(event: Event): {
  id: string;
  type: string;
  time: string;
  harness: Record<string, unknown>;
  harnessName: string;
  session: Record<string, unknown>;
  sessionId: string;
  privacy: Record<string, unknown>;
  data: Record<string, unknown>;
} {
  const e = obj(event);
  const harness = obj(e.harness);
  const session = obj(e.session);
  return {
    id: str(e.id),
    type: str(e.type, "unknown"),
    time: str(e.time),
    harness,
    harnessName: str(harness.name, "unknown"),
    session,
    sessionId: str(session.id, "unknown"),
    privacy: obj(e.privacy),
    data: obj(e.data),
  };
}

/** Deterministic 8-byte (16-hex) span ID for an event, correlating logs and spans. */
export function eventSpanId(event: Event): string {
  const p = eventParts(event);
  const h = p.harnessName;
  const s = p.sessionId;
  if (p.type === "session.started" || p.type === "session.backfill") return sessionSpanId(h, s);
  if ((p.type === "turn.started" || p.type === "turn.ended") && typeof p.data.turn_id === "string")
    return turnSpanId(h, s, p.data.turn_id);
  if ((p.type === "tool.started" || p.type === "tool.ended") && typeof p.data.call_id === "string")
    return toolSpanId(h, s, p.data.call_id);
  if ((p.type === "delegation.started" || p.type === "delegation.ended") && typeof p.data.ask_id === "string")
    return delegationSpanId(h, s, p.data.ask_id);
  return hashHex(`sessionpipe.span:${p.id}`, 16);
}

/** Epoch milliseconds as a non-negative decimal nanosecond string (OTLP JSON fixed64 rule). */
export function msToUnixNano(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, Math.trunc(ms)) : 0;
  return (BigInt(safe) * 1_000_000n).toString();
}

/** RFC 3339 timestamp as a non-negative decimal nanosecond string (falling back to `fallbackMs` if unparseable). */
export function isoToUnixNano(iso: string, fallbackMs = 0): string {
  const ms = Date.parse(iso);
  return msToUnixNano(Number.isFinite(ms) ? ms : fallbackMs);
}

function toAnyValue(value: unknown): OtlpAnyValue {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number")
    return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value))
    return {
      arrayValue: {
        values: value
          .filter((v) => v !== undefined && v !== null && !(typeof v === "number" && !Number.isFinite(v)))
          .map(toAnyValue),
      },
    };
  return { stringValue: JSON.stringify(value) };
}

function pushAttr(out: OtlpKeyValue[], key: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value === "number" && !Number.isFinite(value)) return;
  out.push({ key, value: toAnyValue(value) });
}

function pushDouble(out: OtlpKeyValue[], key: string, value: unknown): void {
  if (typeof value === "number" && Number.isFinite(value)) out.push({ key, value: { doubleValue: value } });
}

function pushStringified(out: OtlpKeyValue[], key: string, value: unknown): void {
  if (value === undefined || value === null) return;
  out.push({ key, value: { stringValue: typeof value === "string" ? value : JSON.stringify(value) } });
}

/** Protocol event types handled explicitly (derived from gen/registry.ts; `native` falls through to `sessionpipe.data.*`). */
const KNOWN_TYPE_SET = new Set<string>(KNOWN_TYPES.filter((t) => t !== "native"));

const SPAN_TYPES = new Set([
  "session.started",
  "session.ended",
  "session.backfill",
  "session.forgotten",
  "turn.ended",
  "tool.ended",
  "delegation.ended",
  "attention.needed",
  "attention.cleared",
  "subagent.started",
  "subagent.ended",
  "context.compacted",
]);

function resourceKey(p: ReturnType<typeof eventParts>): string {
  return `${p.harnessName}\0${str(p.harness.version)}\0${str(p.session.machine)}`;
}

function resourceOf(e: Event, p: ReturnType<typeof eventParts>): OtlpResource {
  const attributes: OtlpKeyValue[] = [];
  pushAttr(attributes, "service.name", "sessionpipe");
  pushAttr(attributes, "gen_ai.agent.name", p.harnessName);
  pushAttr(attributes, "sessionpipe.protocol.version", obj(e).protocol);
  pushAttr(attributes, "sessionpipe.harness.name", p.harnessName);
  pushAttr(attributes, "sessionpipe.harness.version", p.harness.version);
  pushAttr(attributes, "host.name", p.session.machine);
  return { attributes };
}

function eventAttributes(e: Event, p: ReturnType<typeof eventParts>): OtlpKeyValue[] {
  const attrs: OtlpKeyValue[] = [];
  const s = p.session;
  const d = p.data;

  // GenAI & VCS semantic conventions (facts only; omitted when absent after tier/PII filtering)
  pushAttr(attrs, "gen_ai.conversation.id", p.sessionId);
  pushAttr(attrs, "gen_ai.request.model", s.model);
  pushAttr(attrs, "vcs.repository.url.full", s.repo);
  pushAttr(attrs, "vcs.ref.head.name", s.branch);

  // sessionpipe envelope & session attributes
  pushAttr(attrs, "sessionpipe.event.id", obj(e).id);
  pushAttr(attrs, "sessionpipe.event.type", p.type);
  pushAttr(attrs, "sessionpipe.event.tier", obj(e).tier);
  pushAttr(attrs, "sessionpipe.harness.event", p.harness.event);
  pushAttr(attrs, "sessionpipe.session.id", p.sessionId);
  pushAttr(attrs, "sessionpipe.session.short_id", shortId(p.harnessName, p.sessionId));
  pushAttr(attrs, "sessionpipe.session.seq", s.seq);
  pushAttr(attrs, "sessionpipe.session.cwd", s.cwd);
  pushAttr(attrs, "sessionpipe.session.title", s.title);
  pushAttr(attrs, "sessionpipe.session.title_source", s.title_source);
  pushAttr(attrs, "sessionpipe.session.url", s.url);
  pushAttr(attrs, "sessionpipe.session.account_id", s.account_id);
  pushAttr(attrs, "sessionpipe.session.attended", s.attended);
  pushAttr(attrs, "sessionpipe.session.effort", s.effort);
  pushAttr(attrs, "sessionpipe.session.parent_id", s.parent_id);
  pushAttr(attrs, "sessionpipe.session.launched_by", s.launched_by);
  pushAttr(attrs, "sessionpipe.session.delegated_by", s.delegated_by);
  pushAttr(attrs, "sessionpipe.session.agent_id", s.agent_id);
  pushAttr(attrs, "sessionpipe.privacy.pii", p.privacy.pii);
  if (Array.isArray(p.privacy.rulesets) && p.privacy.rulesets.length)
    pushAttr(attrs, "sessionpipe.privacy.rulesets", p.privacy.rulesets);

  // Per-type attributes
  switch (p.type) {
    case "session.started":
      pushAttr(attrs, "sessionpipe.session.source", d.source);
      break;
    case "session.ended":
      pushAttr(attrs, "sessionpipe.session.end_reason", d.reason);
      break;
    case "session.backfill":
      pushAttr(attrs, "sessionpipe.backfill.started_at", d.started_at);
      pushAttr(attrs, "sessionpipe.backfill.last_at", d.last_at);
      pushAttr(attrs, "sessionpipe.backfill.turns", d.turns);
      break;
    case "turn.started":
      pushAttr(attrs, "gen_ai.operation.name", "invoke_agent");
      pushAttr(attrs, "sessionpipe.turn.id", d.turn_id);
      pushAttr(attrs, "sessionpipe.turn.prompt_chars", d.prompt_chars);
      pushAttr(attrs, "sessionpipe.turn.submitted_by", d.submitted_by);
      pushAttr(attrs, "sessionpipe.turn.injected", d.injected);
      break;
    case "turn.ended":
      pushAttr(attrs, "gen_ai.operation.name", "invoke_agent");
      pushAttr(attrs, "sessionpipe.turn.id", d.turn_id);
      pushAttr(attrs, "sessionpipe.turn.end_reason", d.reason);
      pushAttr(attrs, "sessionpipe.duration_ms", d.ms);
      pushAttr(attrs, "sessionpipe.turn.background", d.background);
      if (typeof d.error === "string") pushAttr(attrs, "error.type", d.error);
      else if (d.reason === "error") pushAttr(attrs, "error.type", "error");
      break;
    case "turn.transcript":
    case "turn.progress":
      pushAttr(attrs, "gen_ai.operation.name", "invoke_agent");
      pushAttr(attrs, "sessionpipe.turn.number", d.turn);
      pushAttr(attrs, "gen_ai.input.messages", d.user);
      pushAttr(attrs, "gen_ai.output.messages", d.assistant);
      pushAttr(attrs, "sessionpipe.turn.at", d.at);
      pushAttr(attrs, "sessionpipe.turn.injected", d.injected);
      break;
    case "tool.started":
      pushAttr(attrs, "gen_ai.operation.name", "execute_tool");
      pushAttr(attrs, "gen_ai.tool.name", d.tool);
      pushAttr(attrs, "gen_ai.tool.call.id", d.call_id);
      pushAttr(attrs, "sessionpipe.turn.id", d.turn_id);
      pushAttr(attrs, "sessionpipe.subagent.id", d.agent_id);
      pushStringified(attrs, "gen_ai.tool.call.arguments", d.input);
      break;
    case "tool.ended":
      pushAttr(attrs, "gen_ai.operation.name", "execute_tool");
      pushAttr(attrs, "gen_ai.tool.name", d.tool);
      pushAttr(attrs, "gen_ai.tool.call.id", d.call_id);
      pushAttr(attrs, "sessionpipe.turn.id", d.turn_id);
      pushAttr(attrs, "sessionpipe.subagent.id", d.agent_id);
      pushAttr(attrs, "sessionpipe.duration_ms", d.ms);
      pushAttr(attrs, "sessionpipe.tool.ok", d.ok);
      if (typeof d.error === "string") pushAttr(attrs, "error.type", d.error);
      else if (d.ok === false) pushAttr(attrs, "error.type", "tool_error");
      pushStringified(attrs, "gen_ai.tool.call.arguments", d.input);
      pushStringified(attrs, "gen_ai.tool.call.result", d.output);
      break;
    case "files.changed":
      if (Array.isArray(d.paths)) {
        pushAttr(attrs, "sessionpipe.files.paths", d.paths);
        pushAttr(attrs, "sessionpipe.files.count", d.paths.length);
      }
      break;
    case "attention.needed":
      pushAttr(attrs, "sessionpipe.attention.id", d.attention_id);
      pushAttr(attrs, "sessionpipe.attention.kind", d.kind);
      pushAttr(attrs, "gen_ai.tool.name", d.tool);
      pushAttr(attrs, "sessionpipe.attention.message", d.message);
      pushAttr(attrs, "sessionpipe.subagent.id", d.agent_id);
      break;
    case "attention.cleared":
      pushAttr(attrs, "sessionpipe.attention.id", d.attention_id);
      pushAttr(attrs, "sessionpipe.attention.clearance", d.how);
      break;
    case "subagent.started":
    case "subagent.ended":
      pushAttr(attrs, "sessionpipe.subagent.id", d.agent_id);
      pushAttr(attrs, "sessionpipe.subagent.type", d.agent_type);
      pushAttr(attrs, "sessionpipe.subagent.background", d.background);
      break;
    case "context.compacted":
      pushAttr(attrs, "sessionpipe.compaction.trigger", d.trigger);
      break;
    case "limits.observed":
      pushAttr(attrs, "sessionpipe.limits.plan", d.plan);
      pushAttr(attrs, "sessionpipe.limits.account_id", d.account_id);
      if (Array.isArray(d.windows)) {
        for (const w of d.windows) {
          if (!w || typeof w !== "object") continue;
          const rec = w as Record<string, unknown>;
          if (typeof rec.id !== "string" || !rec.id) continue;
          pushDouble(attrs, `sessionpipe.limits.window.${rec.id}.used_percent`, rec.used_percent);
          pushAttr(attrs, `sessionpipe.limits.window.${rec.id}.resets_at`, rec.resets_at);
          pushAttr(attrs, `sessionpipe.limits.window.${rec.id}.window_minutes`, rec.window_minutes);
        }
      }
      break;
    case "delegation.started":
      pushAttr(attrs, "gen_ai.operation.name", "invoke_agent");
      pushAttr(attrs, "sessionpipe.delegation.ask_id", d.ask_id);
      pushAttr(attrs, "sessionpipe.delegation.via", d.via);
      pushAttr(attrs, "sessionpipe.delegation.harness", d.harness);
      pushAttr(attrs, "sessionpipe.delegation.to", d.to);
      pushAttr(attrs, "sessionpipe.delegation.text", d.text);
      break;
    case "delegation.ended":
      pushAttr(attrs, "gen_ai.operation.name", "invoke_agent");
      pushAttr(attrs, "sessionpipe.delegation.ask_id", d.ask_id);
      pushAttr(attrs, "sessionpipe.delegation.to", d.to);
      pushAttr(attrs, "sessionpipe.delegation.ok", d.ok);
      pushAttr(attrs, "sessionpipe.duration_ms", d.ms);
      if (typeof d.error === "string") pushAttr(attrs, "error.type", d.error);
      else if (d.ok === false) pushAttr(attrs, "error.type", "delegation_error");
      pushAttr(attrs, "sessionpipe.delegation.relayed", d.relayed);
      pushAttr(attrs, "sessionpipe.delegation.reply", d.reply);
      break;
    default:
      if (!KNOWN_TYPE_SET.has(p.type)) {
        for (const [k, v] of Object.entries(d)) pushAttr(attrs, `sessionpipe.data.${k}`, v);
      }
      break;
  }
  return attrs;
}

function severityOf(p: ReturnType<typeof eventParts>): { number: number; text: string } {
  const d = p.data;
  if (p.type === "session.heartbeat") return { number: 5, text: "DEBUG" };
  if (
    (p.type === "tool.ended" && d.ok === false) ||
    (p.type === "turn.ended" && d.reason === "error") ||
    (p.type === "attention.needed" && d.kind === "error") ||
    (p.type === "delegation.ended" && d.ok === false)
  )
    return { number: 17, text: "ERROR" };
  if (p.type === "attention.needed" || (p.type === "turn.ended" && d.reason === "interrupt"))
    return { number: 13, text: "WARN" };
  return { number: 9, text: "INFO" };
}

function logSummary(p: ReturnType<typeof eventParts>): string {
  const d = p.data;
  if (p.type === "tool.ended" && typeof d.tool === "string") {
    const dur = typeof d.ms === "number" ? ` (${d.ms}ms)` : "";
    return `tool.ended ${d.tool}${d.ok === false ? " failed" : ""}${dur}`;
  }
  if (p.type === "tool.started" && typeof d.tool === "string") return `tool.started ${d.tool}`;
  if (p.type === "turn.ended" && typeof d.reason === "string") {
    const dur = typeof d.ms === "number" ? ` (${d.ms}ms)` : "";
    return `turn.ended ${d.reason}${dur}`;
  }
  if (p.type === "turn.transcript" && typeof d.turn === "number") return `turn.transcript #${d.turn}`;
  if (p.type === "attention.needed" && typeof d.kind === "string")
    return `attention.needed ${d.kind}${typeof d.tool === "string" ? ` ${d.tool}` : ""}`;
  if (p.type === "delegation.ended") {
    const dur = typeof d.ms === "number" ? ` (${d.ms}ms)` : "";
    return `delegation.ended ${d.ok === false ? "failed" : "ok"}${dur}`;
  }
  return p.type;
}

function parseSessionRef(ref: unknown): { harness: string; id: string } | null {
  if (typeof ref !== "string") return null;
  const i = ref.indexOf(":");
  if (i <= 0 || i === ref.length - 1) return null;
  return { harness: ref.slice(0, i), id: ref.slice(i + 1) };
}

function spanLinks(p: ReturnType<typeof eventParts>): OtlpSpanLink[] {
  const links: OtlpSpanLink[] = [];
  const add = (harness: string, id: string, kind: string): void => {
    links.push({
      traceId: sessionTraceId(harness, id),
      spanId: sessionSpanId(harness, id),
      attributes: [{ key: "sessionpipe.link.kind", value: { stringValue: kind } }],
    });
  };
  if (p.type === "session.started" || p.type === "session.backfill") {
    if (typeof p.session.parent_id === "string" && p.session.parent_id)
      add(p.harnessName, p.session.parent_id, "parent");
    const del = parseSessionRef(p.session.delegated_by);
    if (del) add(del.harness, del.id, "delegated_by");
    const launched = parseSessionRef(p.session.launched_by);
    if (launched) add(launched.harness, launched.id, "launched_by");
  }
  if (p.type === "delegation.ended") {
    const to = parseSessionRef(p.data.to);
    if (to) add(to.harness, to.id, "delegation_target");
  }
  return links;
}

const START_EVENT_TYPES = new Set(["turn.started", "tool.started", "delegation.started"]);

function toSpan(e: Event, p: ReturnType<typeof eventParts>, nowMs: number): OtlpSpan {
  const h = p.harnessName;
  const s = p.sessionId;
  const d = p.data;
  const rootSpan = sessionSpanId(h, s);
  const endMsRaw = Date.parse(p.time);
  const endMs = Number.isFinite(endMsRaw) ? endMsRaw : nowMs;
  const durationMs = typeof d.ms === "number" && Number.isFinite(d.ms) && d.ms > 0 ? d.ms : 0;

  let startNano = msToUnixNano(endMs - durationMs);
  let endNano = msToUnixNano(endMs);
  let name = p.type;
  let kind = 1; // SPAN_KIND_INTERNAL
  // In traces-only (`includeAll`) mode, `*.started` events get their own unique spanId
  // derived from `event.id` so they never collide with the paired `*.ended` span's id.
  const spanId = START_EVENT_TYPES.has(p.type) ? hashHex(`sessionpipe.span:${p.id}`, 16) : eventSpanId(e);
  let parentSpanId: string | undefined = rootSpan;
  let status: { code: number; message?: string } = { code: 0 };

  switch (p.type) {
    case "session.started":
      name = `session.started ${h}`;
      parentSpanId = undefined;
      status = { code: 1 };
      break;
    case "session.backfill": {
      name = `session ${h}`;
      parentSpanId = undefined;
      const startMs = Date.parse(String(d.started_at));
      const lastMs = Date.parse(String(d.last_at));
      const sMs = Number.isFinite(startMs) ? startMs : endMs;
      const lMs = Number.isFinite(lastMs) ? Math.max(sMs, lastMs) : sMs;
      startNano = msToUnixNano(sMs);
      endNano = msToUnixNano(lMs);
      status = { code: 1 };
      break;
    }
    case "session.ended":
      name = `session.ended ${h}`;
      status = { code: 1 };
      break;
    case "turn.ended":
      name = `invoke_agent ${h}`;
      kind = 3; // SPAN_KIND_CLIENT
      if (d.reason === "error") status = { code: 2, message: typeof d.error === "string" ? d.error : "error" };
      else if (d.reason === "stop") status = { code: 1 };
      break;
    case "tool.ended":
      name = `execute_tool ${typeof d.tool === "string" ? d.tool : "tool"}`;
      if (typeof d.turn_id === "string") parentSpanId = turnSpanId(h, s, d.turn_id);
      status =
        d.ok === false ? { code: 2, message: typeof d.error === "string" ? d.error : "tool failed" } : { code: 1 };
      break;
    case "delegation.ended":
      name = "invoke_agent delegation";
      kind = 3; // SPAN_KIND_CLIENT
      status =
        d.ok === false
          ? { code: 2, message: typeof d.error === "string" ? d.error : "delegation failed" }
          : { code: 1 };
      break;
    case "attention.needed":
      name = `attention.needed ${typeof d.kind === "string" ? d.kind : "unknown"}`;
      if (d.kind === "error") status = { code: 2, message: typeof d.message === "string" ? d.message : "error" };
      break;
    case "attention.cleared":
      name = `attention.cleared ${typeof d.how === "string" ? d.how : "unknown"}`;
      status = { code: 1 };
      break;
    case "subagent.started":
    case "subagent.ended":
      name = typeof d.agent_type === "string" ? `${p.type} ${d.agent_type}` : p.type;
      status = { code: 1 };
      break;
    case "context.compacted":
      name = `context.compacted ${typeof d.trigger === "string" ? d.trigger : "unknown"}`;
      status = { code: 1 };
      break;
    default:
      break;
  }

  const links = spanLinks(p);
  return {
    traceId: sessionTraceId(h, s),
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    kind,
    startTimeUnixNano: startNano,
    endTimeUnixNano: endNano,
    attributes: eventAttributes(e, p),
    ...(links.length ? { links } : {}),
    status,
  };
}

/** Convert filtered sessionpipe events into an OTLP/HTTP JSON `ExportLogsServiceRequest`. */
export function toOtlpLogs(events: readonly Event[], opts: OtlpFormatOptions = {}): OtlpLogsRequest {
  const scope: OtlpScope = { name: "sessionpipe", version: opts.scopeVersion ?? "1" };
  const nowMs = (opts.now ?? Date.now)();
  const observed = msToUnixNano(nowMs);
  const groups = new Map<string, { resource: OtlpResource; logRecords: OtlpLogRecord[] }>();

  for (const e of events) {
    const p = eventParts(e);
    const key = resourceKey(p);
    let group = groups.get(key);
    if (!group) {
      group = { resource: resourceOf(e, p), logRecords: [] };
      groups.set(key, group);
    }
    const sev = severityOf(p);
    group.logRecords.push({
      timeUnixNano: isoToUnixNano(p.time, nowMs),
      observedTimeUnixNano: observed,
      severityNumber: sev.number,
      severityText: sev.text,
      body: { stringValue: logSummary(p) },
      attributes: eventAttributes(e, p),
      traceId: sessionTraceId(p.harnessName, p.sessionId),
      spanId: eventSpanId(e),
      eventName: `sessionpipe.${p.type}`,
    });
  }

  return {
    resourceLogs: [...groups.values()].map((g) => ({
      resource: g.resource,
      scopeLogs: [{ scope, logRecords: g.logRecords }],
    })),
  };
}

/** Convert filtered sessionpipe events into an OTLP/HTTP JSON `ExportTraceServiceRequest`. */
export function toOtlpTraces(events: readonly Event[], opts: OtlpFormatOptions = {}): OtlpTracesRequest {
  const scope: OtlpScope = { name: "sessionpipe", version: opts.scopeVersion ?? "1" };
  const nowMs = (opts.now ?? Date.now)();
  const groups = new Map<string, { resource: OtlpResource; spans: OtlpSpan[] }>();

  for (const e of events) {
    const p = eventParts(e);
    if (!opts.includeAll && !SPAN_TYPES.has(p.type)) continue;
    const key = resourceKey(p);
    let group = groups.get(key);
    if (!group) {
      group = { resource: resourceOf(e, p), spans: [] };
      groups.set(key, group);
    }
    group.spans.push(toSpan(e, p, nowMs));
  }

  return {
    resourceSpans: [...groups.values()].map((g) => ({
      resource: g.resource,
      scopeSpans: [{ scope, spans: g.spans }],
    })),
  };
}

/** Parse RFC 9110 §10.2.3 `Retry-After` (seconds or HTTP date), capped at 1 hour; defaults to 60 s. */
function parseRetryAfterMs(header: string | null, now: number): number {
  if (header === null || header.trim() === "") return 60_000;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, secs * 1000));
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, at - now)) : 60_000;
}

/** Read at most `maxBytes` of UTF-8 text from a fetch Response, cancelling any remainder. */
async function readBoundedText(r: Response, maxBytes: number): Promise<string> {
  if (!r.body) return (await r.text()).slice(0, maxBytes);
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = maxBytes - total;
      if (value.byteLength >= room) {
        chunks.push(value.subarray(0, room));
        await reader.cancel();
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

const ACTION_RANK: Record<NonNullable<DeliveryResult["action"]>, number> = {
  drop: 1,
  split: 2,
  retry: 3,
  "lower-tier": 3,
  pause: 4,
};

type PostSuccess = {
  ok: true;
  acknowledged: number;
  accepted: number;
  duplicates: 0;
  rejected: { id: string; reason: string }[];
  status: number;
};

type PostFailure = {
  ok: false;
  acknowledged: 0;
  status?: number;
  error: string;
  action: NonNullable<DeliveryResult["action"]>;
  retryAfterMs?: number;
};

type PostResult = PostSuccess | PostFailure;

function combineFailures(a: PostResult, b: PostResult): DeliveryResult {
  if (a.ok) return b;
  if (b.ok) return a;
  const chosen = ACTION_RANK[b.action] > ACTION_RANK[a.action] ? b : a;
  if (chosen.action === "retry" && (a.retryAfterMs !== undefined || b.retryAfterMs !== undefined)) {
    return { ...chosen, retryAfterMs: Math.max(a.retryAfterMs ?? 0, b.retryAfterMs ?? 0) };
  }
  return chosen;
}

export class OtlpSink implements Sink {
  readonly name: string;
  readonly pii: boolean;
  readonly endpoint: OtlpEndpoint;
  private readonly scopeVersion: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly cfg: SinkConfig,
    readonly tier: Tier,
    opts: OtlpSinkOptions = {},
  ) {
    const ep = parseOtlpUrl(cfg.url);
    if (!ep) throw new Error(`invalid OTLP URL: ${redactUrlCredentials(cfg.url)}`);
    this.endpoint = ep;
    this.name = cfg.name;
    this.pii = !!cfg.pii;
    this.scopeVersion = opts.scopeVersion ?? "1";
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.cfg.headers) {
      for (const [k, v] of Object.entries(this.cfg.headers)) {
        const key = k.toLowerCase();
        if (
          typeof v !== "string" ||
          FORBIDDEN_OTLP_HEADERS.has(key) ||
          !HEADER_NAME_RE.test(key) ||
          !HEADER_VALUE_RE.test(v)
        )
          continue;
        headers[key] = v;
      }
    }
    if (this.cfg.token && !headers.authorization) headers.authorization = `Bearer ${this.cfg.token}`;
    // Always enforce OTLP/HTTP JSON content-type after user headers.
    headers["content-type"] = "application/json";
    return headers;
  }

  private async post(url: string, body: string, count: number): Promise<PostResult> {
    const headers = this.buildHeaders();
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const r = await this.fetchFn(url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: ctl.signal,
      });
      if (r.status >= 300 && r.status < 400) {
        try {
          await r.body?.cancel();
        } catch {}
        return {
          ok: false,
          acknowledged: 0,
          status: r.status,
          error: `unexpected redirect (HTTP ${r.status}); redirects are not followed`,
          action: "pause",
        };
      }
      const text = await readBoundedText(r, MAX_RESPONSE_BYTES);
      let j: Record<string, unknown> = {};
      try {
        const parsed: unknown = text ? JSON.parse(text) : null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) j = parsed as Record<string, unknown>;
      } catch {}
      if (r.status === 200 || r.status === 202) {
        const ps =
          j.partialSuccess && typeof j.partialSuccess === "object" && !Array.isArray(j.partialSuccess)
            ? (j.partialSuccess as Record<string, unknown>)
            : undefined;
        const rejectedCount = Number(ps?.rejectedLogRecords ?? ps?.rejectedSpans ?? 0) || 0;
        const accepted = Math.max(0, count - rejectedCount);
        const rejected =
          rejectedCount > 0
            ? [
                {
                  id: "otlp",
                  reason:
                    typeof ps?.errorMessage === "string" && ps.errorMessage
                      ? ps.errorMessage
                      : `${rejectedCount} rejected`,
                },
              ]
            : [];
        return { ok: true, acknowledged: count, accepted, duplicates: 0, rejected, status: r.status };
      }
      const err = typeof j.message === "string" ? j.message : text.slice(0, 200);
      if (r.status === 400) return { ok: false, acknowledged: 0, status: 400, error: err, action: "drop" };
      if (r.status === 401) return { ok: false, acknowledged: 0, status: 401, error: err, action: "pause" };
      if (r.status === 413) return { ok: false, acknowledged: 0, status: 413, error: err, action: "split" };
      if (r.status === 429)
        return {
          ok: false,
          acknowledged: 0,
          status: 429,
          error: err,
          action: "retry",
          retryAfterMs: parseRetryAfterMs(r.headers.get("retry-after"), this.now()),
        };
      return { ok: false, acknowledged: 0, status: r.status, error: err, action: "retry" };
    } catch (e) {
      return { ok: false, acknowledged: 0, error: String((e as Error).message ?? e), action: "retry" };
    } finally {
      clearTimeout(t);
    }
  }

  async send(events: Event[]): Promise<DeliveryResult> {
    if (!events.length) return { ok: true, acknowledged: 0, accepted: 0, duplicates: 0, rejected: [] };
    const formatOpts: OtlpFormatOptions = { scopeVersion: this.scopeVersion, now: this.now };

    let logsBody: string | null = null;
    let tracesBody: string | null = null;
    let spanCount = 0;
    try {
      if (this.endpoint.signal === "logs") {
        logsBody = JSON.stringify(toOtlpLogs(events, formatOpts));
      } else if (this.endpoint.signal === "traces") {
        tracesBody = JSON.stringify(toOtlpTraces(events, { ...formatOpts, includeAll: true }));
        spanCount = events.length;
      } else {
        logsBody = JSON.stringify(toOtlpLogs(events, formatOpts));
        const tracesPayload = toOtlpTraces(events, { ...formatOpts, includeAll: false });
        if (tracesPayload.resourceSpans.length) {
          spanCount = tracesPayload.resourceSpans.reduce(
            (n, rs) => n + rs.scopeSpans.reduce((m, ss) => m + ss.spans.length, 0),
            0,
          );
          tracesBody = JSON.stringify(tracesPayload);
        }
      }
    } catch (e) {
      return { ok: false, acknowledged: 0, error: String((e as Error).message ?? e), action: "drop" };
    }

    if (logsBody && !tracesBody) return this.post(this.endpoint.logsUrl, logsBody, events.length);
    if (tracesBody && !logsBody) return this.post(this.endpoint.tracesUrl, tracesBody, spanCount);

    const [logsRes, tracesRes] = await Promise.all([
      this.post(this.endpoint.logsUrl, logsBody as string, events.length),
      this.post(this.endpoint.tracesUrl, tracesBody as string, spanCount),
    ]);
    if (logsRes.ok && tracesRes.ok) {
      return {
        ok: true,
        acknowledged: events.length,
        accepted: logsRes.accepted as number,
        duplicates: 0,
        rejected: [
          ...(logsRes.rejected as { id: string; reason: string }[]),
          ...(tracesRes.rejected as { id: string; reason: string }[]),
        ],
        status: logsRes.status as number,
      };
    }
    if (logsRes.ok && UNSUPPORTED_SIGNAL.has(tracesRes.status ?? 0)) {
      return {
        ok: true,
        acknowledged: events.length,
        accepted: logsRes.accepted as number,
        duplicates: 0,
        rejected: [
          ...(logsRes.rejected as { id: string; reason: string }[]),
          { id: "otlp:traces", reason: `traces unsupported (HTTP ${tracesRes.status})` },
        ],
        status: logsRes.status as number,
      };
    }
    if (tracesRes.ok && UNSUPPORTED_SIGNAL.has(logsRes.status ?? 0)) {
      return {
        ok: true,
        acknowledged: events.length,
        accepted: tracesRes.accepted as number,
        duplicates: 0,
        rejected: [
          ...(tracesRes.rejected as { id: string; reason: string }[]),
          { id: "otlp:logs", reason: `logs unsupported (HTTP ${logsRes.status})` },
        ],
        status: tracesRes.status as number,
      };
    }
    return combineFailures(logsRes, tracesRes);
  }
}
