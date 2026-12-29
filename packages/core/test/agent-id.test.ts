// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { adapterByName } from "../src/adapters/index.js";
import type { Adapter, HookInput } from "../src/adapters/types.js";
import { AGENT_ID_RE as CONTROL_AGENT_ID_RE } from "../src/control/verify.js";
import {
  AGENT_ID_ENV,
  AGENT_ID_RE,
  agentId,
  DELEGATED_BY_ENV,
  LAUNCHED_BY_ENV,
  readHook,
  TRIGGERED_BY_ENV,
} from "../src/launched-by.js";
import { filterEvent } from "../src/privacy/filter.js";
import { problems, SCHEMAS } from "../src/schema/index.js";
import { toOtlpLogs, toOtlpTraces } from "../src/sinks/otlp.js";
import type { Event } from "../src/types.js";

const input = (env: Record<string, string> = {}): HookInput => ({ argv: ["x", "Start"], stdin: "{}", env, cwd: "/" });
const adapter = (session: Record<string, unknown> | null): Adapter =>
  ({
    name: "x",
    fromHook: () => (session ? { session: { id: "s", ...session }, events: [] } : null),
  }) as unknown as Adapter;

const SAMPLES = [
  "chief-of-staff",
  "agt_01j9k2m3n4p5q6r7s8t9v0wxyz",
  "a",
  "0",
  "x_1",
  "a".repeat(64),
  "a".repeat(65),
  "-lead",
  "_lead",
  "Chief-Of-Staff",
  "agent id",
  "agent.id",
  "claude-code:8c132906-8c3f-4814-870a-afc3d05e1d2e",
  "agent\nid",
  "",
];

describe("agentId (PROTOCOL.md §3)", () => {
  it("reads the owning agent id from SESSIONPIPE_AGENT_ID", () => {
    expect(AGENT_ID_ENV).toBe("SESSIONPIPE_AGENT_ID");
    expect(agentId({ [AGENT_ID_ENV]: "chief-of-staff" })).toBe("chief-of-staff");
    expect(agentId({ [AGENT_ID_ENV]: " agt_01j9k2m3n4\n" })).toBe("agt_01j9k2m3n4");
  });

  it("matches the event and control-command JSON schema patterns identically", () => {
    const eventField = (SCHEMAS.event.properties.session.properties as Record<string, Record<string, unknown>>)
      .agent_id!;
    const cmdField = (SCHEMAS["control-command"].properties as Record<string, Record<string, unknown>>).agent_id!;
    expect(eventField.pattern).toBe(AGENT_ID_RE.source);
    expect(cmdField.pattern).toBe(AGENT_ID_RE.source);
    expect(CONTROL_AGENT_ID_RE.source).toBe(AGENT_ID_RE.source);
    for (const v of SAMPLES) {
      const ok = v !== "" && problems(eventField, v).length === 0;
      expect(agentId({ [AGENT_ID_ENV]: v }) !== undefined, JSON.stringify(v)).toBe(ok);
      expect(problems(cmdField, v).length === 0, JSON.stringify(v)).toBe(ok);
    }
  });

  it("returns undefined when absent, blank, or malformed", () => {
    expect(agentId({})).toBeUndefined();
    expect(agentId({ [AGENT_ID_ENV]: "  " })).toBeUndefined();
    for (const bad of ["Chief", "-x", "_x", "a".repeat(65), "claude-code:abc", "a.b", "a\nb"])
      expect(agentId({ [AGENT_ID_ENV]: bad }), bad).toBeUndefined();
  });
});

describe("readHook stamps agent_id", () => {
  it("stamps agent_id beside other lineage fields and omits it on subagents", () => {
    const all = readHook(
      adapter({}),
      input({
        [AGENT_ID_ENV]: "chief-of-staff",
        [TRIGGERED_BY_ENV]: "card-todo",
        [DELEGATED_BY_ENV]: "codex:a",
        [LAUNCHED_BY_ENV]: "codex:l",
      }),
    );
    expect(all?.session).toEqual({
      id: "s",
      launched_by: "codex:l",
      delegated_by: "codex:a",
      triggered_by: "card-todo",
      agent_id: "chief-of-staff",
    });

    const sub = readHook(adapter({ parent_id: "p" }), input({ [AGENT_ID_ENV]: "chief-of-staff" }));
    expect(sub?.session).toEqual({ id: "s", parent_id: "p" });
    expect(readHook(adapter(null), input({ [AGENT_ID_ENV]: "chief-of-staff" }))).toBeNull();
  });

  it("stamps agent_id across recorded harness fixtures", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const dir = path.join(root, "conformance/harness");
    const first = readdirSync(dir).flatMap((h) => {
      const d = path.join(dir, h);
      if (!statSync(d).isDirectory()) return [];
      for (const f of readdirSync(d)
        .filter((f) => f.endsWith(".json"))
        .sort()) {
        const fx = JSON.parse(readFileSync(path.join(d, f), "utf8"));
        if (fx.expect.length) return [{ file: path.join(h, f), fx }];
      }
      return [];
    });
    for (const { file, fx } of first) {
      const r = readHook(adapterByName(fx.harness)!, {
        argv: fx.input.argv,
        stdin: fx.input.stdin,
        env: { ...fx.input.env, [AGENT_ID_ENV]: "agt_01j9abc123" },
        cwd: fx.input.cwd ?? "/",
      });
      expect(r?.session.agent_id, file).toBe("agt_01j9abc123");
    }
  });
});

describe("filterEvent and OTLP carry session.agent_id", () => {
  const ev: Event = {
    protocol: 1,
    id: "01K6ABCXYZ0123456789ABCD01",
    type: "session.started",
    time: "2026-10-16T12:00:00.000Z",
    tier: 0,
    harness: { name: "claude-code" },
    session: { id: "s1", seq: 0, machine: "dev-mac", agent_id: "chief-of-staff" },
    privacy: { rulesets: [], pii: false },
    data: { source: "startup" },
  };

  it("keeps session.agent_id at tier 0 and with PII reduction enabled", () => {
    expect(filterEvent(ev, 0, false)?.session.agent_id).toBe("chief-of-staff");
    expect(filterEvent(ev, 0, true)?.session.agent_id).toBe("chief-of-staff");
  });

  it("emits sessionpipe.session.agent_id on OTLP logs and spans", () => {
    const logs = toOtlpLogs([ev]);
    const logAttrs = logs.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!.attributes;
    expect(logAttrs).toContainEqual({ key: "sessionpipe.session.agent_id", value: { stringValue: "chief-of-staff" } });

    const traces = toOtlpTraces([ev]);
    const spanAttrs = traces.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes;
    expect(spanAttrs).toContainEqual({ key: "sessionpipe.session.agent_id", value: { stringValue: "chief-of-staff" } });
  });
});
