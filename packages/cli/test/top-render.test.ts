// SPDX-License-Identifier: Apache-2.0
import type { Event } from "@sessionpipe/core";
import { describe, expect, it } from "vitest";
import { cols, makeUi, PLAIN, plain } from "../src/style.js";
import { fit, formatCost, formatTokens, formatUsage, renderTop, shortModel } from "../src/top/render.js";
import { createTopState, reduceTopState } from "../src/top/state.js";

const T0 = Date.parse("2026-12-01T12:00:00.000Z");

const COLOR_UI = makeUi({ isTTY: true, columns: 100, env: { FORCE_COLOR: "1" }, platform: "darwin" });
const ASCII_UI = makeUi({ isTTY: true, columns: 100, env: {}, platform: "win32" });

function ev(overrides: Partial<Event> & { type: string }): Event {
  return {
    protocol: 1,
    id: overrides.id ?? "01TEST00000000000000000001",
    type: overrides.type,
    time: overrides.time ?? new Date(T0).toISOString(),
    tier: 1,
    harness: overrides.harness ?? { name: "claude-code" },
    session: { id: "sess-1", seq: 1, cwd: "~/src/sessionpipe", ...overrides.session },
    privacy: { rulesets: ["secrets@1"], pii: false },
    data: overrides.data ?? {},
  };
}

describe("render helpers", () => {
  it("fits strings cleanly in unicode and ASCII modes and strips ANSI escapes", () => {
    expect(fit("hello", 0, true)).toBe("");
    expect(fit("hello", 10, true)).toBe("hello");
    expect(fit("hello world", 6, true)).toBe("hello…");
    expect(fit("hello world", 6, false)).toBe("hel...");
    expect(fit("hello", 3, false)).toBe("hel");
    expect(fit("\x1b[31mred\x1b[0m\nline2", 20, true)).toBe("red line2");
  });

  it("formats tokens, costs, usage badges, and short model names", () => {
    expect(formatTokens(420)).toBe("420");
    expect(formatTokens(12_400)).toBe("12.4k");
    expect(formatTokens(1_500_000)).toBe("1.5M");
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.004)).toBe("$0.004");
    expect(formatCost(0.12)).toBe("$0.12");
    expect(formatCost(4.5)).toBe("$4.50");
    expect(formatUsage({ input: 500, output: 500, total: 1000, costUsd: 0.05 })).toBe("1.0k tok $0.05");
    expect(formatUsage({ input: 0, output: 0, total: 0, costUsd: 0.01 })).toBe("$0.01");
    expect(formatUsage({ input: 10, output: 20, total: 30 })).toBe("30 tok");
    expect(shortModel("gpt-5", 12, true)).toBe("gpt-5");
    expect(shortModel("claude-sonnet-4-6-20260901", 12, true)).toBe("sonnet-4-6");
    expect(shortModel("claude-very-long-model-name", 10, false)).toBe("very-lo...");
  });
});

