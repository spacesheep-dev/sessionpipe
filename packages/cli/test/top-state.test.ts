// SPDX-License-Identifier: Apache-2.0
import type { Event } from "@sessionpipe/core";
import { describe, expect, it } from "vitest";
import { KeyParser, parseKeys } from "../src/top/keys.js";
import {
  availableHarnesses,
  capPrompt,
  createTopState,
  extractUsage,
  formatEventSummary,
  MAX_PROMPT_CHARS,
  projectName,
  reduceTopState,
  STALE_RUNNING_MS,
  selectedSession,
  snapshotJson,
  statusCounts,
  visibleSessions,
} from "../src/top/state.js";

const T0 = Date.parse("2026-12-01T12:00:00.000Z");

function ev(overrides: Partial<Event> & { type: string }): Event {
  return {
    protocol: 1,
    id: overrides.id ?? "01TEST00000000000000000001",
    type: overrides.type,
    time: overrides.time ?? new Date(T0).toISOString(),
    tier: overrides.tier ?? 1,
    harness: overrides.harness ?? { name: "claude-code" },
    session: { id: "sess-1", seq: 1, cwd: "~/src/sessionpipe", ...overrides.session },
    privacy: { rulesets: ["secrets@1"], pii: false },
    data: overrides.data ?? {},
  };
}

describe("parseKeys", () => {
  it("maps navigation, filter, sort, detail, help, escape and quit keys", () => {
    expect(parseKeys("\x1b[A")).toEqual([{ kind: "action", action: { type: "move", delta: -1 } }]);
    expect(parseKeys("\x1b[B")).toEqual([{ kind: "action", action: { type: "move", delta: 1 } }]);
    expect(parseKeys("\x1bOA\x1bOB")).toEqual([
      { kind: "action", action: { type: "move", delta: -1 } },
      { kind: "action", action: { type: "move", delta: 1 } },
    ]);
    expect(parseKeys("\x1b[H\x1b[F")).toEqual([
      { kind: "action", action: { type: "selectEdge", edge: "first" } },
      { kind: "action", action: { type: "selectEdge", edge: "last" } },
    ]);
    expect(parseKeys("\x1b[1;5C")).toEqual([]);
    expect(parseKeys("\x1b")).toEqual([{ kind: "action", action: { type: "closeOverlay" } }]);
    expect(parseKeys(Buffer.from("jkgG\r\n dDfF\t0aAsS?qQ\x03z"))).toEqual([
      { kind: "action", action: { type: "move", delta: 1 } },
      { kind: "action", action: { type: "move", delta: -1 } },
      { kind: "action", action: { type: "selectEdge", edge: "first" } },
      { kind: "action", action: { type: "selectEdge", edge: "last" } },
      { kind: "action", action: { type: "toggleDetail" } },
      { kind: "action", action: { type: "toggleDetail" } },
      { kind: "action", action: { type: "toggleDetail" } },
      { kind: "action", action: { type: "toggleDetail" } },
      { kind: "action", action: { type: "toggleDetail" } },
      { kind: "action", action: { type: "cycleHarness" } },
      { kind: "action", action: { type: "cycleHarness" } },
      { kind: "action", action: { type: "cycleHarness" } },
      { kind: "action", action: { type: "setHarness", harness: null } },
      { kind: "action", action: { type: "toggleEnded" } },
      { kind: "action", action: { type: "toggleEnded" } },
      { kind: "action", action: { type: "cycleSort" } },
      { kind: "action", action: { type: "cycleSort" } },
      { kind: "action", action: { type: "toggleHelp" } },
      { kind: "quit" },
      { kind: "quit" },
      { kind: "quit" },
    ]);
  });
});

describe("projectName and extractUsage", () => {
  it("derives readable project labels from cwd or repo URL", () => {
    expect(projectName("~/src/sessionpipe/")).toBe("sessionpipe");
    expect(projectName("~")).toBe("~");
    expect(projectName("/")).toBe("~");
    expect(projectName("C:\\work\\my-app\\")).toBe("my-app");
    expect(projectName(undefined, "https://github.com/org/repo.git")).toBe("repo");
    expect(projectName(undefined, "git@github.com:org/tool.git/")).toBe("tool");
    expect(projectName(undefined, "https://github.com/org/.git")).toBe("—");
    expect(projectName(undefined, "///")).toBe("—");
    expect(projectName()).toBe("—");
  });

  it("extracts incremental and cumulative token & cost counters when present", () => {
    expect(extractUsage({})).toBeNull();
    expect(extractUsage({ usage: [] })).toBeNull();
    expect(
      extractUsage({
        usage: {
          input_tokens: 1000,
          output_tokens: 250,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 100,
        },
        cost_usd: 0.015,
      }),
    ).toEqual({
      usage: { input: 1000, output: 250, cacheRead: 500, cacheWrite: 100, total: 1850, costUsd: 0.015 },
      cumulative: false,
    });
    expect(extractUsage({ prompt_tokens: 50, completion_tokens: 25, total_cost_usd: 0.25 })).toEqual({
      usage: { input: 50, output: 25, total: 75, costUsd: 0.25 },
      cumulative: true,
    });
    expect(extractUsage({ total_tokens: 900 })).toEqual({
      usage: { input: 0, output: 0, total: 900 },
      cumulative: true,
    });
    expect(extractUsage({ cost: 0.02 })).toEqual({
      usage: { input: 0, output: 0, total: 0, costUsd: 0.02 },
      cumulative: false,
    });
  });
});

