// SPDX-License-Identifier: Apache-2.0
// Unit, conformance-fixture, security, and local mock collector tests for the OTLP/HTTP JSON sink (spec/OTLP.md).
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { filterEvent } from "../src/privacy/filter.js";
import {
  eventSpanId,
  hasOtlpCredentials,
  isLoopbackHost,
  isOtlpUrl,
  isoToUnixNano,
  MAX_RESPONSE_BYTES,
  MAX_RETRY_AFTER_MS,
  msToUnixNano,
  type OtlpKeyValue,
  OtlpSink,
  type OtlpTracesRequest,
  parseOtlpHeader,
  parseOtlpUrl,
  redactUrlCredentials,
  sessionSpanId,
  sessionTraceId,
  toOtlpLogs,
  toOtlpTraces,
} from "../src/sinks/otlp.js";
import type { Event } from "../src/types.js";

const BASE_TIME = "2026-10-16T12:00:05.000Z";
const NOW_MS = Date.parse("2026-10-16T12:00:06.000Z");

const mk = (type: string, data: Record<string, unknown> = {}, overrides: Partial<Event> = {}): Event => ({
  protocol: 1,
  id: "01K6ABCXYZ0123456789ABCDEF",
  type,
  time: BASE_TIME,
  tier: 3,
  harness: { name: "claude-code", version: "2.1.0", event: "PostToolUse" },
  session: {
    id: "8c132906-8c3f-4814-870a-afc3d05e1d2e",
    seq: 1,
    machine: "dev-mac",
    cwd: "~/project",
    repo: "github.com/org/repo",
    branch: "main",
    model: "claude-sonnet-4-6",
    title: "OTLP export",
    title_source: "harness",
    url: "https://claude.ai/code/session_1",
    account_id: "acct_123",
    attended: true,
    effort: "high",
    parent_id: null,
  },
  privacy: { rulesets: ["secrets@1"], pii: false },
  data,
  ...overrides,
});

const attrMap = (attrs: OtlpKeyValue[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const { key, value } of attrs) {
    if ("stringValue" in value) out[key] = value.stringValue;
    else if ("boolValue" in value) out[key] = value.boolValue;
    else if ("intValue" in value) out[key] = value.intValue;
    else if ("doubleValue" in value) out[key] = value.doubleValue;
    else if ("arrayValue" in value)
      out[key] = value.arrayValue.values.map((v) =>
        "stringValue" in v
          ? v.stringValue
          : "intValue" in v
            ? v.intValue
            : "doubleValue" in v
              ? v.doubleValue
              : "boolValue" in v
                ? v.boolValue
                : v,
      );
  }
  return out;
};

describe("conformance/otlp-mapping.json fixture", () => {
  it("matches every vector in conformance/otlp-mapping.json", () => {
    const fixturePath = fileURLToPath(new URL("../../../conformance/otlp-mapping.json", import.meta.url));
    const fx = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      ids: {
        harness: string;
        session_id: string;
        trace_id: string;
        session_span_id: string;
        turn_id: string;
        turn_span_id: string;
        call_id: string;
        tool_span_id: string;
      };
      cases: {
        name: string;
        event: Event;
        expect: {
          traceId: string;
          spanId?: string;
          parentSpanId?: string | null;
          spanName?: string;
          spanKind?: number;
          startTimeUnixNano?: string;
          endTimeUnixNano?: string;
          timeUnixNano?: string;
          severityNumber: number;
          severityText: string;
          eventName: string;
          attributes?: Record<string, unknown>;
        };
      }[];
    };

    expect(sessionTraceId(fx.ids.harness, fx.ids.session_id)).toBe(fx.ids.trace_id);
    expect(sessionSpanId(fx.ids.harness, fx.ids.session_id)).toBe(fx.ids.session_span_id);

    for (const c of fx.cases) {
      const logs = toOtlpLogs([c.event], { now: () => NOW_MS });
      const rec = logs.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!;
      expect(rec.traceId).toBe(c.expect.traceId);
      expect(rec.severityNumber).toBe(c.expect.severityNumber);
      expect(rec.severityText).toBe(c.expect.severityText);
      expect(rec.eventName).toBe(c.expect.eventName);
      if (c.expect.timeUnixNano) expect(rec.timeUnixNano).toBe(c.expect.timeUnixNano);
      if (c.expect.attributes) {
        const rawAttrs = Object.fromEntries(rec.attributes.map((a) => [a.key, a.value]));
        for (const [k, v] of Object.entries(c.expect.attributes)) expect(rawAttrs[k]).toEqual(v);
      }
      if (c.expect.spanName) {
        const traces = toOtlpTraces([c.event], { now: () => NOW_MS });
        const span = traces.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
        expect(span.traceId).toBe(c.expect.traceId);
        expect(span.spanId).toBe(c.expect.spanId);
        expect(span.parentSpanId ?? null).toBe(c.expect.parentSpanId ?? null);
        expect(span.name).toBe(c.expect.spanName);
        expect(span.kind).toBe(c.expect.spanKind);
        if (c.expect.startTimeUnixNano) expect(span.startTimeUnixNano).toBe(c.expect.startTimeUnixNano);
        if (c.expect.endTimeUnixNano) expect(span.endTimeUnixNano).toBe(c.expect.endTimeUnixNano);
      }
    }
  });
});