describe("renderTop", () => {
  it("renders empty states for no sessions, filtered harness, and hidden ended sessions", () => {
    const empty = createTopState({
      machine: "devbox",
      version: "0.19.1",
      now: T0,
      harnessesDetected: [],
      harnessesHooked: [],
    });
    const out1 = renderTop(empty, PLAIN);
    expect(out1).toContain("sessionpipe top");
    expect(out1).toContain("No coding-agent sessions found yet.");
    expect(out1).toContain("none detected yet");
    expect(out1).toContain("sessionpipe install");

    const hooked = createTopState({
      machine: "devbox",
      version: "0.19.1",
      now: T0,
      harnessesDetected: ["claude-code"],
      harnessesHooked: ["claude-code"],
    });
    expect(renderTop(hooked, PLAIN)).not.toContain("sessionpipe install");

    const filtered = createTopState({
      machine: "devbox",
      version: "0.19.1",
      now: T0,
      harnessFilter: "codex",
    });
    expect(renderTop(filtered, PLAIN)).toContain('No sessions for "codex"');

    let endedOnly = createTopState({ machine: "devbox", version: "0.19.1", now: T0, showEnded: false });
    endedOnly = reduceTopState(endedOnly, {
      type: "events",
      now: T0,
      events: [ev({ type: "session.ended", session: { id: "e1", seq: 1 } })],
    });
    expect(renderTop(endedOnly, PLAIN)).toContain("1 ended hidden");
  });

  it("renders all session states, attention banner (including +N more), colours, and ASCII fallback", () => {
    let s = createTopState({
      machine: "mbp",
      version: "0.19.1",
      now: T0 + 15_000,
      harnessesDetected: ["claude-code", "codex", "gemini-cli", "antigravity", "devin", "grok-build", "autopilot"],
      harnessesHooked: ["claude-code"],
    });
    s = reduceTopState(s, {
      type: "daemon",
      now: T0 + 15_000,
      daemon: { running: true, pid: 50, midTurn: [], waiting: [], attentions: [], sdk: [] },
    });
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 15_000,
      events: [
        // 1. Permission with tool & message
        ev({
          type: "attention.needed",
          harness: { name: "claude-code" },
          session: { id: "p1", seq: 1, cwd: "~/app", branch: "main", model: "claude-sonnet-4-6" },
          data: { attention_id: "a1", kind: "permission", tool: "Bash", message: "rm -rf dist" },
          time: new Date(T0).toISOString(),
        }),
        // 2. Permission without tool or message
        ev({
          type: "attention.needed",
          harness: { name: "codex" },
          session: { id: "p2", seq: 1, cwd: "~/api" },
          data: { attention_id: "a2", kind: "permission" },
          time: new Date(T0 + 1000).toISOString(),
        }),
        // 3. Attention (question) -> triggers "+1 more waiting for input"
        ev({
          type: "attention.needed",
          harness: { name: "gemini-cli" },
          session: { id: "q1", seq: 1, cwd: "~/web" },
          data: { attention_id: "a3", kind: "question", message: "Deploy?" },
          time: new Date(T0 + 2000).toISOString(),
        }),
        // 4. Attention without message
        ev({
          type: "attention.needed",
          harness: { name: "devin" },
          session: { id: "q2", seq: 1, cwd: "~/ops" },
          data: { attention_id: "a4", kind: "elicitation" },
          time: new Date(T0 + 2500).toISOString(),
        }),
        // 5. Running with active tool, subagents, usage
        ev({
          type: "turn.started",
          harness: { name: "claude-code" },
          session: { id: "r1", seq: 1, cwd: "~/core", model: "claude-opus-4-6" },
          time: new Date(T0 + 3000).toISOString(),
        }),
        ev({
          type: "tool.started",
          harness: { name: "claude-code" },
          session: { id: "r1", seq: 2 },
          data: { tool: "Edit", usage: { input_tokens: 4000, output_tokens: 1000 }, cost_usd: 0.08 },
          time: new Date(T0 + 4000).toISOString(),
        }),
        ev({
          type: "subagent.started",
          harness: { name: "claude-code" },
          session: { id: "r1", seq: 3 },
          time: new Date(T0 + 4500).toISOString(),
        }),
        // 6. Running with lastPrompt
        ev({
          type: "turn.progress",
          harness: { name: "antigravity" },
          session: { id: "r2", seq: 1, cwd: "~/mobile" },
          data: { turn: 0, user: "refactor nav" },
          time: new Date(T0 + 5000).toISOString(),
        }),
        // 7. Running with title only
        ev({
          type: "turn.started",
          harness: { name: "grok-build" },
          session: { id: "r3", seq: 1, cwd: "~/ml", title: "Train eval" },
          time: new Date(T0 + 5500).toISOString(),
        }),
        // 8. Running bare (no prompt, no title, no tool)
        ev({
          type: "turn.started",
          harness: { name: "autopilot" },
          session: { id: "r4", seq: 1, cwd: "~/auto" },
          time: new Date(T0 + 6000).toISOString(),
        }),
        // 9. Idle with toolCount only
        ev({
          type: "tool.ended",
          harness: { name: "codex" },
          session: { id: "i1", seq: 1, cwd: "~/cli" },
          data: { tool: "Read", ok: true },
          time: new Date(T0 + 6500).toISOString(),
        }),
        // 10. Idle with 1 turn
        ev({
          type: "turn.started",
          harness: { name: "codex" },
          session: { id: "i2", seq: 1, cwd: "~/docs" },
          time: new Date(T0 + 6600).toISOString(),
        }),
        ev({
          type: "turn.ended",
          harness: { name: "codex" },
          session: { id: "i2", seq: 2 },
          data: { reason: "stop" },
          time: new Date(T0 + 6700).toISOString(),
        }),
        // 11. Idle with prompt
        ev({
          type: "turn.transcript",
          harness: { name: "codex" },
          session: { id: "i3", seq: 1, cwd: "~/sdk" },
          data: { turn: 2, user: "add types" },
          time: new Date(T0 + 6800).toISOString(),
        }),
        // 12. Idle ready (no title/prompt/turns/tools)
        ev({
          type: "session.started",
          harness: { name: "codex" },
          session: { id: "i4", seq: 1, cwd: "~/blank" },
          time: new Date(T0 + 6900).toISOString(),
        }),
        // 13. Ended with 2 tools
        ev({
          type: "tool.ended",
          harness: { name: "claude-code" },
          session: { id: "e1", seq: 1, cwd: "~/done" },
          data: { tool: "Read", ok: true },
          time: new Date(T0 + 7000).toISOString(),
        }),
        ev({
          type: "tool.ended",
          harness: { name: "claude-code" },
          session: { id: "e1", seq: 2 },
          data: { tool: "Write", ok: true },
          time: new Date(T0 + 7100).toISOString(),
        }),
        ev({
          type: "session.ended",
          harness: { name: "claude-code" },
          session: { id: "e1", seq: 3 },
          time: new Date(T0 + 7200).toISOString(),
        }),
      ],
    });

    // Wide colour snapshot
    const wide = renderTop(s, COLOR_UI, { width: 130, interactive: false });
    expect(wide).toContain("\x1b[");
    const widePlain = plain(wide);
    expect(widePlain).toContain("daemon on");
    expect(widePlain).toContain("! 2 perm");
    expect(widePlain).toContain("! 2 wait");
    expect(widePlain).toContain("! PERMISSION");
    expect(widePlain).toContain("+2 more waiting for input");
    expect(widePlain).toContain("app (main)");
    expect(widePlain).toContain("▶ Edit (+1 sub)");
    expect(widePlain).toContain("5.0k tok $0.08");
    expect(widePlain).toContain("LIVE EVENTS");

    // Narrow interactive with scrolling & ASCII fallback
    const ascii = renderTop(s, ASCII_UI, { width: 65, height: 18, interactive: true });
    const asciiPlain = plain(ascii);
    expect(asciiPlain).toContain("> ! PERM");
    expect(asciiPlain).toContain("showing 1-");
    expect(asciiPlain).not.toContain("MODEL");
    expect(asciiPlain).toContain("enter detail");
    expect(asciiPlain.split("\n")).toHaveLength(18);

    // Full ASCII snapshot includes * RUN and √ DONE
    const asciiFull = plain(renderTop(s, ASCII_UI, { width: 100, interactive: false }));
    expect(asciiFull).toContain("* RUN");
    expect(asciiFull).toContain("√ DONE");
  });

  it("renders expanded session detail view (rich and minimal) and help overlay", () => {
    let s = createTopState({ machine: "mbp", version: "0.19.1", now: T0 + 10_000 });
    s = reduceTopState(s, {
      type: "registry",
      now: T0,
      rows: [
        {
          harness: "claude-code",
          id: "detail-1",
          live: true,
          pid: 4242,
          cwd: "~/repo",
          branch: "feat",
          repo: "https://github.com/a/b",
        },
      ],
    });
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 10_000,
      events: [
        ev({
          type: "turn.started",
          session: { id: "detail-1", seq: 1, model: "claude-sonnet-4-6", effort: "high", title: "Ship top" },
          time: new Date(T0).toISOString(),
        }),
        ev({
          type: "tool.started",
          session: { id: "detail-1", seq: 2 },
          data: { tool: "Read" },
          time: new Date(T0 + 100).toISOString(),
        }),
        ev({
          type: "tool.ended",
          session: { id: "detail-1", seq: 3 },
          data: {
            tool: "Read",
            ok: true,
            ms: 15,
            usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 300 },
            cost_usd: 0.02,
          },
          time: new Date(T0 + 200).toISOString(),
        }),
        ev({
          type: "tool.ended",
          session: { id: "detail-1", seq: 4 },
          data: { tool: "Edit", ok: false },
          time: new Date(T0 + 300).toISOString(),
        }),
        ev({
          type: "tool.started",
          session: { id: "detail-1", seq: 5 },
          data: { tool: "Bash" },
          time: new Date(T0 + 400).toISOString(),
        }),
        ev({
          type: "attention.needed",
          session: { id: "detail-1", seq: 6 },
          data: { attention_id: "a1", kind: "permission", tool: "Bash", message: "run deploy" },
          time: new Date(T0 + 500).toISOString(),
        }),
        ev({
          type: "files.changed",
          session: { id: "detail-1", seq: 7 },
          data: { paths: ["src/top.ts", "src/cli.ts"] },
          time: new Date(T0 + 600).toISOString(),
        }),
        ev({
          type: "limits.observed",
          session: { id: "detail-1", seq: 8 },
          data: { windows: [{ id: "five_hour", used_percent: 25 }] },
          time: new Date(T0 + 700).toISOString(),
        }),
        ev({
          type: "turn.transcript",
          session: { id: "detail-1", seq: 9 },
          data: { turn: 1, user: "build sessionpipe top" },
          time: new Date(T0 + 800).toISOString(),
        }),
        ev({ type: "subagent.started", session: { id: "detail-1", seq: 10 } }),
        ev({ type: "subagent.started", session: { id: "detail-1", seq: 11 } }),
      ],
    });
    s = reduceTopState(s, { type: "toggleDetail" });

    // Non-interactive expanded detail
    const snapDetail = renderTop(s, PLAIN, { width: 100, interactive: false });
    expect(snapDetail).toContain("SESSION DETAIL");
    expect(snapDetail).toContain("pid 4242");
    expect(snapDetail).toContain("effort high");
    expect(snapDetail).toContain("2 subagents");
    expect(snapDetail).toContain("Ship top");
    expect(snapDetail).toContain("permission: Bash — run deploy");
    expect(snapDetail).toContain("in 1.0k · out 200 · cache 300 · $0.02");
    expect(snapDetail).toContain("five_hour 25%");
    expect(snapDetail).toContain("build sessionpipe top");
    expect(snapDetail).toContain("src/top.ts, src/cli.ts");
    expect(snapDetail).toContain("recent events:");

    // Interactive expanded detail in ASCII mode (hits > / x / + tool marks and detail footer)
    const asciiDetail = plain(renderTop(s, ASCII_UI, { width: 100, height: 30, interactive: true }));
    expect(asciiDetail).toContain("enter/esc back");
    expect(asciiDetail).toContain("> Bash");
    expect(asciiDetail).toContain("x Edit");
    expect(asciiDetail).toContain("+ Read");

    // Minimal session detail (no cwd, no model, no attention tool/msg, no optional sections)
    let min = createTopState({ machine: "m", version: "0.19.1", now: T0 });
    min = reduceTopState(min, {
      type: "events",
      now: T0,
      events: [
        ev({
          type: "attention.needed",
          session: { id: "m1", seq: 1, cwd: undefined },
          data: { kind: "question" },
        }),
      ],
    });
    min = reduceTopState(min, { type: "toggleDetail" });
    const minOut = renderTop(min, PLAIN, { width: 80, interactive: false });
    expect(minOut).toContain("model unknown");
    expect(minOut).toContain("waiting for response");

    // Help overlay in both interactive and non-interactive modes (plus ASCII mode)
    const helpState = reduceTopState(s, { type: "toggleHelp" });
    expect(renderTop(helpState, PLAIN, { width: 80, interactive: false })).toContain("Keyboard shortcuts");
    expect(plain(renderTop(helpState, ASCII_UI, { width: 80, interactive: false }))).toContain("j / k");
    const helpInteractive = renderTop(helpState, PLAIN, { width: 80, height: 20, interactive: true });
    expect(helpInteractive).toContain("Keyboard shortcuts");
    expect(helpInteractive.split("\n")).toHaveLength(20);
  });

  it("renders interactive empty ticker, narrow spread fallback, and strips untrusted escape codes", () => {
    let s = createTopState({ machine: "very-long-machine-name-for-overflow-test", version: "0.19.1", now: T0 });
    s = reduceTopState(s, {
      type: "registry",
      now: T0,
      rows: [{ harness: "claude-code", id: "x1", live: true, title: "\x1b[2J\x1b]0;pwn\x07Safe Title" }],
    });
    const out = renderTop(s, PLAIN, { width: 50, height: 14, interactive: true });
    expect(out).not.toContain("\x1b[2J");
    expect(out).toContain("Safe Title");
    expect(out).toContain("No live events yet");
    // Unselected row index fallback in renderTable when selectedKey doesn't match
    const out2 = renderTop({ ...s, selectedKey: "none:none" }, PLAIN, { width: 80, height: 14, interactive: true });
    expect(out2).toContain("Safe Title");
  });

  it("covers singular/plural detail counts, filtered ticker with attention, bare running turns=0, and finite ui.width default", () => {
    let s = createTopState({ machine: "m", version: "0.19.1", now: T0 });
    // Registry running session with turns === 0 and no title/prompt -> "turn #1"
    s = reduceTopState(s, {
      type: "registry",
      now: T0,
      rows: [{ harness: "codex", id: "reg-run", live: true, status: "running" }],
    });
    // Idle session with 2 turns (plural) and no title/prompt
    s = reduceTopState(s, {
      type: "events",
      now: T0,
      events: [
        ev({ type: "turn.started", harness: { name: "claude-code" }, session: { id: "t2", seq: 1 } }),
        ev({
          type: "turn.ended",
          harness: { name: "claude-code" },
          session: { id: "t2", seq: 2 },
          data: { reason: "stop" },
        }),
        ev({ type: "turn.started", harness: { name: "claude-code" }, session: { id: "t2", seq: 3 } }),
        ev({
          type: "turn.ended",
          harness: { name: "claude-code" },
          session: { id: "t2", seq: 4 },
          data: { reason: "stop" },
        }),
        // Single tool, single subagent, usage without cache/cost, attention event in ticker
        ev({
          type: "tool.ended",
          harness: { name: "claude-code" },
          session: { id: "s1", seq: 1 },
          data: { tool: "Read", ok: true, usage: { input_tokens: 10, output_tokens: 5 } },
        }),
        ev({ type: "subagent.started", harness: { name: "claude-code" }, session: { id: "s1", seq: 2 } }),
        ev({
          type: "attention.needed",
          harness: { name: "claude-code" },
          session: { id: "s1", seq: 3 },
          data: { attention_id: "a1", kind: "permission", tool: "Bash", message: "ls" },
        }),
      ],
    });

    // Uses ui.width when opts.width is omitted; renders filtered ticker with attention highlight
    const filtered = reduceTopState(s, { type: "setHarness", harness: "claude-code" });
    const outFiltered = plain(renderTop(filtered, COLOR_UI));
    expect(outFiltered).toContain("2 turns");
    expect(outFiltered).toContain("permission Bash: ls");

    // Unfiltered includes reg-run ("turn #1")
    expect(plain(renderTop(s, COLOR_UI))).toContain("turn #1");

    // Expanded detail on s1 with 1 tool, 1 subagent, usage without cache/cost, and tight height (remaining < 2)
    const detail = reduceTopState(filtered, { type: "toggleDetail" });
    const detailWide = plain(renderTop(detail, PLAIN, { width: 90, interactive: false }));
    expect(detailWide).toContain("1 tool");
    expect(detailWide).toContain("1 subagent");
    expect(detailWide).toContain("in 10 · out 5");
    expect(detailWide).not.toContain("cache");

    const detailTight = plain(renderTop(detail, PLAIN, { width: 90, height: 12, interactive: true }));
    expect(detailTight).toContain("SESSION DETAIL");
    expect(detailTight).not.toContain("recent events:");
  });

  it("never exceeds viewport width or height at narrow 40x12 and 50x15 terminals and replaces tabs", () => {
    expect(fit("a\tb\tc", 10, true)).toBe("a b c");

    let s = createTopState({
      machine: "my-very-long-workstation-hostname.local",
      version: "0.19.1",
      now: T0 + 15_000,
      harnessesDetected: ["claude-code", "codex", "gemini-cli"],
    });
    s = reduceTopState(s, {
      type: "events",
      now: T0 + 15_000,
      events: [
        ev({
          type: "attention.needed",
          harness: { name: "claude-code" },
          session: {
            id: "s-long-id-1234567890",
            seq: 1,
            cwd: "~/work/very-long-project-folder",
            title: "Tab\tTitle\tHere",
          },
          data: { attention_id: "a1", kind: "permission", tool: "Bash", message: "run\tlong command with args" },
        }),
        ev({
          type: "attention.needed",
          harness: { name: "codex" },
          session: { id: "s2", seq: 1, cwd: "~/api" },
          data: { attention_id: "a2", kind: "question", message: "which branch?" },
        }),
        ev({
          type: "turn.started",
          harness: { name: "gemini-cli" },
          session: { id: "s3", seq: 1, cwd: "~/web" },
        }),
      ],
    });

    for (const [width, height] of [
      [40, 12],
      [50, 15],
      [60, 18],
    ] as const) {
      for (const variant of [
        s,
        reduceTopState(s, { type: "toggleDetail" }),
        reduceTopState(s, { type: "toggleHelp" }),
      ]) {
        const frame = renderTop(variant, COLOR_UI, { width, height, interactive: true });
        expect(frame).not.toContain("\t");
        const lines = frame.split("\n");
        expect(lines.length).toBeLessThanOrEqual(height);
        for (const line of lines) {
          expect(cols(line)).toBeLessThanOrEqual(width);
        }
      }
    }

    // Narrow 40x12 ticker with attention event + non-attention event (exercises compact ticker branch)
    const tickerOnly = reduceTopState(createTopState({ machine: "m", version: "1", now: T0 }), {
      type: "events",
      now: T0,
      events: [
        ev({ type: "session.heartbeat", session: { id: "s1", seq: 1 } }),
        ev({ type: "attention.needed", session: { id: "s1", seq: 2 }, data: { kind: "permission", message: "ok?" } }),
      ],
    });
    const narrowTicker = renderTop(tickerOnly, COLOR_UI, { width: 40, height: 15, interactive: true });
    for (const line of narrowTicker.split("\n")) expect(cols(line)).toBeLessThanOrEqual(40);
    expect(plain(narrowTicker)).toContain("permission: ok?");

    // Defensive render guard: status=permission with missing attention never crashes banner
    const brokenPerm = createTopState({ machine: "m", version: "1", now: T0 });
    brokenPerm.sessions.set("claude-code:x", {
      key: "claude-code:x",
      harness: "claude-code",
      id: "x",
      status: "permission",
      live: true,
      registryLive: false,
      project: "p",
      startedAt: T0,
      lastAt: T0,
      turns: 0,
      recentTools: [],
      toolCount: 0,
      filesChanged: [],
      subagents: 0,
      recentEvents: [],
    });
    expect(plain(renderTop(brokenPerm, PLAIN, { width: 80, interactive: false }))).not.toContain("! PERMISSION");
  });
});