describe("formatEventSummary", () => {
  it("formats every protocol event type cleanly", () => {
    expect(formatEventSummary(ev({ type: "session.started", data: { source: "resume" } }))).toBe("started (resume)");
    expect(formatEventSummary(ev({ type: "session.started", data: {} }))).toBe("started (startup)");
    expect(formatEventSummary(ev({ type: "session.heartbeat" }))).toBe("heartbeat");
    expect(formatEventSummary(ev({ type: "session.ended", data: { reason: "logout" } }))).toBe("ended (logout)");
    expect(formatEventSummary(ev({ type: "session.ended", data: {} }))).toBe("ended (exit)");
    expect(formatEventSummary(ev({ type: "session.backfill", session: { id: "s", seq: 1, title: "Fix bug" } }))).toBe(
      'backfill "Fix bug"',
    );
    expect(formatEventSummary(ev({ type: "session.backfill" }))).toBe("backfill");
    expect(formatEventSummary(ev({ type: "session.forgotten" }))).toBe("forgotten");
    expect(formatEventSummary(ev({ type: "turn.started", data: { prompt_chars: 42 } }))).toBe(
      "turn started (42 chars)",
    );
    expect(formatEventSummary(ev({ type: "turn.started", data: {} }))).toBe("turn started");
    expect(
      formatEventSummary(ev({ type: "turn.ended", data: { reason: "error", error: "rate_limit", ms: 1200 } })),
    ).toBe("turn error (rate_limit) 1200ms");
    expect(formatEventSummary(ev({ type: "turn.ended", data: {} }))).toBe("turn stop");
    expect(formatEventSummary(ev({ type: "turn.transcript", data: { turn: 2, user: "hello" } }))).toBe(
      'turn #2 "hello"',
    );
    expect(formatEventSummary(ev({ type: "turn.transcript", data: {} }))).toBe("turn #?");
    expect(formatEventSummary(ev({ type: "turn.progress", data: { turn: 3, assistant: "working" } }))).toBe(
      "progress #3 (7 chars)",
    );
    expect(formatEventSummary(ev({ type: "turn.progress", data: {} }))).toBe("progress #? (0 chars)");
    expect(formatEventSummary(ev({ type: "tool.started", data: { tool: "Bash" } }))).toBe("tool Bash");
    expect(formatEventSummary(ev({ type: "tool.started", data: {} }))).toBe("tool ?");
    expect(formatEventSummary(ev({ type: "tool.ended", data: { tool: "Bash", ok: true, ms: 55 } }))).toBe(
      "tool Bash ok 55ms",
    );
    expect(formatEventSummary(ev({ type: "tool.ended", data: { ok: false } }))).toBe("tool ? err");
    expect(formatEventSummary(ev({ type: "files.changed", data: { paths: ["a.ts"] } }))).toBe("changed 1 file");
    expect(formatEventSummary(ev({ type: "files.changed", data: { paths: ["a.ts", "b.ts"] } }))).toBe(
      "changed 2 files",
    );
    expect(formatEventSummary(ev({ type: "files.changed", data: {} }))).toBe("files changed");
    expect(
      formatEventSummary(
        ev({ type: "attention.needed", data: { kind: "permission", tool: "Bash", message: "run rm?" } }),
      ),
    ).toBe("permission Bash: run rm?");
    expect(formatEventSummary(ev({ type: "attention.needed", data: {} }))).toBe("attention");
    expect(formatEventSummary(ev({ type: "attention.cleared", data: { how: "cancelled" } }))).toBe(
      "cleared (cancelled)",
    );
    expect(formatEventSummary(ev({ type: "attention.cleared", data: {} }))).toBe("cleared (answered)");
    expect(formatEventSummary(ev({ type: "subagent.started", data: { agent_type: "research" } }))).toBe(
      "subagent +1 (research)",
    );
    expect(formatEventSummary(ev({ type: "subagent.started", data: {} }))).toBe("subagent +1");
    expect(formatEventSummary(ev({ type: "subagent.ended", data: { agent_type: "research" } }))).toBe(
      "subagent done (research)",
    );
    expect(formatEventSummary(ev({ type: "subagent.ended", data: {} }))).toBe("subagent done");
    expect(formatEventSummary(ev({ type: "context.compacted", data: { trigger: "manual" } }))).toBe(
      "compacted (manual)",
    );
    expect(formatEventSummary(ev({ type: "context.compacted", data: {} }))).toBe("compacted (auto)");
    expect(
      formatEventSummary(ev({ type: "limits.observed", data: { windows: [{ id: "five_hour", used_percent: 42.6 }] } })),
    ).toBe("limits five_hour 43%");
    expect(formatEventSummary(ev({ type: "limits.observed", data: {} }))).toBe("limits observed");
    expect(formatEventSummary(ev({ type: "delegation.started", data: { harness: "codex" } }))).toBe(
      "delegated to codex",
    );
    expect(formatEventSummary(ev({ type: "delegation.started", data: {} }))).toBe("delegated to agent");
    expect(formatEventSummary(ev({ type: "delegation.ended", data: { ok: false } }))).toBe("delegation failed");
    expect(formatEventSummary(ev({ type: "delegation.ended", data: { ok: true } }))).toBe("delegation done");
    expect(formatEventSummary(ev({ type: "custom.event" }))).toBe("custom.event");
  });
});