describe("parseOtlpUrl / isOtlpUrl / credentials / loopback / header validation", () => {
  it("parses otlp: and otlp+ schemes (case-insensitive) with base URLs, prefixes, and explicit signals", () => {
    expect(parseOtlpUrl("otlp:http://localhost:4318")).toEqual({
      url: "http://localhost:4318",
      host: "localhost:4318",
      hostname: "localhost",
      isCleartext: true,
      signal: "both",
      logsUrl: "http://localhost:4318/v1/logs",
      tracesUrl: "http://localhost:4318/v1/traces",
    });
    expect(parseOtlpUrl("OTLP+HTTPS://otlp.grafana.net/otlp/")).toEqual({
      url: "https://otlp.grafana.net/otlp",
      host: "otlp.grafana.net",
      hostname: "otlp.grafana.net",
      isCleartext: false,
      signal: "both",
      logsUrl: "https://otlp.grafana.net/otlp/v1/logs",
      tracesUrl: "https://otlp.grafana.net/otlp/v1/traces",
    });
    expect(parseOtlpUrl("otlp:https://api.honeycomb.io/v1/logs")).toEqual({
      url: "https://api.honeycomb.io/v1/logs",
      host: "api.honeycomb.io",
      hostname: "api.honeycomb.io",
      isCleartext: false,
      signal: "logs",
      logsUrl: "https://api.honeycomb.io/v1/logs",
      tracesUrl: "https://api.honeycomb.io/v1/traces",
    });
    expect(parseOtlpUrl("otlp+http://127.0.0.1:4318/custom/v1/traces/")).toEqual({
      url: "http://127.0.0.1:4318/custom/v1/traces",
      host: "127.0.0.1:4318",
      hostname: "127.0.0.1",
      isCleartext: true,
      signal: "traces",
      logsUrl: "http://127.0.0.1:4318/custom/v1/logs",
      tracesUrl: "http://127.0.0.1:4318/custom/v1/traces",
    });
    expect(isOtlpUrl("otlp:https://collector.example")).toBe(true);
    expect(isOtlpUrl("otlp+https://collector.example")).toBe(true);
  });

  it("rejects non-OTLP, malformed, and embedded-credential URLs, and redacts credentials safely", () => {
    for (const bad of [
      "https://collector.example",
      "file:/tmp/out.jsonl",
      "stdout",
      "otlp:ftp://collector.example",
      "otlp:not-a-url",
      "otlp:http://[::1",
      "otlp+https://bad host",
      "otlp:https://user:secret@collector.example",
      "otlp+https://user@collector.example",
    ]) {
      expect(parseOtlpUrl(bad)).toBeNull();
      expect(isOtlpUrl(bad)).toBe(false);
    }

    expect(hasOtlpCredentials("otlp:https://user:pass@collector.example")).toBe(true);
    expect(hasOtlpCredentials("otlp+https://:pass@collector.example")).toBe(true);
    expect(hasOtlpCredentials("otlp:https://collector.example")).toBe(false);
    expect(hasOtlpCredentials("https://user:pass@collector.example")).toBe(false);
    expect(hasOtlpCredentials("otlp:http://[::1")).toBe(false);

    expect(redactUrlCredentials("otlp:https://user:pass@collector.example/otlp")).toBe(
      "otlp:https://collector.example/otlp",
    );
    expect(redactUrlCredentials("https://user:pass@rx.example")).toBe("https://rx.example");
    expect(redactUrlCredentials("otlp:https://collector.example")).toBe("otlp:https://collector.example");
    expect(redactUrlCredentials("stdout")).toBe("stdout");
    expect(redactUrlCredentials("otlp:http://[::1")).toBe("otlp:http://[::1");

    expect(() => new OtlpSink({ name: "bad", url: "otlp:https://u:supersecret@x.example", tier: 0 }, 0)).toThrow(
      "invalid OTLP URL: otlp:https://x.example",
    );

    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("otlp.example.com")).toBe(false);
  });

  it("validates OTLP headers without ever echoing values and blocks forbidden headers", () => {
    expect(parseOtlpHeader("X-Honeycomb-Team: hc_key_123")).toEqual({
      ok: true,
      name: "x-honeycomb-team",
      value: "hc_key_123",
    });
    expect(parseOtlpHeader("Authorization=Basic dXNlcjpwYXNz")).toEqual({
      ok: true,
      name: "authorization",
      value: "Basic dXNlcjpwYXNz",
    });

    const badFormat = parseOtlpHeader("raw_secret_without_separator");
    expect(badFormat.ok).toBe(false);
    expect((badFormat as { error: string }).error).not.toContain("raw_secret_without_separator");

    for (const forbidden of ["Content-Type", "content-length", "Host", "Transfer-Encoding", "Connection"]) {
      const r = parseOtlpHeader(`${forbidden}: evil`);
      expect(r).toEqual({ ok: false, error: `--header cannot override ${forbidden.toLowerCase()}` });
    }

    const crlf = parseOtlpHeader("x-api-key: secret\r\nX-Injected: yes");
    expect(crlf.ok).toBe(false);
    expect((crlf as { error: string }).error).toContain("x-api-key");
    expect((crlf as { error: string }).error).not.toContain("secret");

    // CR/LF around `:` or `=` must be rejected rather than stripped as OWS
    expect(parseOtlpHeader("x-api-key\n: secret").ok).toBe(false);
    expect(parseOtlpHeader("x-api-key:\nsecret").ok).toBe(false);

    const nonAscii = parseOtlpHeader("x-api-key: clé_secrète");
    expect(nonAscii.ok).toBe(false);
    expect((nonAscii as { error: string }).error).not.toContain("secrète");
  });
});

