// SPDX-License-Identifier: Apache-2.0
// OTLP/HTTP JSON sink (spec/OTLP.md): maps ALREADY FILTERED sessionpipe events to
// OpenTelemetry Protocol (OTLP) v1/logs and v1/traces JSON payloads using GenAI
// semantic conventions (`gen_ai.*`) and `sessionpipe.*` attributes. Zero runtime
// dependencies: built on node:crypto and global fetch.
import { createHash } from "node:crypto";
import type { SinkConfig } from "../config.js";
import { shortId } from "../short-id.js";
import type { Event, Tier } from "../types.js";
import type { DeliveryResult, Sink } from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;

export type OtlpSignal = "both" | "logs" | "traces";

export interface OtlpEndpoint {
  /** HTTP(S) target URL without the `otlp:` / `otlp+` scheme prefix. */
  url: string;
  /** Hostname (and optional port), used for default sink naming. */
  host: string;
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

/** Parse `otlp:http(s)://…` or `otlp+http(s)://…` into resolved OTLP/HTTP endpoints. */
export function parseOtlpUrl(raw: string): OtlpEndpoint | null {
  if (!/^otlp[:+]https?:\/\//i.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.slice(5));
  } catch {
    return null;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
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
      signal: "traces",
      logsUrl: withPath(`${cleanPath.slice(0, -10)}/v1/logs`),
      tracesUrl,
    };
  }
  return {
    url: parsed.href.replace(/\/$/, ""),
    host: parsed.host,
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

/** Deterministic 8-byte (16-hex) span ID for an event, correlating logs and spans. */
export function eventSpanId(event: Event): string {
  const h = event.harness.name;
  const s = event.session.id;
  if (event.type === "session.started" || event.type === "session.backfill") return sessionSpanId(h, s);
  if ((event.type === "turn.started" || event.type === "turn.ended") && typeof event.data.turn_id === "string")
    return turnSpanId(h, s, event.data.turn_id);
  if ((event.type === "tool.started" || event.type === "tool.ended") && typeof event.data.call_id === "string")
    return toolSpanId(h, s, event.data.call_id);
  if (
    (event.type === "delegation.started" || event.type === "delegation.ended") &&
    typeof event.data.ask_id === "string"
  )
    return delegationSpanId(h, s, event.data.ask_id);
  return hashHex(`sessionpipe.span:${event.id}`, 16);
}

/** Epoch milliseconds as a decimal nanosecond string (OTLP JSON fixed64 rule). */
export const msToUnixNano = (ms: number): string => (BigInt(Math.trunc(ms)) * 1_000_000n).toString();

/** RFC 3339 timestamp as a decimal nanosecond string (falling back to `fallbackMs` if unparseable). */
export function isoToUnixNano(iso: string, fallbackMs = 0): string {
  const ms = Date.parse(iso);
  return msToUnixNano(Number.isFinite(ms) ? ms : fallbackMs);
}

function toAnyValue(value: unknown): OtlpAnyValue {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value))
    return { arrayValue: { values: value.filter((v) => v !== undefined && v !== null).map(toAnyValue) } };
  return { stringValue: JSON.stringify(value) };
}

function pushAttr(out: OtlpKeyValue[], key: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value === "number" && !Number.isFinite(value)) return;
  out.push({ key, value: toAnyValue(value) });
}

function pushStringified(out: OtlpKeyValue[], key: string, value: unknown): void {
  if (value === undefined || value === null) return;
  out.push({ key, value: { stringValue: typeof value === "string" ? value : JSON.stringify(value) } });
}

const KNOWN_TYPES = new Set([
  "session.started",
  "session.heartbeat",
  "session.ended",
  "session.backfill",
  "session.forgotten",
  "turn.started",
  "turn.ended",
  "turn.transcript",
  "turn.progress",
  "tool.started",
  "tool.ended",
  "files.changed",
  "attention.needed",
  "attention.cleared",
  "subagent.started",
  "subagent.ended",
  "context.compacted",
  "limits.observed",
  "delegation.started",
  "delegation.ended",
]);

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

function resourceKey(e: Event): string {
  return `${e.harness.name}\0${e.harness.version ?? ""}\0${e.session.machine ?? ""}`;
}