describe("reduceTopState", () => {
  it("processes full session lifecycle, attention, tools, files, subagents, usage, and limits", () => {
    let s = createTopState({
      machine: "mbp",
      version: "0.19.1",
      now: T0,
      harnessesDetected: ["claude-code", "codex"],
      harnessesHooked: ["claude-code"],
    });
    // Empty events batch is a no-op except clock update.
    s = reduceTopState(s, { type: "events", events: [], now: T0 + 100 });
    expect(s.now).toBe(T0 + 100);

    // Backfill creates an ended historical session and does not spam live ticker.
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 200,
      events: [
        ev({
          type: "session.backfill",
          session: { id: "s1", seq: 1, cwd: "~/work/app", model: "claude-sonnet-4-6", effort: "high", branch: "main" },
          data: {
            started_at: new Date(T0 - 60_000).toISOString(),
            last_at: new Date(T0 - 10_000).toISOString(),
            turns: 2,
          },
        }),
      ],
    });
    expect(s.ticker).toHaveLength(0);
    expect(s.sessions.get("claude-code:s1")?.status).toBe("ended");
    expect(s.sessions.get("claude-code:s1")?.turns).toBe(2);

    // Session starts, heartbeat, turn starts, tool runs, permission needed & cleared.
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 1000,
      events: [
        ev({ type: "session.started", session: { id: "s1", seq: 2 }, time: "not-a-date" }),
        ev({ type: "session.heartbeat", session: { id: "s1", seq: 3 }, time: new Date(T0 + 1100).toISOString() }),
        ev({ type: "turn.started", session: { id: "s1", seq: 4 }, time: new Date(T0 + 1200).toISOString() }),
        ev({
          type: "tool.started",
          session: { id: "s1", seq: 5 },
          data: { tool: "Bash" },
          time: new Date(T0 + 1300).toISOString(),
        }),
        ev({
          type: "attention.needed",
          session: { id: "s1", seq: 6 },
          data: { attention_id: "att-1", kind: "permission", tool: "Bash", message: "npm test" },
          time: new Date(T0 + 1400).toISOString(),
        }),
      ],
    });
    let row = s.sessions.get("claude-code:s1")!;
    expect(row.status).toBe("permission");
    expect(row.attention?.tool).toBe("Bash");
    expect(row.currentTool).toBe("Bash");

    // Progress while waiting for permission preserves permission status.
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 1500,
      events: [
        ev({
          type: "turn.progress",
          session: { id: "s1", seq: 7 },
          data: { turn: 3, user: "run tests", assistant: "running..." },
        }),
        // Tool ended with matching call_id clears attention and marks tool finished.
        ev({
          type: "tool.ended",
          session: { id: "s1", seq: 8 },
          data: {
            tool: "Bash",
            call_id: "att-1",
            ok: true,
            ms: 340,
            usage: { input_tokens: 100, output_tokens: 50 },
            cost_usd: 0.01,
          },
        }),
        // Unmatched tool.ended (e.g. lean hooks only hook PostToolUse) appends cleanly.
        ev({
          type: "tool.ended",
          session: { id: "s1", seq: 9 },
          data: {
            tool: "Edit",
            ok: false,
            error: "conflict",
            usage: {
              input_tokens: 200,
              output_tokens: 100,
              cache_read_input_tokens: 50,
              cache_creation_input_tokens: 25,
            },
            cost_usd: 0.02,
          },
        }),
        ev({
          type: "files.changed",
          session: { id: "s1", seq: 10 },
          data: { paths: Array.from({ length: 14 }, (_, i) => `f${i}.ts`).concat(["f1.ts"]) },
        }),
        ev({ type: "subagent.started", session: { id: "s1", seq: 11 }, data: { agent_id: "sub-1" } }),
        ev({
          type: "attention.needed",
          session: { id: "s1", seq: 12 },
          data: { attention_id: "att-sub", kind: "question", agent_id: "sub-1", message: "which env?" },
        }),
        // Main-thread turn.started leaves subagent attention intact.
        ev({ type: "turn.started", session: { id: "s1", seq: 13 } }),
        ev({ type: "subagent.ended", session: { id: "s1", seq: 14 }, data: { agent_id: "sub-1", background: 0 } }),
        ev({
          type: "limits.observed",
          session: { id: "s1", seq: 15 },
          data: { windows: [{ id: "five_hour", used_percent: 33 }] },
        }),
        ev({
          type: "turn.transcript",
          session: { id: "s1", seq: 16 },
          data: { turn: 4, user: "ship it", assistant: "done!" },
        }),
        ev({ type: "turn.ended", session: { id: "s1", seq: 17 }, data: { reason: "stop", background: 1 } }),
      ],
    });
    row = s.sessions.get("claude-code:s1")!;
    expect(row.status).toBe("running"); // background > 0 keeps running
    expect(row.filesChanged).toHaveLength(12);
    expect(row.filesChanged.at(-1)).toBe("f1.ts");
    expect(row.usage).toEqual({
      input: 300,
      output: 150,
      cacheRead: 50,
      cacheWrite: 25,
      total: 525,
      costUsd: 0.03,
    });
    expect(row.limits).toHaveLength(1);
    expect(row.lastPrompt).toBe("ship it");
    expect(row.lastAssistant).toBe("done!");

    // Turn ended with error sets attention; attention.cleared clears it; session.ended ends it.
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 2000,
      events: [
        ev({
          type: "turn.ended",
          session: { id: "s1", seq: 18 },
          data: { reason: "error", error: "overloaded", ms: 800 },
        }),
      ],
    });
    expect(s.sessions.get("claude-code:s1")?.status).toBe("attention");
    expect(s.sessions.get("claude-code:s1")?.lastTurnMs).toBe(800);

    // Non-matching attention.cleared leaves attention intact; matching clears to idle.
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 2100,
      events: [ev({ type: "attention.cleared", session: { id: "s1", seq: 19 }, data: { attention_id: "other" } })],
    });
    expect(s.sessions.get("claude-code:s1")?.status).toBe("attention");

    s = reduceTopState(s, {
      type: "events",
      now: T0 + 2200,
      events: [
        ev({ type: "attention.cleared", session: { id: "s1", seq: 20 }, data: { how: "answered" } }),
        ev({ type: "turn.progress", session: { id: "s1", seq: 21 }, data: { user: "next" } }),
        ev({ type: "subagent.ended", session: { id: "s1", seq: 22 }, data: {} }),
        ev({ type: "context.compacted", session: { id: "s1", seq: 23 }, data: { trigger: "auto" } }),
        ev({ type: "session.ended", session: { id: "s1", seq: 24 }, data: { reason: "exit" } }),
      ],
    });
    expect(s.sessions.get("claude-code:s1")?.status).toBe("ended");

    // Heartbeat revives ended session; backfill on existing session preserves status; forgotten deletes it.
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 2300,
      events: [
        ev({ type: "session.heartbeat", session: { id: "s1", seq: 25 } }),
        ev({ type: "session.backfill", session: { id: "s1", seq: 26 }, data: { turns: 5 } }),
      ],
    });
    expect(s.sessions.get("claude-code:s1")?.status).toBe("idle");
    expect(s.sessions.get("claude-code:s1")?.turns).toBe(5);

    s = reduceTopState(s, {
      type: "events",
      now: T0 + 2400,
      events: [ev({ type: "session.forgotten", session: { id: "s1", seq: 27 } })],
    });
    expect(s.sessions.size).toBe(0);
  });

  it("handles attention cleared back to running, tool without name, files.changed empty, and ticker/event caps", () => {
    let s = createTopState({ machine: "mbp", version: "0.19.1", now: T0 });
    const events: Event[] = [
      ev({ type: "turn.started", session: { id: "s1", seq: 1 } }),
      ev({ type: "tool.started", session: { id: "s1", seq: 2 }, data: {} }),
      ev({ type: "attention.needed", session: { id: "s1", seq: 3 }, data: {} }),
      ev({ type: "attention.cleared", session: { id: "s1", seq: 4 }, data: {} }),
      ev({ type: "files.changed", session: { id: "s1", seq: 5 }, data: { paths: [] } }),
      ev({ type: "turn.ended", session: { id: "s1", seq: 6 }, data: { reason: "error" } }),
      ev({ type: "turn.started", session: { id: "s1", seq: 7 } }),
      ev({ type: "turn.ended", session: { id: "s1", seq: 8 }, data: { reason: "stop" } }),
      ev({ type: "tool.ended", session: { id: "s1", seq: 9 }, data: {} }),
      ev({ type: "limits.observed", session: { id: "s1", seq: 10 }, data: {} }),
      ev({ type: "turn.transcript", session: { id: "s1", seq: 11 }, data: {} }),
      ev({ type: "subagent.started", session: { id: "s1", seq: 12 } }),
      ev({
        type: "attention.needed",
        session: { id: "s1", seq: 13 },
        data: { attention_id: "a2", kind: "permission", agent_id: "sub-2" },
      }),
      ev({ type: "subagent.ended", session: { id: "s1", seq: 14 }, data: { agent_id: "sub-2" } }),
    ];
    for (let i = 15; i <= 75; i++) {
      events.push(ev({ type: "session.heartbeat", session: { id: "s1", seq: i } }));
    }
    s = reduceTopState(s, { type: "events", events, now: T0 + 5000 });
    expect(s.ticker).toHaveLength(50);
    expect(s.sessions.get("claude-code:s1")?.recentEvents).toHaveLength(25);
  });

  it("merges live registries, daemon state, and staleness transitions", () => {
    let s = createTopState({ machine: "mbp", version: "0.19.1", now: T0 });
    // Registry adds live running, live idle, and ended sessions.
    s = reduceTopState(s, {
      type: "registry",
      now: T0,
      rows: [
        {
          harness: "claude-code",
          id: "live-1",
          live: true,
          pid: 1234,
          cwd: "~/repo",
          status: "running",
          title: "Work",
          turns: 3,
        },
        { harness: "codex", id: "live-2", live: true, cwd: "~/api", branch: "feat", model: "gpt-5" },
        {
          harness: "gemini-cli",
          id: "old-1",
          live: false,
          repo: "https://github.com/a/b",
          startedAt: T0 - 90_000,
          lastAt: T0 - 50_000,
        },
      ],
    });
    expect(s.sessions.get("claude-code:live-1")?.status).toBe("running");
    expect(s.sessions.get("claude-code:live-1")?.pid).toBe(1234);
    expect(s.sessions.get("codex:live-2")?.status).toBe("idle");
    expect(s.sessions.get("gemini-cli:old-1")?.status).toBe("ended");

    // Re-updating existing ended session as live upgrades it; live idle upgrades to running.
    s = reduceTopState(s, {
      type: "registry",
      now: T0 + 1000,
      rows: [
        { harness: "claude-code", id: "live-1", live: true }, // preserves pid
        { harness: "codex", id: "live-2", live: true, status: "busy" },
        { harness: "gemini-cli", id: "old-1", live: true, status: "running" },
      ],
    });
    expect(s.sessions.get("claude-code:live-1")?.pid).toBe(1234);
    expect(s.sessions.get("codex:live-2")?.status).toBe("running");
    expect(s.sessions.get("gemini-cli:old-1")?.status).toBe("running");

    // Daemon status highlights attentions, mid_turn, waiting, sdk; ignores invalid keys; null clears daemon.
    s = reduceTopState(s, {
      type: "daemon",
      now: T0 + 2000,
      daemon: {
        running: true,
        pid: 99,
        version: "0.19.1",
        busy: null,
        midTurn: ["devin:d1", "badkey"],
        waiting: ["gemini-cli:old-2"],
        attentions: [{ session: "claude-code:live-1", id: "att-d" }],
        sdk: ["codex:sdk-1"],
      },
    });
    expect(s.sessions.get("claude-code:live-1")?.status).toBe("permission");
    expect(s.sessions.get("devin:d1")?.status).toBe("running");
    expect(s.sessions.get("codex:sdk-1")?.live).toBe(true);
    // Ended session upgraded to idle when daemon reports it waiting.
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 2100,
      events: [ev({ type: "session.ended", harness: { name: "gemini-cli" }, session: { id: "old-2", seq: 1 } })],
    });
    s = reduceTopState(s, {
      type: "daemon",
      now: T0 + 2200,
      daemon: {
        running: true,
        midTurn: [],
        waiting: ["gemini-cli:old-2"],
        attentions: [],
        sdk: [],
      },
    });
    expect(s.sessions.get("gemini-cli:old-2")?.status).toBe("idle");

    // Registry disappearance ends formerly registryLive sessions and clears stale prompts.
    s = reduceTopState(s, { type: "registry", now: T0 + 3000, rows: [] });
    expect(s.sessions.get("claude-code:live-1")?.status).toBe("ended");
    expect(s.sessions.get("claude-code:live-1")?.attention).toBeUndefined();
    expect(s.sessions.get("codex:live-2")?.status).toBe("ended");

    // Staleness tick drops non-registry running session to idle after STALE_RUNNING_MS.
    s = reduceTopState(s, { type: "tick", now: T0 + 2000 + STALE_RUNNING_MS + 1 });
    expect(s.sessions.get("devin:d1")?.status).toBe("idle");

    s = reduceTopState(s, { type: "daemon", daemon: null, now: T0 + 999999 });
    expect(s.daemon).toBeNull();
  });

  it("supports navigation, sorting, filtering, overlays, and snapshotJson", () => {
    let s = createTopState({ machine: "mbp", version: "0.19.1", now: T0, harnessesDetected: [] });
    // Empty navigation & harness cycle.
    expect(reduceTopState(s, { type: "move", delta: 1 }).selectedKey).toBeNull();
    expect(reduceTopState(s, { type: "selectEdge", edge: "first" }).selectedKey).toBeNull();
    expect(reduceTopState(s, { type: "cycleHarness" }).harnessFilter).toBeNull();
    expect(selectedSession(s)).toBeNull();

    s = reduceTopState(s, {
      type: "events",
      now: T0,
      events: [
        ev({
          type: "turn.started",
          harness: { name: "codex" },
          session: { id: "c1", seq: 1, cwd: "~/b" },
          time: new Date(T0 - 5000).toISOString(),
        }),
        ev({
          type: "attention.needed",
          harness: { name: "claude-code" },
          session: { id: "a1", seq: 1, cwd: "~/a", model: "claude-opus-4-6", title: "Urgent" },
          data: { attention_id: "p1", kind: "permission", tool: "Bash", message: "deploy" },
          time: new Date(T0 - 2000).toISOString(),
        }),
        ev({
          type: "session.ended",
          harness: { name: "gemini-cli" },
          session: { id: "g1", seq: 1, cwd: "~/c" },
          time: new Date(T0 - 1000).toISOString(),
        }),
      ],
    });
    expect(availableHarnesses(s)).toEqual(["claude-code", "codex", "gemini-cli"]);
    // Default sort: status (permission -> running -> ended).
    expect(visibleSessions(s).map((r) => r.key)).toEqual(["claude-code:a1", "codex:c1", "gemini-cli:g1"]);
    expect(selectedSession(s)?.key).toBe("claude-code:a1");

    // Move down, move past end clamps, move up, jump to last/first.
    s = reduceTopState(s, { type: "move", delta: 1 });
    expect(s.selectedKey).toBe("codex:c1");
    s = reduceTopState(s, { type: "selectEdge", edge: "last" });
    expect(s.selectedKey).toBe("gemini-cli:g1");
    s = reduceTopState(s, { type: "selectEdge", edge: "first" });
    expect(s.selectedKey).toBe("claude-code:a1");
    // Move when selectedKey is missing defaults from index 0.
    s = reduceTopState({ ...s, selectedKey: "missing:key" }, { type: "move", delta: 1 });
    expect(s.selectedKey).toBe("codex:c1");
    // selectedSession falls back to list[0] when selectedKey doesn't match.
    expect(selectedSession({ ...s, selectedKey: "missing:key" })?.key).toBe("claude-code:a1");

    // Sort cycles: status -> recent -> harness -> status.
    s = reduceTopState(s, { type: "cycleSort" });
    expect(s.sortBy).toBe("recent");
    expect(visibleSessions(s).map((r) => r.key)).toEqual(["gemini-cli:g1", "claude-code:a1", "codex:c1"]);
    s = reduceTopState(s, { type: "cycleSort" });
    expect(s.sortBy).toBe("harness");
    expect(visibleSessions(s).map((r) => r.key)).toEqual(["claude-code:a1", "codex:c1", "gemini-cli:g1"]);
    s = reduceTopState(s, { type: "cycleSort" });
    expect(s.sortBy).toBe("status");

    // Same status tie-breaking: live before non-live, then lastAt desc, then key asc.
    let tie = createTopState({ machine: "mbp", version: "0.19.1", now: T0 });
    tie = reduceTopState(tie, {
      type: "registry",
      now: T0,
      rows: [
        { harness: "codex", id: "z", live: false, lastAt: T0 },
        { harness: "codex", id: "a", live: false, lastAt: T0 },
      ],
    });
    expect(visibleSessions(tie).map((r) => r.id)).toEqual(["a", "z"]);
    // Live vs non-live with same status.
    tie = reduceTopState(tie, {
      type: "events",
      now: T0,
      events: [
        ev({
          type: "turn.ended",
          harness: { name: "codex" },
          session: { id: "idle-live", seq: 1 },
          time: new Date(T0 - 5000).toISOString(),
        }),
        ev({
          type: "turn.started",
          harness: { name: "codex" },
          session: { id: "idle-stale", seq: 1 },
          time: new Date(T0 - STALE_RUNNING_MS - 10).toISOString(),
        }),
      ],
    });
    expect(
      visibleSessions(tie)
        .slice(0, 2)
        .map((r) => r.id),
    ).toEqual(["idle-live", "idle-stale"]);
    // Reversed insertion order still puts live first.
    let tie2 = createTopState({ machine: "mbp", version: "0.19.1", now: T0 });
    tie2 = reduceTopState(tie2, {
      type: "events",
      now: T0,
      events: [
        ev({
          type: "turn.started",
          harness: { name: "codex" },
          session: { id: "idle-stale", seq: 1 },
          time: new Date(T0 - STALE_RUNNING_MS - 10).toISOString(),
        }),
        ev({
          type: "turn.ended",
          harness: { name: "codex" },
          session: { id: "idle-live", seq: 1 },
          time: new Date(T0 - 5000).toISOString(),
        }),
      ],
    });
    expect(visibleSessions(tie2).map((r) => r.id)).toEqual(["idle-live", "idle-stale"]);

    // Filter cycles through all harnesses and wraps back to null.
    s = reduceTopState(s, { type: "cycleHarness" });
    expect(s.harnessFilter).toBe("claude-code");
    expect(statusCounts(s).total).toBe(1);
    s = reduceTopState(s, { type: "cycleHarness" });
    expect(s.harnessFilter).toBe("codex");
    s = reduceTopState(s, { type: "cycleHarness" });
    expect(s.harnessFilter).toBe("gemini-cli");
    s = reduceTopState(s, { type: "cycleHarness" });
    expect(s.harnessFilter).toBeNull();

    // Toggle ended sessions.
    s = reduceTopState(s, { type: "toggleEnded" });
    expect(visibleSessions(s).map((r) => r.key)).toEqual(["claude-code:a1", "codex:c1"]);
    s = reduceTopState(s, { type: "toggleEnded" });

    // Overlays: help -> closeOverlay closes help -> detail -> closeOverlay closes detail -> filter -> closeOverlay clears filter -> noop.
    s = reduceTopState(s, { type: "setHarness", harness: "claude-code" });
    s = reduceTopState(s, { type: "toggleDetail" });
    s = reduceTopState(s, { type: "toggleHelp" });
    expect(s.showHelp).toBe(true);
    s = reduceTopState(s, { type: "closeOverlay" });
    expect(s.showHelp).toBe(false);
    expect(s.expanded).toBe(true);
    s = reduceTopState(s, { type: "closeOverlay" });
    expect(s.expanded).toBe(false);
    expect(s.harnessFilter).toBe("claude-code");
    s = reduceTopState(s, { type: "closeOverlay" });
    expect(s.harnessFilter).toBeNull();
    expect(reduceTopState(s, { type: "closeOverlay" })).toBe(s);

    // snapshotJson includes all expected fields.
    const json = snapshotJson(s) as {
      machine: string;
      counts: { permission: number; total: number };
      sessions: Record<string, unknown>[];
      recent_events: unknown[];
    };
    expect(json.machine).toBe("mbp");
    expect(json.counts.permission).toBe(1);
    expect(json.counts.total).toBe(3);
    expect(json.sessions).toHaveLength(3);
    expect(json.recent_events.length).toBeGreaterThan(0);

    // Filtered snapshotJson filters recent_events too and covers all optional session fields.
    let rich = createTopState({ machine: "mbp", version: "0.19.1", now: T0, harnessFilter: "claude-code" });
    rich = reduceTopState(rich, {
      type: "registry",
      now: T0,
      rows: [
        { harness: "claude-code", id: "r1", live: true, pid: 777, cwd: "~/app", branch: "dev", model: "m", title: "t" },
      ],
    });
    rich = reduceTopState(rich, {
      type: "events",
      now: T0,
      events: [
        ev({
          type: "tool.started",
          session: { id: "r1", seq: 1, effort: "max" },
          data: { tool: "Bash", usage: { input_tokens: 10, output_tokens: 5 }, cost_usd: 0.01 },
        }),
        ev({ type: "subagent.started", session: { id: "r1", seq: 2 } }),
        ev({ type: "turn.transcript", session: { id: "r1", seq: 3 }, data: { turn: 1, user: "hi" } }),
        ev({ type: "files.changed", session: { id: "r1", seq: 4 }, data: { paths: ["x.ts"] } }),
      ],
    });
    const richSnap = snapshotJson(rich) as { sessions: Record<string, unknown>[] };
    expect(richSnap.sessions[0]?.pid).toBe(777);
    expect(richSnap.sessions[0]?.effort).toBe("max");
    expect(richSnap.sessions[0]?.current_tool).toBe("Bash");
    expect(richSnap.sessions[0]?.subagents).toBe(1);
    expect(richSnap.sessions[0]?.files_changed).toEqual(["x.ts"]);
    expect(richSnap.sessions[0]?.last_prompt).toBe("hi");
    expect(richSnap.sessions[0]?.usage).toBeDefined();
  });

  it("covers edge branches in usage merging, attention clearing, registry revival, and sort tie-breakers", () => {
    let s = createTopState({ machine: "mbp", version: "0.19.1", now: T0 });
    s = reduceTopState(s, {
      type: "events",
      now: T0,
      events: [
        // Whitespace-only title -> str() returns undefined
        ev({ type: "session.backfill", session: { id: "e1", seq: 1, title: "   ", cwd: undefined }, data: {} }),
        // Incremental usage merges: no cache/cost -> cost added -> cost on prev only
        ev({
          type: "tool.ended",
          session: { id: "e1", seq: 2 },
          data: { tool: "A", ok: true, ms: 10, usage: { input_tokens: 10, output_tokens: 5 } },
        }),
        ev({
          type: "tool.ended",
          session: { id: "e1", seq: 3 },
          data: { tool: "B", ok: true, usage: { input_tokens: 20, output_tokens: 10 } },
        }),
        ev({
          type: "tool.ended",
          session: { id: "e1", seq: 4 },
          data: { tool: "C", ok: true, usage: { input_tokens: 5, output_tokens: 5 }, cost_usd: 0.01 },
        }),
        ev({
          type: "tool.ended",
          session: { id: "e1", seq: 5 },
          data: { tool: "D", ok: true, usage: { input_tokens: 5, output_tokens: 5 } },
        }),
        // Matching active tool ended with error and no ms
        ev({ type: "tool.started", session: { id: "e1", seq: 6 }, data: { tool: "Bash" } }),
        ev({ type: "tool.ended", session: { id: "e1", seq: 7 }, data: { tool: "Bash", ok: false, error: "boom" } }),
        // Permission needed + tool.started keeps permission + tool.ended from other agent does NOT clear
        ev({
          type: "attention.needed",
          session: { id: "e1", seq: 8 },
          data: { attention_id: "att-main", kind: "permission", agent_id: "sub-a" },
        }),
        ev({ type: "tool.started", session: { id: "e1", seq: 9 }, data: { tool: "Read" } }),
        ev({ type: "tool.ended", session: { id: "e1", seq: 10 }, data: { tool: "Read", ok: true, agent_id: "sub-b" } }),
        // turn.ended with background > 0 preserves subagent attention
        ev({ type: "turn.ended", session: { id: "e1", seq: 11 }, data: { reason: "stop", background: 1 } }),
        // turn.ended with background === 0 clears subagent attention
        ev({ type: "turn.ended", session: { id: "e1", seq: 12 }, data: { reason: "stop", background: 0 } }),
        // turn.progress without user; files.changed with non-array paths
        ev({ type: "turn.progress", session: { id: "e1", seq: 13 }, data: { assistant: "hello" } }),
        ev({ type: "files.changed", session: { id: "e1", seq: 14 }, data: { paths: "not-an-array" } }),
        ev({ type: "session.ended", session: { id: "e1", seq: 15 }, data: { reason: "exit" } }),
      ],
    });
    expect(s.sessions.get("claude-code:e1")?.usage).toEqual({ input: 40, output: 25, total: 65, costUsd: 0.01 });

    // Registry revives an ended session to idle (live: true, not running)
    s = reduceTopState(s, {
      type: "registry",
      now: T0 + 100,
      rows: [{ harness: "claude-code", id: "e1", live: true }],
    });
    expect(s.sessions.get("claude-code:e1")?.status).toBe("idle");

    // Sort tie-breakers for recent (same lastAt) and harness (same harness)
    s = reduceTopState(s, {
      type: "registry",
      now: T0 + 200,
      rows: [
        { harness: "claude-code", id: "b", live: true, lastAt: T0 + 200 },
        { harness: "claude-code", id: "a", live: true, lastAt: T0 + 200 },
      ],
    });
    expect(
      visibleSessions({ ...s, sortBy: "recent" })
        .slice(0, 2)
        .map((r) => r.id),
    ).toEqual(["a", "b"]);
    expect(visibleSessions({ ...s, sortBy: "harness" }).map((r) => r.id)).toEqual(["a", "b", "e1"]);

    // snapshotJson without cwd (session "a" has no cwd)
    const snap = snapshotJson(s) as { sessions: Record<string, unknown>[] };
    expect(snap.sessions.find((r) => r.id === "a")?.cwd).toBeUndefined();
  });

  it("handles split escape sequences and ignores Alt+key chords in KeyParser", () => {
    const p = new KeyParser();
    // Split Up Arrow: ESC then [A
    expect(p.feed("\x1b")).toEqual([]);
    expect(p.hasPending()).toBe(true);
    expect(p.feed("[A")).toEqual([{ kind: "action", action: { type: "move", delta: -1 } }]);
    expect(p.hasPending()).toBe(false);

    // Split CSI: ESC[ then A (must NOT trigger toggleEnded)
    expect(p.feed("\x1b[")).toEqual([]);
    expect(p.feed("A")).toEqual([{ kind: "action", action: { type: "move", delta: -1 } }]);

    // Split SS3: ESCO then B, and unknown SS3 ESCOZ ignored
    expect(p.feed("\x1bO")).toEqual([]);
    expect(p.feed("B")).toEqual([{ kind: "action", action: { type: "move", delta: 1 } }]);
    expect(p.feed("\x1bOZ")).toEqual([]);

    // Split CSI with parameters: ESC[1;5 then C -> ignored
    expect(p.feed("\x1b[1;5")).toEqual([]);
    expect(p.hasPending()).toBe(true);
    expect(p.feed("C")).toEqual([]);
    expect(p.hasPending()).toBe(false);

    // Overlong malformed CSI (exceeds MAX_ESC_SEQ) is dropped without buffering forever
    expect(p.feed(`\x1b[${"1".repeat(20)}j`)).toEqual([{ kind: "action", action: { type: "move", delta: 1 } }]);
    expect(p.feed(`\x1b[${"1".repeat(14)}`)).toEqual([]);
    expect(p.hasPending()).toBe(false);

    // Unknown single-char CSI (e.g. ESC[C right arrow) ignored
    expect(p.feed("\x1b[C")).toEqual([]);

    // Unrecognized Alt+key chords (ESC + printable) are ignored cleanly
    expect(p.feed("\x1ba\x1bq\x1bf")).toEqual([]);

    // Double Esc emits closeOverlay immediately for the first and buffers the second
    expect(p.feed("\x1b\x1b")).toEqual([{ kind: "action", action: { type: "closeOverlay" } }]);
    expect(p.flush()).toEqual([{ kind: "action", action: { type: "closeOverlay" } }]);

    // Flushing an incomplete CSI sequence discards it silently
    expect(p.feed("\x1b[")).toEqual([]);
    expect(p.flush()).toEqual([]);
  });

  it("sanitizes adversarial OSC/CSI/bidi payloads, redacts secrets, caps prompts, and purges forgotten ticker entries", () => {
    const osc52 = "\x1b]52;c;cHduZWQ=\x07";
    const bidi = "\u202e";
    const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
    let s = createTopState({
      machine: `box${osc52}`,
      version: "0.19.1",
      now: T0,
      harnessesDetected: [`claude-code${osc52}`],
      harnessFilter: `claude-code${bidi}`,
    });
    expect(s.machine).toBe("box");
    expect(s.harnessesDetected).toEqual(["claude-code"]);
    expect(s.harnessFilter).toBe("claude-code");
    expect(createTopState({ machine: "m", version: "1", now: T0, harnessFilter: osc52 }).harnessFilter).toBeNull();

    const hugePrompt = `please rotate ${secret} ${"x".repeat(20_000)}`;
    s = reduceTopState(s, {
      type: "events",
      now: T0,
      events: [
        ev({
          type: "turn.transcript",
          time: `2026-12-01T${osc52}`,
          harness: { name: `claude-code${osc52}` },
          session: { id: `s1${bidi}`, seq: 1, title: `Deploy ${secret} ${osc52}` },
          data: { turn: 1, user: hugePrompt, assistant: `ok ${secret}` },
        }),
        ev({
          type: "session.heartbeat",
          harness: { name: "codex" },
          session: { id: "keep-me", seq: 1 },
        }),
      ],
    });
    const row = s.sessions.get("claude-code:s1")!;
    expect(row.recentEvents[0]?.time).toBe("12:00:00");
    expect(row.title).toContain("[redacted]");
    expect(row.title).not.toContain(secret);
    expect(row.title).not.toContain("\x1b");
    expect(row.lastPrompt).toContain("[redacted]");
    expect(row.lastPrompt).not.toContain(secret);
    expect([...(row.lastPrompt ?? "")].length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(capPrompt(123)).toBeUndefined();

    // JSON snapshot bounds last_prompt and never leaks raw secret or escapes
    const snap = JSON.stringify(snapshotJson(s));
    expect(snap).not.toContain(secret);
    expect(snap).not.toContain("\x1b");
    expect(snap).not.toContain(bidi);

    // Out-of-range clock fallback in formatClock/parseTime
    const sBadClock = reduceTopState(createTopState({ machine: "m", version: "1", now: Number.NaN }), {
      type: "events",
      now: Number.NaN,
      events: [ev({ type: "session.heartbeat", time: "bad", session: { id: "c1", seq: 1 } })],
    });
    expect(sBadClock.sessions.get("claude-code:c1")?.recentEvents[0]?.time).toBe("00:00:00");

    // session.forgotten purges both session and all matching ticker entries
    s = reduceTopState(s, { type: "setHarness", harness: null });
    expect(s.ticker.some((e) => e.harness === "claude-code" && e.session === "s1")).toBe(true);
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 100,
      events: [ev({ type: "session.forgotten", harness: { name: "claude-code" }, session: { id: "s1", seq: 2 } })],
    });
    expect(s.sessions.has("claude-code:s1")).toBe(false);
    expect(s.ticker.some((e) => e.harness === "claude-code" && e.session === "s1")).toBe(false);
    expect(s.ticker.some((e) => e.harness === "codex" && e.session === "keep-me")).toBe(true);
  });

  it("clears daemon attentions when gone and enforces callId & timestamp checks on tool.ended", () => {
    let s = createTopState({ machine: "mbp", version: "0.19.1", now: T0 });
    // Daemon reports attention on s-daemon and s-running (which has an active turn)
    s = reduceTopState(s, {
      type: "events",
      now: T0,
      events: [ev({ type: "turn.started", session: { id: "s-run", seq: 1 }, time: new Date(T0).toISOString() })],
    });
    s = reduceTopState(s, {
      type: "daemon",
      now: T0 + 100,
      daemon: {
        running: true,
        midTurn: ["claude-code:s-run"],
        waiting: [],
        attentions: [
          { session: "claude-code:s-daemon", id: "da-1" },
          { session: "claude-code:s-run", id: "da-2" },
        ],
        sdk: [],
      },
    });
    expect(s.sessions.get("claude-code:s-daemon")?.status).toBe("permission");
    expect(s.sessions.get("claude-code:s-run")?.status).toBe("permission");

    // Next daemon poll removes da-1 and da-2 -> cleared back to idle / running
    s = reduceTopState(s, {
      type: "daemon",
      now: T0 + 200,
      daemon: { running: true, midTurn: ["claude-code:s-run"], waiting: [], attentions: [], sdk: [] },
    });
    expect(s.sessions.get("claude-code:s-daemon")?.status).toBe("idle");
    expect(s.sessions.get("claude-code:s-daemon")?.attention).toBeUndefined();
    expect(s.sessions.get("claude-code:s-run")?.status).toBe("running");

    // Daemon disappearing (null) also clears daemon-sourced attentions
    s = reduceTopState(s, {
      type: "daemon",
      now: T0 + 300,
      daemon: {
        running: true,
        midTurn: [],
        waiting: [],
        attentions: [
          { session: "claude-code:s-daemon", id: "da-3" },
          { session: "claude-code:s-run", id: "da-4" },
        ],
        sdk: [],
      },
    });
    s = reduceTopState(s, { type: "daemon", now: T0 + 400, daemon: null });
    expect(s.sessions.get("claude-code:s-daemon")?.status).toBe("idle");
    expect(s.sessions.get("claude-code:s-run")?.status).toBe("running");

    // tool.ended callId & timestamp matching
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 1000,
      events: [
        ev({
          type: "attention.needed",
          session: { id: "s-perm", seq: 1 },
          time: new Date(T0 + 1000).toISOString(),
          data: { attention_id: "call-2", kind: "permission", tool: "Bash" },
        }),
        // Earlier tool.ended (at < attention.at) must NOT clear
        ev({
          type: "tool.ended",
          session: { id: "s-perm", seq: 2 },
          time: new Date(T0 + 900).toISOString(),
          data: { tool: "Bash", call_id: "call-2", ok: true },
        }),
        // Mismatched call_id on same thread must NOT clear
        ev({
          type: "tool.ended",
          session: { id: "s-perm", seq: 3 },
          time: new Date(T0 + 1100).toISOString(),
          data: { tool: "Read", call_id: "call-1", ok: true },
        }),
      ],
    });
    expect(s.sessions.get("claude-code:s-perm")?.status).toBe("permission");

    // Matching call_id clears it
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 1200,
      events: [
        ev({
          type: "tool.ended",
          session: { id: "s-perm", seq: 4 },
          time: new Date(T0 + 1200).toISOString(),
          data: { tool: "Bash", call_id: "call-2", ok: true },
        }),
      ],
    });
    expect(s.sessions.get("claude-code:s-perm")?.status).toBe("running");

    // Also test non-daemon attention preserved when daemon status updates
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 1300,
      events: [
        ev({
          type: "attention.needed",
          session: { id: "s-perm", seq: 5 },
          time: new Date(T0 + 1300).toISOString(),
          data: { attention_id: "ev-only", kind: "question" },
        }),
      ],
    });
    s = reduceTopState(s, {
      type: "daemon",
      now: T0 + 1400,
      daemon: { running: true, midTurn: [], waiting: [], attentions: [], sdk: [] },
    });
    expect(s.sessions.get("claude-code:s-perm")?.status).toBe("attention");
    // Event attention without call_id on tool.ended clears by matching thread
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 1500,
      events: [
        ev({
          type: "tool.ended",
          session: { id: "s-perm", seq: 6 },
          time: new Date(T0 + 1500).toISOString(),
          data: { tool: "Read", ok: true },
        }),
      ],
    });
    expect(s.sessions.get("claude-code:s-perm")?.status).toBe("running");
  });

  it("handles missing event id, malformed limits.observed windows, session.started during permission, and out-of-range registry timestamps", () => {
    let s = createTopState({ machine: "mbp", version: "0.19.1", now: T0 });
    // Malformed events missing `id` and containing bad limits.observed windows
    s = reduceTopState(s, {
      type: "events",
      now: T0,
      events: [
        {
          ...ev({ type: "attention.needed", session: { id: "m1", seq: 1 }, data: { kind: "permission" } }),
          id: undefined as unknown as string,
        },
        {
          ...ev({ type: "turn.ended", session: { id: "m2", seq: 1 }, data: { reason: "error" } }),
          id: undefined as unknown as string,
        },
        ev({
          type: "limits.observed",
          session: { id: "m1", seq: 2 },
          data: {
            windows: [
              null,
              42,
              { id: 123 },
              { id: "bad", used_percent: Number.NaN },
              { id: "five_hour", used_percent: 55 },
            ],
          },
        }),
        ev({
          type: "limits.observed",
          session: { id: "m2", seq: 2 },
          data: { windows: [null, { bad: true }] },
        }),
      ],
    });
    expect(s.sessions.get("claude-code:m1")?.status).toBe("permission");
    expect(s.sessions.get("claude-code:m1")?.limits).toEqual([{ id: "five_hour", used_percent: 55 }]);
    expect(s.sessions.get("claude-code:m2")?.limits).toBeUndefined();

    // session.started arriving while in permission or attention resets status cleanly to idle (never leaves permission without attention)
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 100,
      events: [
        ev({ type: "session.started", session: { id: "m1", seq: 3 } }),
        ev({ type: "session.started", session: { id: "m2", seq: 3 } }),
      ],
    });
    expect(s.sessions.get("claude-code:m1")?.status).toBe("idle");
    expect(s.sessions.get("claude-code:m1")?.attention).toBeUndefined();
    expect(s.sessions.get("claude-code:m2")?.status).toBe("idle");

    // Out-of-range numeric startedAt/lastAt in registry never throw RangeError in snapshotJson
    s = reduceTopState(s, {
      type: "registry",
      now: T0 + 200,
      rows: [
        { harness: "claude-code", id: "bad-ts", live: true, startedAt: 1e20, lastAt: -1e20 },
        { harness: "claude-code", id: "only-last", live: true, startedAt: Number.NaN, lastAt: T0 + 150 },
        { harness: "claude-code", id: "only-start", live: true, startedAt: T0 + 120, lastAt: Number.NaN },
        { harness: "claude-code", id: "m1", live: true, startedAt: 1e20, lastAt: 1e20 },
      ],
    });
    expect(() => snapshotJson(s)).not.toThrow();
    const snap = snapshotJson(s) as { sessions: { id: string; started_at: string; last_at: string }[] };
    expect(snap.sessions.find((r) => r.id === "bad-ts")?.started_at).toBe(new Date(T0 + 200).toISOString());
    expect(snap.sessions.find((r) => r.id === "only-last")?.started_at).toBe(new Date(T0 + 150).toISOString());
    expect(snap.sessions.find((r) => r.id === "only-start")?.last_at).toBe(new Date(T0 + 120).toISOString());
  });
});