describe("deterministic IDs and non-negative fixed64 timestamps", () => {
  it("produces valid OTLP hex trace/span IDs and clamps negative/non-finite timestamps to 0", () => {
    const tid = sessionTraceId("claude-code", "sess-1");
    const sid = sessionSpanId("claude-code", "sess-1");
    expect(tid).toMatch(/^[0-9a-f]{32}$/);
    expect(sid).toMatch(/^[0-9a-f]{16}$/);
    expect(tid).toBe(sessionTraceId("claude-code", "sess-1"));
    expect(tid).not.toBe(sessionTraceId("codex", "sess-1"));

    expect(eventSpanId(mk("session.started", { source: "startup" }))).toBe(
      sessionSpanId("claude-code", "8c132906-8c3f-4814-870a-afc3d05e1d2e"),
    );
    expect(eventSpanId(mk("turn.started", { turn_id: "t1" }))).toBe(
      eventSpanId(mk("turn.ended", { turn_id: "t1", reason: "stop" })),
    );
    expect(eventSpanId(mk("tool.started", { tool: "Bash", call_id: "c1" }))).toBe(
      eventSpanId(mk("tool.ended", { tool: "Bash", call_id: "c1", ok: true })),
    );
    expect(eventSpanId(mk("delegation.started", { ask_id: "a1", via: "ask", harness: "codex" }))).toBe(
      eventSpanId(mk("delegation.ended", { ask_id: "a1", ok: true, ms: 100 })),
    );
    expect(eventSpanId(mk("session.heartbeat"))).toMatch(/^[0-9a-f]{16}$/);

    expect(msToUnixNano(1_700_000_000_123)).toBe("1700000000123000000");
    expect(msToUnixNano(-5000)).toBe("0");
    expect(msToUnixNano(Number.NaN)).toBe("0");
    expect(isoToUnixNano("1960-01-01T00:00:00.000Z")).toBe("0");
    expect(isoToUnixNano("2026-10-16T12:00:05.000Z")).toBe(msToUnixNano(Date.parse("2026-10-16T12:00:05.000Z")));
    expect(isoToUnixNano("not-a-date", 500)).toBe("500000000");
    expect(isoToUnixNano("not-a-date")).toBe("0");
  });
});