function resourceOf(e: Event): OtlpResource {
  const attributes: OtlpKeyValue[] = [];
  pushAttr(attributes, "service.name", "sessionpipe");
  pushAttr(attributes, "gen_ai.agent.name", e.harness.name);
  pushAttr(attributes, "sessionpipe.protocol.version", e.protocol);
  pushAttr(attributes, "sessionpipe.harness.name", e.harness.name);
  pushAttr(attributes, "sessionpipe.harness.version", e.harness.version);
  pushAttr(attributes, "host.name", e.session.machine);
  return { attributes };
}

function eventAttributes(e: Event): OtlpKeyValue[] {
  const attrs: OtlpKeyValue[] = [];
  const s = e.session;
  const d = e.data;

  // GenAI & VCS semantic conventions (facts only; omitted when absent after tier/PII filtering)
  pushAttr(attrs, "gen_ai.conversation.id", s.id);
  pushAttr(attrs, "gen_ai.request.model", s.model);
  pushAttr(attrs, "vcs.repository.url.full", s.repo);
  pushAttr(attrs, "vcs.ref.head.name", s.branch);

  // sessionpipe envelope & session attributes
  pushAttr(attrs, "sessionpipe.event.id", e.id);
  pushAttr(attrs, "sessionpipe.event.type", e.type);
  pushAttr(attrs, "sessionpipe.event.tier", e.tier);
  pushAttr(attrs, "sessionpipe.harness.event", e.harness.event);
  pushAttr(attrs, "sessionpipe.session.id", s.id);
  pushAttr(attrs, "sessionpipe.session.short_id", shortId(e.harness.name, s.id));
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
  pushAttr(attrs, "sessionpipe.privacy.pii", e.privacy.pii);
  if (e.privacy.rulesets.length) pushAttr(attrs, "sessionpipe.privacy.rulesets", e.privacy.rulesets);

  // Per-type attributes
  switch (e.type) {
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
          pushAttr(attrs, `sessionpipe.limits.window.${rec.id}.used_percent`, rec.used_percent);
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
      if (!KNOWN_TYPES.has(e.type)) {
        for (const [k, v] of Object.entries(d)) pushAttr(attrs, `sessionpipe.data.${k}`, v);
      }
      break;
  }
  return attrs;
}

function severityOf(e: Event): { number: number; text: string } {
  if (e.type === "session.heartbeat") return { number: 5, text: "DEBUG" };
  if (
    (e.type === "tool.ended" && e.data.ok === false) ||
    (e.type === "turn.ended" && e.data.reason === "error") ||
    (e.type === "attention.needed" && e.data.kind === "error") ||
    (e.type === "delegation.ended" && e.data.ok === false)
  )
    return { number: 17, text: "ERROR" };
  if (e.type === "attention.needed" || (e.type === "turn.ended" && e.data.reason === "interrupt"))
    return { number: 13, text: "WARN" };
  return { number: 9, text: "INFO" };
}

function logSummary(e: Event): string {
  const d = e.data;
  if (e.type === "tool.ended" && typeof d.tool === "string") {
    const dur = typeof d.ms === "number" ? ` (${d.ms}ms)` : "";
    return `tool.ended ${d.tool}${d.ok === false ? " failed" : ""}${dur}`;
  }
  if (e.type === "tool.started" && typeof d.tool === "string") return `tool.started ${d.tool}`;
  if (e.type === "turn.ended" && typeof d.reason === "string") {
    const dur = typeof d.ms === "number" ? ` (${d.ms}ms)` : "";
    return `turn.ended ${d.reason}${dur}`;
  }
  if (e.type === "turn.transcript" && typeof d.turn === "number") return `turn.transcript #${d.turn}`;
  if (e.type === "attention.needed" && typeof d.kind === "string")
    return `attention.needed ${d.kind}${typeof d.tool === "string" ? ` ${d.tool}` : ""}`;
  if (e.type === "delegation.ended") {
    const dur = typeof d.ms === "number" ? ` (${d.ms}ms)` : "";
    return `delegation.ended ${d.ok === false ? "failed" : "ok"}${dur}`;
  }
  return e.type;
}

