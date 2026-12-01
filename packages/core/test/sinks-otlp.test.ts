// SPDX-License-Identifier: Apache-2.0
// Unit and local mock collector tests for the OTLP/HTTP JSON sink (spec/OTLP.md).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { filterEvent } from "../src/privacy/filter.js";
import {
  eventSpanId,
  isOtlpUrl,
  isoToUnixNano,
  msToUnixNano,
  type OtlpKeyValue,
  type OtlpLogsRequest,
  OtlpSink,
  type OtlpTracesRequest,
  parseOtlpUrl,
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

describe("parseOtlpUrl / isOtlpUrl", () => {
  it("parses otlp: and otlp+ schemes with base URLs, prefixes, and explicit signals", () => {
    expect(parseOtlpUrl("otlp:http://localhost:4318")).toEqual({
      url: "http://localhost:4318",
      host: "localhost:4318",
      signal: "both",
      logsUrl: "http://localhost:4318/v1/logs",
      tracesUrl: "http://localhost:4318/v1/traces",
    });
    expect(parseOtlpUrl("otlp+https://otlp.grafana.net/otlp/")).toEqual({
      url: "https://otlp.grafana.net/otlp",
      host: "otlp.grafana.net",
      signal: "both",
      logsUrl: "https://otlp.grafana.net/otlp/v1/logs",
      tracesUrl: "https://otlp.grafana.net/otlp/v1/traces",
    });
    expect(parseOtlpUrl("otlp:https://api.honeycomb.io/v1/logs")).toEqual({
      url: "https://api.honeycomb.io/v1/logs",
      host: "api.honeycomb.io",
      signal: "logs",
      logsUrl: "https://api.honeycomb.io/v1/logs",
      tracesUrl: "https://api.honeycomb.io/v1/traces",
    });
    expect(parseOtlpUrl("otlp+http://127.0.0.1:4318/custom/v1/traces/")).toEqual({
      url: "http://127.0.0.1:4318/custom/v1/traces",
      host: "127.0.0.1:4318",
      signal: "traces",
      logsUrl: "http://127.0.0.1:4318/custom/v1/logs",
      tracesUrl: "http://127.0.0.1:4318/custom/v1/traces",
    });
    expect(isOtlpUrl("otlp:https://collector.example")).toBe(true);
    expect(isOtlpUrl("otlp+https://collector.example")).toBe(true);
  });

  it("rejects non-OTLP or malformed URLs", () => {
    for (const bad of [
      "https://collector.example",
      "file:/tmp/out.jsonl",
      "stdout",
      "otlp:ftp://collector.example",
      "otlp:not-a-url",
      "otlp:http://[::1",
      "otlp+https://bad host",
    ]) {
      expect(parseOtlpUrl(bad)).toBeNull();
      expect(isOtlpUrl(bad)).toBe(false);
    }
    expect(() => new OtlpSink({ name: "bad", url: "https://not-otlp", tier: 0 }, 0)).toThrow("invalid OTLP URL");
  });
});

describe("deterministic IDs and timestamps", () => {
  it("produces valid OTLP hex trace/span IDs and exact nanosecond strings", () => {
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
    expect(isoToUnixNano("2026-10-16T12:00:05.000Z")).toBe(msToUnixNano(Date.parse("2026-10-16T12:00:05.000Z")));
    expect(isoToUnixNano("not-a-date", 500)).toBe("500000000");
    expect(isoToUnixNano("not-a-date")).toBe("0");
  });
});

describe("toOtlpLogs and toOtlpTraces event mapping", () => {
  it("maps every known event type, unknown types, resource grouping, and span links", () => {
    const events: Event[] = [
      mk(
        "session.started",
        { source: "startup" },
        {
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
      mk("session.heartbeat", {}),
      mk("session.ended", { reason: "exit" }),
      mk("session.backfill", { started_at: "2026-10-16T11:00:00.000Z", last_at: "2026-10-16T12:00:00.000Z", turns: 4 }),
      mk("session.backfill", { started_at: "bad", last_at: "bad" }, { time: "bad" }),
      mk("session.forgotten", {}),
      mk("turn.started", { turn_id: "t1", prompt_chars: 42, submitted_by: "user", injected: false }),
      mk("turn.ended", { turn_id: "t1", reason: "stop", ms: 1500, background: 1 }),
      mk("turn.ended", { turn_id: "t2", reason: "interrupt" }),
      mk("turn.ended", { turn_id: "t3", reason: "error", error: "rate_limit", ms: 200 }),
      mk("turn.ended", { reason: "error" }),
      mk("turn.transcript", { turn: 0, user: "hi", assistant: "hello", at: BASE_TIME, injected: true }),
      mk("turn.progress", { turn: 1, user: "work", assistant: "working", at: BASE_TIME }),
      mk("tool.started", { tool: "Bash", call_id: "c1", turn_id: "t1", agent_id: "ag1", input: { cmd: "ls" } }),
      mk("tool.ended", {
        tool: "Bash",
        call_id: "c1",
        turn_id: "t1",
        agent_id: "ag1",
        ms: 250,
        ok: true,
        input: "ls",
        output: { stdout: "a.txt" },
      }),
      mk("tool.ended", { tool: "Edit", call_id: "c2", ok: false, error: "EACCES" }),
      mk("tool.ended", { ok: false }),
      mk("files.changed", { paths: ["~/project/a.ts", "b.ts"] }),
      mk("files.changed", {}),
      mk("attention.needed", {
        attention_id: "att1",
        kind: "permission",
        tool: "Bash",
        message: "run?",
        agent_id: "ag1",
      }),
      mk("attention.needed", { attention_id: "att2", kind: "error", message: "boom" }),
      mk("attention.needed", { attention_id: "att3", kind: "error" }),
      mk("attention.needed", {}),
      mk("attention.cleared", { attention_id: "att1", how: "answered" }),
      mk("attention.cleared", {}),
      mk("subagent.started", { agent_id: "ag1", agent_type: "research" }),
      mk("subagent.ended", { agent_id: "ag1", background: 0 }),
      mk("context.compacted", { trigger: "auto" }),
      mk("context.compacted", {}),
      mk("limits.observed", {
        plan: "max",
        account_id: "acct_2",
        windows: [
          { id: "five_hour", used_percent: 42.5, resets_at: "2026-10-16T17:00:00.000Z", window_minutes: 300 },
          { id: "seven_day", used_percent: 12 },
          null,
          { id: "" },
        ],
      }),
      mk("limits.observed", {}),
      mk("delegation.started", { ask_id: "ask1", via: "ask", harness: "codex", to: "codex:c9", text: "review" }),
      mk("delegation.ended", {
        ask_id: "ask1",
        to: "codex:c9",
        ok: true,
        ms: 900,
        relayed: "delivered",
        reply: "lgtm",
      }),
      mk("delegation.ended", { ask_id: "ask2", to: "badref", ok: false, error: "timeout", ms: 100 }),
      mk("delegation.ended", { ask_id: "ask3", to: ":missing", ok: false }),
      mk(
        "custom.metric",
        { flag: true, count: 3, ratio: 1.5, inf: Number.POSITIVE_INFINITY, tags: ["a", null, 2], nested: { k: "v" } },
        { harness: { name: "codex" }, session: { id: "s2", seq: 0 } },
      ),
    ];

    const logs = toOtlpLogs(events, { scopeVersion: "0.20.0", now: () => NOW_MS });
    expect(logs.resourceLogs).toHaveLength(2);
    expect(logs.resourceLogs[0]!.scopeLogs[0]!.scope).toEqual({ name: "sessionpipe", version: "0.20.0" });

    const allRecords = logs.resourceLogs.flatMap((rl) => rl.scopeLogs.flatMap((sl) => sl.logRecords));
    expect(allRecords).toHaveLength(events.length);

    // Check severities
    const byType = (t: string) => allRecords.filter((r) => r.eventName === `sessionpipe.${t}`);
    expect(byType("session.heartbeat")[0]!.severityText).toBe("DEBUG");
    expect(byType("session.heartbeat")[0]!.severityNumber).toBe(5);
    expect(byType("session.started")[0]!.severityText).toBe("INFO");
    expect(byType("turn.ended").map((r) => r.severityText)).toEqual(["INFO", "WARN", "ERROR", "ERROR"]);
    expect(byType("tool.ended").map((r) => r.severityText)).toEqual(["INFO", "ERROR", "ERROR"]);
    expect(byType("attention.needed").map((r) => r.severityText)).toEqual(["WARN", "ERROR", "ERROR", "WARN"]);
    expect(byType("delegation.ended").map((r) => r.severityText)).toEqual(["INFO", "ERROR", "ERROR"]);

    // Check summaries
    expect(byType("tool.started")[0]!.body.stringValue).toBe("tool.started Bash");
    expect(byType("tool.ended")[0]!.body.stringValue).toBe("tool.ended Bash (250ms)");
    expect(byType("tool.ended")[1]!.body.stringValue).toBe("tool.ended Edit failed");
    expect(byType("turn.ended")[0]!.body.stringValue).toBe("turn.ended stop (1500ms)");
    expect(byType("turn.transcript")[0]!.body.stringValue).toBe("turn.transcript #0");
    expect(byType("attention.needed")[0]!.body.stringValue).toBe("attention.needed permission Bash");
    expect(byType("attention.needed")[1]!.body.stringValue).toBe("attention.needed error");
    expect(byType("delegation.ended")[0]!.body.stringValue).toBe("delegation.ended ok (900ms)");
    expect(byType("delegation.ended")[1]!.body.stringValue).toBe("delegation.ended failed (100ms)");
    expect(byType("delegation.ended")[2]!.body.stringValue).toBe("delegation.ended failed");

    // Check GenAI & sessionpipe attributes
    const toolAttrs = attrMap(byType("tool.ended")[0]!.attributes);
    expect(toolAttrs).toMatchObject({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "Bash",
      "gen_ai.tool.call.id": "c1",
      "gen_ai.tool.call.arguments": "ls",
      "gen_ai.tool.call.result": '{"stdout":"a.txt"}',
      "gen_ai.conversation.id": "8c132906-8c3f-4814-870a-afc3d05e1d2e",
      "gen_ai.request.model": "claude-sonnet-4-6",
      "vcs.repository.url.full": "github.com/org/repo",
      "vcs.ref.head.name": "main",
      "sessionpipe.session.short_id": "58ab6602",
      "sessionpipe.session.seq": "1",
      "sessionpipe.duration_ms": "250",
      "sessionpipe.tool.ok": true,
      "sessionpipe.privacy.rulesets": ["secrets@1"],
    });

    const limitsAttrs = attrMap(byType("limits.observed")[0]!.attributes);
    expect(limitsAttrs).toMatchObject({
      "sessionpipe.limits.plan": "max",
      "sessionpipe.limits.account_id": "acct_2",
      "sessionpipe.limits.window.five_hour.used_percent": 42.5,
      "sessionpipe.limits.window.five_hour.window_minutes": "300",
      "sessionpipe.limits.window.seven_day.used_percent": "12",
    });

    const customAttrs = attrMap(byType("custom.metric")[0]!.attributes);
    expect(customAttrs).toMatchObject({
      "sessionpipe.data.flag": true,
      "sessionpipe.data.count": "3",
      "sessionpipe.data.ratio": 1.5,
      "sessionpipe.data.tags": ["a", "2"],
      "sessionpipe.data.nested": '{"k":"v"}',
    });
    expect(customAttrs).not.toHaveProperty("sessionpipe.data.inf");

    // Check traces (default span-bearing events only)
    const traces = toOtlpTraces(events, { now: () => NOW_MS });
    const spans = traces.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
    // session.started has 3 links (parent, delegated_by, launched_by) and no parentSpanId
    const startSpan = spans.find((s) => s.name === "session.started claude-code")!;
    expect(startSpan.parentSpanId).toBeUndefined();
    expect(startSpan.links).toHaveLength(3);
    expect(startSpan.links!.map((l) => attrMap(l.attributes)["sessionpipe.link.kind"])).toEqual([
      "parent",
      "delegated_by",
      "launched_by",
    ]);

    // tool.ended with turn_id parents to turn span, and start = end - ms
    const bashSpan = spans.find((s) => s.name === "execute_tool Bash")!;
    const turnSpan = spans.find((s) => s.name === "invoke_agent claude-code" && s.status.code === 1)!;
    expect(bashSpan.parentSpanId).toBe(turnSpan.spanId);
    expect(BigInt(bashSpan.endTimeUnixNano) - BigInt(bashSpan.startTimeUnixNano)).toBe(250_000_000n);
    expect(BigInt(turnSpan.endTimeUnixNano) - BigInt(turnSpan.startTimeUnixNano)).toBe(1_500_000_000n);
    expect(turnSpan.kind).toBe(3);

    // delegation.ended with valid `to` carries a delegation_target link
    const delSpan = spans.find((s) => s.name === "invoke_agent delegation" && s.status.code === 1)!;
    expect(delSpan.links).toHaveLength(1);
    expect(delSpan.links![0]!.traceId).toBe(sessionTraceId("codex", "c9"));

    // includeAll mode converts every event (including heartbeat and custom.metric) to a span
    const allTraces = toOtlpTraces(events, { includeAll: true, now: () => NOW_MS });
    const allSpans = allTraces.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
    expect(allSpans).toHaveLength(events.length);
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

    // Tier 0 drops both tool.ended and turn.transcript completely
    expect(filterEvent(rawTool, 0, false)).toBeNull();
    expect(filterEvent(rawTurn, 0, false)).toBeNull();

    // Tier 1 keeps tool.ended without input/output
    const t1Tool = filterEvent(rawTool, 1, false)!;
    const t1Json = JSON.stringify({ logs: toOtlpLogs([t1Tool]), traces: toOtlpTraces([t1Tool]) });
    expect(t1Json).toContain("Bash");
    expect(t1Json).not.toContain("gen_ai.tool.call.arguments");
    expect(t1Json).not.toContain("gen_ai.tool.call.result");
    expect(t1Json).not.toContain("ghp_");

    // Tier 2 + PII redacts secrets, emails, home dir, hashes machine, drops account_id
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

    // Tier 3 + PII redacts secrets & PII inside tool input/output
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

describe("OtlpSink HTTP transport", () => {
  it("exports both /v1/logs and /v1/traces for a base URL, with bearer token and custom headers", async () => {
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
          headers: { "X-Honeycomb-Dataset": "agents" },
        },
        1,
        { scopeVersion: "0.20.0", now: () => NOW_MS },
      );
      expect(await sink.send([])).toEqual({ ok: true, acknowledged: 0, accepted: 0, duplicates: 0, rejected: [] });
      expect(col.hits).toHaveLength(0);

      // Batch with both span-bearing and log-only events hits /v1/logs and /v1/traces
      const res = await sink.send([mk("session.heartbeat"), mk("tool.ended", { tool: "Read", ok: true, ms: 12 })]);
      expect(res).toEqual({ ok: true, acknowledged: 2, accepted: 2, duplicates: 0, rejected: [], status: 200 });
      expect(col.hits.map((h) => h.path).sort()).toEqual(["/v1/logs", "/v1/traces"]);
      for (const h of col.hits) {
        expect(h.headers["content-type"]).toBe("application/json");
        expect(h.headers.authorization).toBe("Bearer my-token");
        expect(h.headers["x-honeycomb-dataset"]).toBe("agents");
      }
      const logsHit = col.hits.find((h) => h.path === "/v1/logs")!.body as OtlpLogsRequest;
      const tracesHit = col.hits.find((h) => h.path === "/v1/traces")!.body as OtlpTracesRequest;
      expect(logsHit.resourceLogs[0]!.scopeLogs[0]!.logRecords).toHaveLength(2);
      expect(tracesHit.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(1);

      // Batch with only log-only events hits ONLY /v1/logs
      col.hits.length = 0;
      const logOnly = await sink.send([mk("session.heartbeat")]);
      expect(logOnly.ok).toBe(true);
      expect(col.hits.map((h) => h.path)).toEqual(["/v1/logs"]);
    } finally {
      await col.close();
    }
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

  it("handles OTLP partialSuccess responses", async () => {
    const col = await mockCollector((hit, res) => {
      const body =
        hit.path === "/v1/logs"
          ? { partialSuccess: { rejectedLogRecords: "1", errorMessage: "bad attr" } }
          : { partialSuccess: { rejectedSpans: 1 } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    try {
      const sink = new OtlpSink({ name: "p", url: `otlp:${col.url}`, tier: 1 }, 1);
      const res = await sink.send([mk("session.heartbeat"), mk("session.started", { source: "startup" })]);
      expect(res.ok).toBe(true);
      expect(res.accepted).toBe(1);
      expect(res.rejected).toEqual([
        { id: "otlp", reason: "bad attr" },
        { id: "otlp", reason: "1 rejected" },
      ]);
    } finally {
      await col.close();
    }
  });

  it("maps HTTP 400, 401, 413, 429, 5xx, dual-signal failures, and network errors to DeliveryResult actions", async () => {
    let mode = "400-json";
    const col = await mockCollector((hit, res) => {
      if (mode === "400-json")
        return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ message: "bad json" }));
      if (mode === "400-text") return res.writeHead(400).end("plain bad request");
      if (mode === "401") return res.writeHead(401).end("unauthorized");
      if (mode === "413") return res.writeHead(413).end("too large");
      if (mode === "429-sec") return res.writeHead(429, { "retry-after": "5" }).end("{}");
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
    } finally {
      await col.close();
    }
  });

  it("returns retry on network throw, non-Error throw, and request timeout", async () => {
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