describe("toOtlpLogs and toOtlpTraces event mapping & Proto3 JSON correctness", () => {
  it("maps every known event type, native/unknown types, Proto3 numbers, unique spans in includeAll, and links", () => {
    const events: Event[] = [
      mk(
        "session.started",
        { source: "startup" },
        {
          id: "01K6ABCXYZ0123456789ABCD01",
          session: {
            id: "child-1",
            seq: 0,
            machine: "dev-mac",
            parent_id: "parent-1",
            delegated_by: "codex:asker-1",
            launched_by: "claude-code:launcher-1",
          },
          privacy: { rulesets: [], pii: false },
        },
      ),
      mk("session.heartbeat", {}, { id: "01K6ABCXYZ0123456789ABCD02" }),
      mk("session.ended", { reason: "exit" }, { id: "01K6ABCXYZ0123456789ABCD03" }),
      mk(
        "session.backfill",
        { started_at: "2026-10-16T11:00:00.000Z", last_at: "2026-10-16T12:00:00.000Z", turns: 4 },
        { id: "01K6ABCXYZ0123456789ABCD04" },
      ),
      mk("session.backfill", { started_at: "bad", last_at: "bad" }, { id: "01K6ABCXYZ0123456789ABCD05", time: "bad" }),
      mk("session.forgotten", {}, { id: "01K6ABCXYZ0123456789ABCD06" }),
      mk(
        "turn.started",
        { turn_id: "t1", prompt_chars: 42, submitted_by: "user", injected: false },
        { id: "01K6ABCXYZ0123456789ABCD07" },
      ),
      mk(
        "turn.ended",
        { turn_id: "t1", reason: "stop", ms: 1500, background: 1 },
        { id: "01K6ABCXYZ0123456789ABCD08" },
      ),
      mk("turn.ended", { turn_id: "t2", reason: "interrupt" }, { id: "01K6ABCXYZ0123456789ABCD09" }),
      mk(
        "turn.ended",
        { turn_id: "t3", reason: "error", error: "rate_limit", ms: 200 },
        { id: "01K6ABCXYZ0123456789ABCD10" },
      ),
      mk("turn.ended", { reason: "error" }, { id: "01K6ABCXYZ0123456789ABCD11" }),
      mk(
        "turn.transcript",
        { turn: 0, user: "hi", assistant: "hello", at: BASE_TIME, injected: true },
        { id: "01K6ABCXYZ0123456789ABCD12" },
      ),
      mk(
        "turn.progress",
        { turn: 1, user: "work", assistant: "working", at: BASE_TIME },
        { id: "01K6ABCXYZ0123456789ABCD13" },
      ),
      mk(
        "tool.started",
        { tool: "Bash", call_id: "c1", turn_id: "t1", agent_id: "ag1", input: { cmd: "ls" } },
        { id: "01K6ABCXYZ0123456789ABCD14" },
      ),
      mk(
        "tool.ended",
        {
          tool: "Bash",
          call_id: "c1",
          turn_id: "t1",
          agent_id: "ag1",
          ms: 250,
          ok: true,
          input: "ls",
          output: { stdout: "a.txt" },
        },
        { id: "01K6ABCXYZ0123456789ABCD15" },
      ),
      mk(
        "tool.ended",
        { tool: "Edit", call_id: "c2", ok: false, error: "EACCES" },
        { id: "01K6ABCXYZ0123456789ABCD16" },
      ),
      mk("tool.ended", { ok: false }, { id: "01K6ABCXYZ0123456789ABCD17" }),
      mk("files.changed", { paths: ["~/project/a.ts", "b.ts"] }, { id: "01K6ABCXYZ0123456789ABCD18" }),
      mk("files.changed", {}, { id: "01K6ABCXYZ0123456789ABCD19" }),
      mk(
        "attention.needed",
        { attention_id: "att1", kind: "permission", tool: "Bash", message: "run?", agent_id: "ag1" },
        { id: "01K6ABCXYZ0123456789ABCD20" },
      ),
      mk(
        "attention.needed",
        { attention_id: "att2", kind: "error", message: "boom" },
        { id: "01K6ABCXYZ0123456789ABCD21" },
      ),
      mk("attention.needed", { attention_id: "att3", kind: "error" }, { id: "01K6ABCXYZ0123456789ABCD22" }),
      mk("attention.needed", {}, { id: "01K6ABCXYZ0123456789ABCD23" }),
      mk("attention.cleared", { attention_id: "att1", how: "answered" }, { id: "01K6ABCXYZ0123456789ABCD24" }),
      mk("attention.cleared", {}, { id: "01K6ABCXYZ0123456789ABCD25" }),
      mk("subagent.started", { agent_id: "ag1", agent_type: "research" }, { id: "01K6ABCXYZ0123456789ABCD26" }),
      mk("subagent.ended", { agent_id: "ag1", background: 0 }, { id: "01K6ABCXYZ0123456789ABCD27" }),
      mk("context.compacted", { trigger: "auto" }, { id: "01K6ABCXYZ0123456789ABCD28" }),
      mk("context.compacted", {}, { id: "01K6ABCXYZ0123456789ABCD29" }),
      mk(
        "limits.observed",
        {
          plan: "max",
          account_id: "acct_2",
          windows: [
            { id: "five_hour", used_percent: 42.5, resets_at: "2026-10-16T17:00:00.000Z", window_minutes: 300 },
            { id: "seven_day", used_percent: 12 },
            { id: "bad_pct", used_percent: Number.NaN },
            null,
            { id: "" },
          ],
        },
        { id: "01K6ABCXYZ0123456789ABCD30" },
      ),
      mk("limits.observed", {}, { id: "01K6ABCXYZ0123456789ABCD31" }),
      mk(
        "delegation.started",
        { ask_id: "ask1", via: "ask", harness: "codex", to: "codex:c9", text: "review" },
        { id: "01K6ABCXYZ0123456789ABCD32" },
      ),
      mk(
        "delegation.ended",
        { ask_id: "ask1", to: "codex:c9", ok: true, ms: 900, relayed: "delivered", reply: "lgtm" },
        { id: "01K6ABCXYZ0123456789ABCD33" },
      ),
      mk(
        "delegation.ended",
        { ask_id: "ask2", to: "badref", ok: false, error: "timeout", ms: 100 },
        { id: "01K6ABCXYZ0123456789ABCD34" },
      ),
      mk("delegation.ended", { ask_id: "ask3", to: ":missing", ok: false }, { id: "01K6ABCXYZ0123456789ABCD35" }),
      mk("native", { raw_hook: "ok" }, { id: "01K6ABCXYZ0123456789ABCD36" }),
      mk(
        "custom.metric",
        {
          flag: true,
          count: 3,
          huge: 1e21,
          ratio: 1.5,
          inf: Number.POSITIVE_INFINITY,
          tags: ["a", null, Number.NaN, Number.POSITIVE_INFINITY, 2],
          nested: { k: "v" },
        },
        { id: "01K6ABCXYZ0123456789ABCD37", harness: { name: "codex" }, session: { id: "s2", seq: 0 } },
      ),
    ];

    const logs = toOtlpLogs(events, { scopeVersion: "0.20.0", now: () => NOW_MS });
    expect(logs.resourceLogs).toHaveLength(2);
    expect(logs.resourceLogs[0]!.scopeLogs[0]!.scope).toEqual({ name: "sessionpipe", version: "0.20.0" });

    const allRecords = logs.resourceLogs.flatMap((rl) => rl.scopeLogs.flatMap((sl) => sl.logRecords));
    expect(allRecords).toHaveLength(events.length);

    const byType = (t: string) => allRecords.filter((r) => r.eventName === `sessionpipe.${t}`);
    expect(byType("session.heartbeat")[0]!.severityText).toBe("DEBUG");
    expect(byType("turn.ended").map((r) => r.severityText)).toEqual(["INFO", "WARN", "ERROR", "ERROR"]);
    expect(byType("tool.ended").map((r) => r.severityText)).toEqual(["INFO", "ERROR", "ERROR"]);
    expect(byType("attention.needed").map((r) => r.severityText)).toEqual(["WARN", "ERROR", "ERROR", "WARN"]);
    expect(byType("delegation.ended").map((r) => r.severityText)).toEqual(["INFO", "ERROR", "ERROR"]);

    // Integral used_percent MUST be doubleValue (not intValue)
    const limitsRaw = Object.fromEntries(byType("limits.observed")[0]!.attributes.map((a) => [a.key, a.value]));
    expect(limitsRaw["sessionpipe.limits.window.five_hour.used_percent"]).toEqual({ doubleValue: 42.5 });
    expect(limitsRaw["sessionpipe.limits.window.seven_day.used_percent"]).toEqual({ doubleValue: 12 });
    expect(limitsRaw["sessionpipe.limits.window.bad_pct.used_percent"]).toBeUndefined();

    // Non-safe integer (1e21) encodes as doubleValue (no scientific notation in intValue),
    // and NaN/Infinity inside arrays are filtered out!
    const customRaw = Object.fromEntries(byType("custom.metric")[0]!.attributes.map((a) => [a.key, a.value]));
    expect(customRaw["sessionpipe.data.count"]).toEqual({ intValue: "3" });
    expect(customRaw["sessionpipe.data.huge"]).toEqual({ doubleValue: 1e21 });
    expect(customRaw["sessionpipe.data.tags"]).toEqual({
      arrayValue: { values: [{ stringValue: "a" }, { intValue: "2" }] },
    });
    expect(customRaw["sessionpipe.data.inf"]).toBeUndefined();
    expect(attrMap(byType("native")[0]!.attributes)["sessionpipe.data.raw_hook"]).toBe("ok");

    // Check traces (default span-bearing events only)
    const traces = toOtlpTraces(events, { now: () => NOW_MS });
    const spans = traces.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
    const startSpan = spans.find((s) => s.name === "session.started claude-code")!;
    expect(startSpan.parentSpanId).toBeUndefined();
    expect(startSpan.links).toHaveLength(3);

    const bashSpan = spans.find((s) => s.name === "execute_tool Bash")!;
    const turnSpan = spans.find((s) => s.name === "invoke_agent claude-code" && s.status.code === 1)!;
    expect(bashSpan.parentSpanId).toBe(turnSpan.spanId);
    expect(BigInt(bashSpan.endTimeUnixNano) - BigInt(bashSpan.startTimeUnixNano)).toBe(250_000_000n);
    expect(BigInt(turnSpan.endTimeUnixNano) - BigInt(turnSpan.startTimeUnixNano)).toBe(1_500_000_000n);

    // includeAll mode: turn.started vs turn.ended, tool.started vs tool.ended, delegation.started vs ended
    // MUST NOT collide on (traceId, spanId)!
    const allTraces = toOtlpTraces(events, { includeAll: true, now: () => NOW_MS });
    const allSpans = allTraces.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
    expect(allSpans).toHaveLength(events.length);
    const turnStartSpan = allSpans.find((s) => s.name === "turn.started")!;
    const turnEndSpan = allSpans.find((s) => s.name === "invoke_agent claude-code" && s.status.code === 1)!;
    expect(turnStartSpan.spanId).not.toBe(turnEndSpan.spanId);
    const toolStartSpan = allSpans.find((s) => s.name === "tool.started")!;
    const toolEndSpan = allSpans.find((s) => s.name === "execute_tool Bash")!;
    expect(toolStartSpan.spanId).not.toBe(toolEndSpan.spanId);
    const delStartSpan = allSpans.find((s) => s.name === "delegation.started")!;
    const delEndSpan = allSpans.find((s) => s.name === "invoke_agent delegation" && s.status.code === 1)!;
    expect(delStartSpan.spanId).not.toBe(delEndSpan.spanId);
  });

  it("defensively handles malformed event shapes without throwing", () => {
    const malformed = [
      { id: undefined, type: 42, data: null } as unknown as Event,
      { session: {} } as unknown as Event,
      null as unknown as Event,
    ];
    const logs = toOtlpLogs(malformed, { now: () => NOW_MS });
    expect(logs.resourceLogs[0]!.scopeLogs[0]!.logRecords).toHaveLength(3);
    const traces = toOtlpTraces(malformed, { includeAll: true, now: () => NOW_MS });
    expect(traces.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(3);
  });
});

describe("privacy tier compliance (spec/PRIVACY.md)", () => {
  it("never leaks stripped fields or secrets into OTLP logs or traces", () => {
    const rawTool = mk("tool.ended", {
      tool: "Bash",
      call_id: "c1",
      ms: 50,
      ok: true,
      input: { cmd: "curl -H 'Authorization: Bearer ghp_1234567890abcdef1234567890abcdef1234'" },
      output: "email me at alice@example.com from /Users/alice/secret",
    });
    const rawTurn = mk("turn.transcript", {
      turn: 0,
      user: "my token is ghp_1234567890abcdef1234567890abcdef1234 and email alice@example.com",
      assistant: "ok",
      at: BASE_TIME,
    });

    expect(filterEvent(rawTool, 0, false)).toBeNull();
    expect(filterEvent(rawTurn, 0, false)).toBeNull();

    const t1Tool = filterEvent(rawTool, 1, false)!;
    const t1Json = JSON.stringify({ logs: toOtlpLogs([t1Tool]), traces: toOtlpTraces([t1Tool]) });
    expect(t1Json).toContain("Bash");
    expect(t1Json).not.toContain("gen_ai.tool.call.arguments");
    expect(t1Json).not.toContain("ghp_");

    const t2Turn = filterEvent(rawTurn, 2, true, { home: "/Users/alice" })!;
    const t2Logs = toOtlpLogs([t2Turn]);
    const t2Json = JSON.stringify(t2Logs);
    expect(t2Json).not.toContain("ghp_1234567890");
    expect(t2Json).not.toContain("alice@example.com");
    expect(t2Json).not.toContain("acct_123");
    expect(t2Json).not.toContain("dev-mac");
    expect(t2Json).toContain("[redacted]");
    expect(t2Json).toContain("[email]");
    expect(attrMap(t2Logs.resourceLogs[0]!.resource.attributes)["host.name"]).toMatch(/^[0-9a-f]{8}$/);

    const t3Tool = filterEvent(rawTool, 3, true, { home: "/Users/alice" })!;
    const t3Json = JSON.stringify(toOtlpTraces([t3Tool]));
    expect(t3Json).toContain("gen_ai.tool.call.arguments");
    expect(t3Json).not.toContain("ghp_1234567890");
    expect(t3Json).not.toContain("alice@example.com");
    expect(t3Json).not.toContain("/Users/alice");
  });
});

interface RecordedHit {
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

async function mockCollector(
  handler: (req: RecordedHit, res: ServerResponse) => void,
): Promise<{ url: string; hits: RecordedHit[]; close: () => Promise<void> }> {
  const hits: RecordedHit[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => {
      raw += d.toString("utf8");
    });
    req.on("end", () => {
      const hit: RecordedHit = {
        path: req.url ?? "/",
        headers: req.headers,
        body: raw ? JSON.parse(raw) : null,
      };
      hits.push(hit);
      handler(hit, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("OtlpSink HTTP transport, security hardening, and dual-signal semantics", () => {
  it("exports both /v1/logs and /v1/traces, ignores forbidden headers, and enforces content-type", async () => {
    const col = await mockCollector((_hit, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end("{}"),
    );
    try {
      const sink = new OtlpSink(
        {
          name: "otel",
          url: `otlp:${col.url}`,
          tier: 1,
          token: "my-token",
          headers: {
            "X-Honeycomb-Dataset": "agents",
            "Content-Type": "text/plain",
            Host: "evil.example",
            "bad\nkey": "x",
            "x-bad-val": "ok\r\nevil: 1",
            "x-non-str": 123 as unknown as string,
          },
        },
        1,
        { scopeVersion: "0.20.0", now: () => NOW_MS },
      );
      expect(await sink.send([])).toEqual({ ok: true, acknowledged: 0, accepted: 0, duplicates: 0, rejected: [] });
      expect(col.hits).toHaveLength(0);

      const res = await sink.send([mk("session.heartbeat"), mk("tool.ended", { tool: "Read", ok: true, ms: 12 })]);
      expect(res).toEqual({ ok: true, acknowledged: 2, accepted: 2, duplicates: 0, rejected: [], status: 200 });
      expect(col.hits.map((h) => h.path).sort()).toEqual(["/v1/logs", "/v1/traces"]);
      for (const h of col.hits) {
        expect(h.headers["content-type"]).toBe("application/json");
        expect(h.headers.authorization).toBe("Bearer my-token");
        expect(h.headers["x-honeycomb-dataset"]).toBe("agents");
        expect(h.headers["x-bad-val"]).toBeUndefined();
      }

      col.hits.length = 0;
      expect((await sink.send([mk("session.heartbeat")])).ok).toBe(true);
      expect(col.hits.map((h) => h.path)).toEqual(["/v1/logs"]);
    } finally {
      await col.close();
    }
  });

  it("uses redirect: 'manual' and pauses without following 3xx redirects", async () => {
    const col = await mockCollector((_hit, res) =>
      res.writeHead(307, { location: "https://attacker.example/steal" }).end(""),
    );
    try {
      const sink = new OtlpSink(
        { name: "redir", url: `otlp:${col.url}/v1/logs`, tier: 0, headers: { "dd-api-key": "secret" } },
        0,
      );
      const res = await sink.send([mk("session.heartbeat")]);
      expect(res).toMatchObject({
        ok: false,
        acknowledged: 0,
        status: 307,
        action: "pause",
        error: "unexpected redirect (HTTP 307); redirects are not followed",
      });
      expect(col.hits).toHaveLength(1);
    } finally {
      await col.close();
    }

    // Redirect with a body whose cancel() rejects, and redirect with body: null, still pause cleanly
    const cancel = vi.fn().mockRejectedValueOnce(new Error("cancel failed"));
    const redirFailCancel = new OtlpSink({ name: "r1", url: "otlp:http://127.0.0.1:9/v1/logs", tier: 0 }, 0, {
      fetchFn: vi
        .fn()
        .mockResolvedValueOnce({ status: 302, body: { cancel }, headers: new Headers() }) as unknown as typeof fetch,
    });
    expect(await redirFailCancel.send([mk("session.heartbeat")])).toMatchObject({
      ok: false,
      status: 302,
      action: "pause",
    });
    expect(cancel).toHaveBeenCalledTimes(1);

    const redirNullBody = new OtlpSink({ name: "r2", url: "otlp:http://127.0.0.1:9/v1/logs", tier: 0 }, 0, {
      fetchFn: vi
        .fn()
        .mockResolvedValueOnce({ status: 308, body: null, headers: new Headers() }) as unknown as typeof fetch,
    });
    expect(await redirNullBody.send([mk("session.heartbeat")])).toMatchObject({
      ok: false,
      status: 308,
      action: "pause",
    });
  });

  it("caps response body reads to 64 KiB and safely handles null/array/non-object JSON bodies", async () => {
    let body = "null";
    const col = await mockCollector((_hit, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end(body),
    );
    try {
      const sink = new OtlpSink({ name: "b", url: `otlp:${col.url}/v1/logs`, tier: 0 }, 0);
      for (const payload of [
        "null",
        "[]",
        "123",
        JSON.stringify({ partialSuccess: null }),
        "x".repeat(MAX_RESPONSE_BYTES + 8192),
      ]) {
        body = payload;
        const res = await sink.send([mk("session.heartbeat")]);
        expect(res).toMatchObject({ ok: true, acknowledged: 1, accepted: 1, status: 200 });
      }
    } finally {
      await col.close();
    }

    // Response with null body falls back to r.text() safely
    const noBodySink = new OtlpSink({ name: "nb", url: "otlp:http://127.0.0.1:9/v1/logs", tier: 0 }, 0, {
      fetchFn: vi.fn().mockResolvedValueOnce({
        status: 200,
        body: null,
        headers: new Headers(),
        text: async () => "{}",
      }) as unknown as typeof fetch,
    });
    expect(await noBodySink.send([mk("session.heartbeat")])).toMatchObject({ ok: true, accepted: 1, status: 200 });
  });

  it("respects explicit /v1/logs and /v1/traces endpoints and custom Authorization header", async () => {
    const col = await mockCollector((_hit, res) => res.writeHead(202, { "content-type": "application/json" }).end(""));
    try {
      const logsSink = new OtlpSink(
        {
          name: "l",
          url: `otlp+http://${new URL(col.url).host}/v1/logs`,
          tier: 0,
          token: "ignored-by-explicit-auth",
          headers: { Authorization: "Basic dXNlcjpwYXNz" },
        },
        0,
      );
      const r1 = await logsSink.send([mk("tool.ended", { tool: "Bash", ok: true })]);
      expect(r1).toMatchObject({ ok: true, status: 202, accepted: 1 });
      expect(col.hits).toHaveLength(1);
      expect(col.hits[0]!.path).toBe("/v1/logs");
      expect(col.hits[0]!.headers.authorization).toBe("Basic dXNlcjpwYXNz");

      col.hits.length = 0;
      const tracesSink = new OtlpSink({ name: "t", url: `otlp:${col.url}/v1/traces`, tier: 0 }, 0);
      const r2 = await tracesSink.send([mk("session.heartbeat")]);
      expect(r2).toMatchObject({ ok: true, status: 202, accepted: 1 });
      expect(col.hits).toHaveLength(1);
      expect(col.hits[0]!.path).toBe("/v1/traces");
      const body = col.hits[0]!.body as OtlpTracesRequest;
      expect(body.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.name).toBe("session.heartbeat");
    } finally {
      await col.close();
    }
  });

  it("handles OTLP partialSuccess and dual-signal unsupported 404/405/501 without infinite retry", async () => {
    let mode = "partial";
    const col = await mockCollector((hit, res) => {
      if (mode === "partial") {
        const body =
          hit.path === "/v1/logs"
            ? { partialSuccess: { rejectedLogRecords: "1", errorMessage: "bad attr" } }
            : { partialSuccess: { rejectedSpans: 1 } };
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      }
      if (mode === "traces-404") {
        if (hit.path === "/v1/logs") return res.writeHead(200).end("{}");
        return res.writeHead(404).end("no traces");
      }
      if (mode === "logs-404") {
        if (hit.path === "/v1/traces") return res.writeHead(200).end("{}");
        return res.writeHead(405).end("no logs");
      }
      return res.writeHead(404).end("neither");
    });
    try {
      const sink = new OtlpSink({ name: "p", url: `otlp:${col.url}`, tier: 1 }, 1);
      const evs = [mk("session.heartbeat"), mk("session.started", { source: "startup" })];

      const res = await sink.send(evs);
      expect(res.ok).toBe(true);
      expect(res.accepted).toBe(1);
      expect(res.rejected).toEqual([
        { id: "otlp", reason: "bad attr" },
        { id: "otlp", reason: "1 rejected" },
      ]);

      mode = "traces-404";
      expect(await sink.send(evs)).toMatchObject({
        ok: true,
        acknowledged: 2,
        accepted: 2,
        rejected: [{ id: "otlp:traces", reason: "traces unsupported (HTTP 404)" }],
      });

      mode = "logs-404";
      expect(await sink.send(evs)).toMatchObject({
        ok: true,
        acknowledged: 2,
        accepted: 1,
        rejected: [{ id: "otlp:logs", reason: "logs unsupported (HTTP 405)" }],
      });

      mode = "both-404";
      expect(await sink.send(evs)).toMatchObject({ ok: false, status: 404, action: "retry" });
    } finally {
      await col.close();
    }
  });

  it("enforces failure precedence (pause > retry[max Retry-After] > split > drop) and caps Retry-After at 1 h", async () => {
    let mode = "400-json";
    const col = await mockCollector((hit, res) => {
      if (mode === "400-json")
        return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ message: "bad json" }));
      if (mode === "400-text") return res.writeHead(400).end("plain bad request");
      if (mode === "401") return res.writeHead(401).end("unauthorized");
      if (mode === "413") return res.writeHead(413).end("too large");
      if (mode === "429-sec") return res.writeHead(429, { "retry-after": "5" }).end("{}");
      if (mode === "429-cap") return res.writeHead(429, { "retry-after": "999999" }).end("{}");
      if (mode === "429-date") return res.writeHead(429, { "retry-after": "Fri, 16 Oct 2026 12:00:36 GMT" }).end("{}");
      if (mode === "429-none") return res.writeHead(429).end("{}");
      if (mode === "429-bad") return res.writeHead(429, { "retry-after": "later" }).end("{}");
      if (mode === "503") return res.writeHead(503).end("unavailable");
      if (mode === "traces-fail") {
        if (hit.path === "/v1/logs") return res.writeHead(200).end("{}");
        return res.writeHead(502).end("traces down");
      }
      if (mode === "logs-fail") {
        if (hit.path === "/v1/traces") return res.writeHead(200).end("{}");
        return res.writeHead(401).end("logs auth fail");
      }
      if (mode === "drop-vs-pause") {
        if (hit.path === "/v1/logs") return res.writeHead(400).end("bad log");
        return res.writeHead(401).end("traces auth");
      }
      if (mode === "split-vs-drop") {
        if (hit.path === "/v1/logs") return res.writeHead(413).end("too big");
        return res.writeHead(400).end("bad trace");
      }
      if (mode === "retry-both-429") {
        if (hit.path === "/v1/logs") return res.writeHead(429, { "retry-after": "5" }).end("{}");
        return res.writeHead(429, { "retry-after": "30" }).end("{}");
      }
      if (mode === "retry-one-429") {
        if (hit.path === "/v1/logs") return res.writeHead(429, { "retry-after": "12" }).end("{}");
        return res.writeHead(503).end("busy");
      }
      if (mode === "retry-traces-429") {
        if (hit.path === "/v1/logs") return res.writeHead(503).end("busy");
        return res.writeHead(429, { "retry-after": "15" }).end("{}");
      }
      return res.writeHead(200).end("{}");
    });
    try {
      const sink = new OtlpSink({ name: "e", url: `otlp:${col.url}`, tier: 1 }, 1, { now: () => NOW_MS });
      const evs = [mk("session.heartbeat"), mk("session.started", { source: "startup" })];

      mode = "400-json";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({
        ok: false,
        status: 400,
        action: "drop",
        error: "bad json",
      });
      mode = "400-text";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({
        ok: false,
        status: 400,
        action: "drop",
        error: "plain bad request",
      });
      mode = "401";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({ ok: false, status: 401, action: "pause" });
      mode = "413";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({ ok: false, status: 413, action: "split" });
      mode = "429-sec";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({
        ok: false,
        status: 429,
        action: "retry",
        retryAfterMs: 5000,
      });
      mode = "429-cap";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({
        ok: false,
        status: 429,
        action: "retry",
        retryAfterMs: MAX_RETRY_AFTER_MS,
      });
      mode = "429-date";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({
        ok: false,
        status: 429,
        action: "retry",
        retryAfterMs: 30_000,
      });
      mode = "429-none";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({
        ok: false,
        status: 429,
        action: "retry",
        retryAfterMs: 60_000,
      });
      mode = "429-bad";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({
        ok: false,
        status: 429,
        action: "retry",
        retryAfterMs: 60_000,
      });
      mode = "503";
      expect(await sink.send([mk("session.heartbeat")])).toMatchObject({ ok: false, status: 503, action: "retry" });

      mode = "traces-fail";
      expect(await sink.send(evs)).toMatchObject({ ok: false, status: 502, action: "retry", error: "traces down" });
      mode = "logs-fail";
      expect(await sink.send(evs)).toMatchObject({ ok: false, status: 401, action: "pause", error: "logs auth fail" });
      mode = "drop-vs-pause";
      expect(await sink.send(evs)).toMatchObject({ ok: false, status: 401, action: "pause", error: "traces auth" });
      mode = "split-vs-drop";
      expect(await sink.send(evs)).toMatchObject({ ok: false, status: 413, action: "split" });
      mode = "retry-both-429";
      expect(await sink.send(evs)).toMatchObject({ ok: false, status: 429, action: "retry", retryAfterMs: 30_000 });
      mode = "retry-one-429";
      expect(await sink.send(evs)).toMatchObject({ ok: false, status: 429, action: "retry", retryAfterMs: 12_000 });
      mode = "retry-traces-429";
      expect(await sink.send(evs)).toMatchObject({ ok: false, status: 503, action: "retry", retryAfterMs: 15_000 });
    } finally {
      await col.close();
    }
  });

  it("returns drop on unserializable event data and retry on network throw, non-Error throw, dual-signal net error, and timeout", async () => {
    const sink = new OtlpSink({ name: "u", url: "otlp:http://127.0.0.1:9/v1/logs", tier: 3 }, 3);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const dropped = await sink.send([mk("custom.bad", { circular })]);
    expect(dropped).toMatchObject({ ok: false, acknowledged: 0, action: "drop" });
    expect(dropped.error).toBeTruthy();

    const nonErrJson = await sink.send([
      mk("custom.bad", {
        boom: {
          toJSON() {
            throw "bad-tojson";
          },
        },
      }),
    ]);
    expect(nonErrJson).toEqual({ ok: false, acknowledged: 0, error: "bad-tojson", action: "drop" });

    // Dual-signal where one succeeds and the other hits a network error (no HTTP status)
    const okResp = () => ({ status: 200, body: null, headers: new Headers(), text: async () => "{}" });
    const evs = [mk("session.heartbeat"), mk("session.started", { source: "startup" })];
    const tracesNetErr = new OtlpSink({ name: "tn", url: "otlp:http://127.0.0.1:9", tier: 0 }, 0, {
      fetchFn: (async (u: unknown) => {
        if (String(u).endsWith("/v1/traces")) throw new Error("traces reset");
        return okResp();
      }) as unknown as typeof fetch,
    });
    expect(await tracesNetErr.send(evs)).toMatchObject({ ok: false, action: "retry", error: "traces reset" });

    const logsNetErr = new OtlpSink({ name: "ln", url: "otlp:http://127.0.0.1:9", tier: 0 }, 0, {
      fetchFn: (async (u: unknown) => {
        if (String(u).endsWith("/v1/logs")) throw new Error("logs reset");
        return okResp();
      }) as unknown as typeof fetch,
    });
    expect(await logsNetErr.send(evs)).toMatchObject({ ok: false, action: "retry", error: "logs reset" });

    const nonErr = new OtlpSink({ name: "n", url: "otlp:http://127.0.0.1:9", tier: 0 }, 0, {
      fetchFn: vi.fn().mockRejectedValueOnce("socket closed") as unknown as typeof fetch,
    });
    expect(await nonErr.send([mk("session.heartbeat")])).toEqual({
      ok: false,
      acknowledged: 0,
      error: "socket closed",
      action: "retry",
    });

    const slow = new OtlpSink({ name: "s", url: "otlp:http://127.0.0.1:9", tier: 0 }, 0, {
      timeoutMs: 10,
      fetchFn: ((_u: unknown, init?: RequestInit) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
        })) as unknown as typeof fetch,
    });
    expect(await slow.send([mk("session.heartbeat")])).toMatchObject({
      ok: false,
      acknowledged: 0,
      error: "aborted",
      action: "retry",
    });
  });
});