function parseSessionRef(ref: unknown): { harness: string; id: string } | null {
  if (typeof ref !== "string") return null;
  const i = ref.indexOf(":");
  if (i <= 0 || i === ref.length - 1) return null;
  return { harness: ref.slice(0, i), id: ref.slice(i + 1) };
}

function spanLinks(e: Event): OtlpSpanLink[] {
  const links: OtlpSpanLink[] = [];
  const add = (harness: string, id: string, kind: string): void => {
    links.push({
      traceId: sessionTraceId(harness, id),
      spanId: sessionSpanId(harness, id),
      attributes: [{ key: "sessionpipe.link.kind", value: { stringValue: kind } }],
    });
  };
  if (e.type === "session.started" || e.type === "session.backfill") {
    if (typeof e.session.parent_id === "string" && e.session.parent_id)
      add(e.harness.name, e.session.parent_id, "parent");
    const del = parseSessionRef(e.session.delegated_by);
    if (del) add(del.harness, del.id, "delegated_by");
    const launched = parseSessionRef(e.session.launched_by);
    if (launched) add(launched.harness, launched.id, "launched_by");
  }
  if (e.type === "delegation.ended") {
    const to = parseSessionRef(e.data.to);
    if (to) add(to.harness, to.id, "delegation_target");
  }
  return links;
}

function toSpan(e: Event, nowMs: number): OtlpSpan {
  const h = e.harness.name;
  const s = e.session.id;
  const rootSpan = sessionSpanId(h, s);
  const endMsRaw = Date.parse(e.time);
  const endMs = Number.isFinite(endMsRaw) ? endMsRaw : nowMs;
  const durationMs = typeof e.data.ms === "number" && Number.isFinite(e.data.ms) && e.data.ms > 0 ? e.data.ms : 0;

  let startNano = msToUnixNano(endMs - durationMs);
  let endNano = msToUnixNano(endMs);
  let name = e.type;
  let kind = 1; // SPAN_KIND_INTERNAL
  let parentSpanId: string | undefined = rootSpan;
  let status: { code: number; message?: string } = { code: 0 };

  switch (e.type) {
    case "session.started":
      name = `session.started ${h}`;
      parentSpanId = undefined;
      status = { code: 1 };
      break;
    case "session.backfill": {
      name = `session ${h}`;
      parentSpanId = undefined;
      const startMs = Date.parse(String(e.data.started_at));
      const lastMs = Date.parse(String(e.data.last_at));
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
      if (e.data.reason === "error")
        status = { code: 2, message: typeof e.data.error === "string" ? e.data.error : "error" };
      else if (e.data.reason === "stop") status = { code: 1 };
      break;
    case "tool.ended":
      name = `execute_tool ${typeof e.data.tool === "string" ? e.data.tool : "tool"}`;
      if (typeof e.data.turn_id === "string") parentSpanId = turnSpanId(h, s, e.data.turn_id);
      status =
        e.data.ok === false
          ? { code: 2, message: typeof e.data.error === "string" ? e.data.error : "tool failed" }
          : { code: 1 };
      break;
    case "delegation.ended":
      name = "invoke_agent delegation";
      kind = 3; // SPAN_KIND_CLIENT
      status =
        e.data.ok === false
          ? { code: 2, message: typeof e.data.error === "string" ? e.data.error : "delegation failed" }
          : { code: 1 };
      break;
    case "attention.needed":
      name = `attention.needed ${typeof e.data.kind === "string" ? e.data.kind : "unknown"}`;
      if (e.data.kind === "error")
        status = { code: 2, message: typeof e.data.message === "string" ? e.data.message : "error" };
      break;
    case "attention.cleared":
      name = `attention.cleared ${typeof e.data.how === "string" ? e.data.how : "unknown"}`;
      status = { code: 1 };
      break;
    case "subagent.started":
    case "subagent.ended":
      name = typeof e.data.agent_type === "string" ? `${e.type} ${e.data.agent_type}` : e.type;
      status = { code: 1 };
      break;
    case "context.compacted":
      name = `context.compacted ${typeof e.data.trigger === "string" ? e.data.trigger : "unknown"}`;
      status = { code: 1 };
      break;
    default:
      break;
  }

  const links = spanLinks(e);
  return {
    traceId: sessionTraceId(h, s),
    spanId: eventSpanId(e),
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    kind,
    startTimeUnixNano: startNano,
    endTimeUnixNano: endNano,
    attributes: eventAttributes(e),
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
    const key = resourceKey(e);
    let group = groups.get(key);
    if (!group) {
      group = { resource: resourceOf(e), logRecords: [] };
      groups.set(key, group);
    }
    const sev = severityOf(e);
    group.logRecords.push({
      timeUnixNano: isoToUnixNano(e.time, nowMs),
      observedTimeUnixNano: observed,
      severityNumber: sev.number,
      severityText: sev.text,
      body: { stringValue: logSummary(e) },
      attributes: eventAttributes(e),
      traceId: sessionTraceId(e.harness.name, e.session.id),
      spanId: eventSpanId(e),
      eventName: `sessionpipe.${e.type}`,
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
    if (!opts.includeAll && !SPAN_TYPES.has(e.type)) continue;
    const key = resourceKey(e);
    let group = groups.get(key);
    if (!group) {
      group = { resource: resourceOf(e), spans: [] };
      groups.set(key, group);
    }
    group.spans.push(toSpan(e, nowMs));
  }

  return {
    resourceSpans: [...groups.values()].map((g) => ({
      resource: g.resource,
      scopeSpans: [{ scope, spans: g.spans }],
    })),
  };
}

/** Parse RFC 9110 §10.2.3 `Retry-After` (seconds or HTTP date); defaults to 60 s. */
function parseRetryAfterMs(header: string | null, now = Date.now()): number {
  if (header === null || header.trim() === "") return 60_000;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(0, secs) * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - now) : 60_000;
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
    if (!ep) throw new Error(`invalid OTLP URL: ${cfg.url}`);
    this.endpoint = ep;
    this.name = cfg.name;
    this.pii = !!cfg.pii;
    this.scopeVersion = opts.scopeVersion ?? "1";
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.cfg.headers) {
      for (const [k, v] of Object.entries(this.cfg.headers)) headers[k.toLowerCase()] = v;
    }
    if (this.cfg.token && !headers.authorization) headers.authorization = `Bearer ${this.cfg.token}`;
    return headers;
  }

  private async post(
    url: string,
    payload: unknown,
    count: number,
  ): Promise<
    | {
        ok: true;
        acknowledged: number;
        accepted: number;
        duplicates: 0;
        rejected: { id: string; reason: string }[];
        status: number;
      }
    | DeliveryResult
  > {
    const body = JSON.stringify(payload);
    const headers = this.buildHeaders();
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const r = await this.fetchFn(url, { method: "POST", headers, body, signal: ctl.signal });
      const text = await r.text();
      let j: Record<string, unknown> = {};
      try {
        j = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {}
      if (r.status === 200 || r.status === 202) {
        const ps = j.partialSuccess as Record<string, unknown> | undefined;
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

    if (this.endpoint.signal === "logs") {
      return this.post(this.endpoint.logsUrl, toOtlpLogs(events, formatOpts), events.length);
    }
    if (this.endpoint.signal === "traces") {
      return this.post(
        this.endpoint.tracesUrl,
        toOtlpTraces(events, { ...formatOpts, includeAll: true }),
        events.length,
      );
    }

    const logsPayload = toOtlpLogs(events, formatOpts);
    const tracesPayload = toOtlpTraces(events, { ...formatOpts, includeAll: false });
    if (!tracesPayload.resourceSpans.length) {
      return this.post(this.endpoint.logsUrl, logsPayload, events.length);
    }

    const spanCount = tracesPayload.resourceSpans.reduce(
      (n, rs) => n + rs.scopeSpans.reduce((m, ss) => m + ss.spans.length, 0),
      0,
    );
    const [logsRes, tracesRes] = await Promise.all([
      this.post(this.endpoint.logsUrl, logsPayload, events.length),
      this.post(this.endpoint.tracesUrl, tracesPayload, spanCount),
    ]);
    if (!logsRes.ok) return logsRes;
    if (!tracesRes.ok) return tracesRes;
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
}
