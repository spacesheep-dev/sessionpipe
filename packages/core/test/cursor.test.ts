// SPDX-License-Identifier: Apache-2.0
// The Cursor adapter: where its hooks go (~/.cursor/hooks.json, version: 1, flat command
// entries), how payloads map, the agent transcript JSONL reader, facts, backfill, and
// Claude Code compatibility guard.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeCode, notClaudeCode } from "../src/adapters/claude-code.js";
import { CURSOR_EVENTS, cursor, cursorConfigDir, cursorDataDir, isCursorPayload } from "../src/adapters/cursor.js";
import type { HookCommand } from "../src/adapters/types.js";
import { readCursor } from "../src/readers/transcripts.js";

const cmd: HookCommand = (a) => ({
  argv: ["/usr/local/bin/node", "/opt/sessionpipe/dist/hook.js", ...a],
  command: `"/usr/local/bin/node" "/opt/sessionpipe/dist/hook.js" ${a.join(" ")}`,
});
const cmd2: HookCommand = (a) => ({
  argv: ["/new/node", "/new/sessionpipe/dist/hook.js", ...a],
  command: `"/new/node" "/new/sessionpipe/dist/hook.js" ${a.join(" ")}`,
});

const CID = "c7d4e2a1-8f30-4b9c-9a12-5e6f7a8b9c0d";
const GID = "gen-20261201-001";
let home: string;
let env: NodeJS.ProcessEnv;
let hooksFile: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "sp-cursor-"));
  env = { HOME: home };
  hooksFile = cursor.configFiles(env)[0] as string;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const common = (event: string, more: Record<string, unknown> = {}) => ({
  conversation_id: CID,
  session_id: CID,
  generation_id: GID,
  model: "claude-opus-4-7-thinking-high",
  model_id: "claude-opus-4-7",
  model_params: [
    { id: "thinking", value: "true" },
    { id: "effort", value: "high" },
  ],
  hook_event_name: event,
  cursor_version: "2026.11.22-e9042b2",
  workspace_roots: ["/Users/dev/projects/app"],
  user_email: null,
  transcript_path: "/Users/dev/.cursor/projects/app/agent-transcripts/c/c.jsonl",
  ...more,
});

const hook = (event: string, payload: unknown, e: Record<string, string | undefined> = {}, cwd = "/elsewhere") =>
  cursor.fromHook({
    argv: ["cursor", event],
    stdin: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: e,
    cwd,
  });

describe("cursor: where it lives", () => {
  it("resolves ~/.cursor, CURSOR_CONFIG_DIR and CURSOR_DATA_DIR", () => {
    expect(cursorConfigDir(env)).toBe(path.join(home, ".cursor"));
    expect(cursorConfigDir({ CURSOR_CONFIG_DIR: "/opt/cursor" })).toBe("/opt/cursor");
    expect(cursorConfigDir({})).toBe(path.join(os.homedir(), ".cursor"));
    expect(typeof cursorConfigDir()).toBe("string");
    expect(cursorDataDir(env)).toBe(path.join(home, ".cursor"));
    expect(cursorDataDir({ ...env, CURSOR_DATA_DIR: "/data/cursor" })).toBe("/data/cursor");
    expect(typeof cursorDataDir()).toBe("string");
    expect(cursor.detect(env)).toBe(false);
    mkdirSync(path.join(home, ".cursor"));
    expect(cursor.detect(env)).toBe(true);
    expect(typeof cursor.detect()).toBe("boolean");
    expect(cursor.configFiles()).toHaveLength(1);
    expect(hooksFile).toBe(path.join(home, ".cursor", "hooks.json"));
    expect(cursor.events).toBe(CURSOR_EVENTS);
  });
});

describe("cursor: install / uninstall / installed", () => {
  it("writes version: 1 and flat command entries per event, and removes the created file cleanly", () => {
    expect(cursor.installed(cmd, env)[0]).toEqual({ file: hooksFile, state: "missing" });
    const r = cursor.install(cmd, env);
    expect(r[0]).toEqual({ file: hooksFile, changed: true, created: true });
    const doc = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(doc.version).toBe(1);
    expect(Object.keys(doc.hooks).sort()).toEqual([...CURSOR_EVENTS].sort());
    expect(doc.hooks.stop[0]).toEqual({
      command: `"/usr/local/bin/node" "/opt/sessionpipe/dist/hook.js" cursor stop`,
      timeout: 5,
    });
    expect(cursor.install(cmd, env)[0]).toEqual({ file: hooksFile, changed: false });
    expect(cursor.installed(cmd, env)[0]).toEqual({ file: hooksFile, state: "current" });
    expect(cursor.installed(cmd2, env)[0]?.state).toBe("stale");

    // Upgrade rewrites in place; uninstall of created file removes it.
    expect(cursor.install(cmd2, env)[0]).toEqual({ file: hooksFile, changed: true, created: false });
    expect(cursor.installed(cmd2, env)[0]).toEqual({ file: hooksFile, state: "current" });
    expect(cursor.uninstall(env, { created: [hooksFile] })[0]?.changed).toBe(true);
    expect(existsSync(hooksFile)).toBe(false);
  });

  it("lean mode omits preToolUse and afterFileEdit, and strips them on reinstall", () => {
    cursor.install(cmd, env);
    const lean = cursor.install(cmd, env, { lean: true });
    expect(lean[0]?.changed).toBe(true);
    const doc = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(doc.hooks.preToolUse).toBeUndefined();
    expect(doc.hooks.afterFileEdit).toBeUndefined();
    expect(doc.hooks.postToolUse).toHaveLength(1);
    expect(cursor.installed(cmd, env, { lean: true })[0]?.state).toBe("current");
    expect(cursor.installed(cmd, env)[0]?.state).toBe("stale");
    // Full installed sees stray events when checked against lean.
    cursor.install(cmd, env);
    expect(cursor.installed(cmd, env, { lean: true })[0]?.state).toBe("stale");
  });

  it("preserves foreign hooks byte-identically and handles malformed/missing configs", () => {
    const before =
      '{\n  "version": 1,\n  "hooks": {\n    "stop": [\n      { "command": "./custom.sh" }\n    ],\n    "workspaceOpen": [\n      { "command": "./ws.sh" }\n    ]\n  }\n}\n';
    mkdirSync(path.dirname(hooksFile), { recursive: true });
    writeFileSync(hooksFile, before);
    cursor.install(cmd, env);
    const mid = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(mid.hooks.stop).toHaveLength(2);
    expect(mid.hooks.workspaceOpen).toEqual([{ command: "./ws.sh" }]);
    cursor.uninstall(env);
    expect(readFileSync(hooksFile, "utf8")).toBe(before);
    // Second uninstall changes nothing.
    expect(cursor.uninstall(env)[0]).toEqual({ file: hooksFile, changed: false });
  });

  it("handles non-plain JSON, missing hooks object, non-array event slots, and missing version", () => {
    // Missing file on uninstall is a no-op.
    expect(cursor.uninstall(env)[0]).toEqual({ file: hooksFile, changed: false });
    mkdirSync(path.dirname(hooksFile), { recursive: true });
    writeFileSync(hooksFile, "{ // comment\n}\n");
    expect(cursor.install(cmd, env)[0]?.skipped).toBe(true);
    expect(cursor.uninstall(env)[0]?.skipped).toBe(true);
    expect(cursor.installed(cmd, env)[0]?.state).toBe("missing");

    // Non-object hooks field on uninstall is a no-op; on install it is replaced.
    writeFileSync(hooksFile, '{"version": 1}\n');
    expect(cursor.uninstall(env)[0]).toEqual({ file: hooksFile, changed: false });

    // Non-array event value and foreign event on lean reinstall.
    writeFileSync(
      hooksFile,
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [{ command: "./foreign.sh" }, { command: cmd(["cursor", "preToolUse"]).command, timeout: 5 }],
          weird: "not-an-array",
          stop: "not-an-array",
        },
      }),
    );
    expect(cursor.install(cmd, env, { lean: true })[0]?.changed).toBe(true);
    const doc = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(doc.hooks.preToolUse).toEqual([{ command: "./foreign.sh" }]);
    expect(doc.hooks.weird).toBe("not-an-array");
    expect(doc.hooks.stop).toHaveLength(1);

    // Removing version makes installed report inactive.
    delete doc.version;
    writeFileSync(hooksFile, JSON.stringify(doc));
    expect(cursor.installed(cmd, env, { lean: true })[0]?.state).toBe("inactive");

    // Uninstall skips non-array values without crashing and leaves foreign keys.
    expect(cursor.uninstall(env)[0]?.changed).toBe(true);
    const after = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(after.hooks.weird).toBe("not-an-array");
    expect(after.hooks.preToolUse).toEqual([{ command: "./foreign.sh" }]);
  });

  it("uses process.env defaults when env is omitted", () => {
    const was = process.env.CURSOR_CONFIG_DIR;
    process.env.CURSOR_CONFIG_DIR = path.join(home, "own");
    try {
      expect(cursor.install(cmd)[0]?.created).toBe(true);
      expect(cursor.installed(cmd)[0]?.state).toBe("current");
      expect(cursor.uninstall()[0]?.changed).toBe(true);
    } finally {
      if (was === undefined) delete process.env.CURSOR_CONFIG_DIR;
      else process.env.CURSOR_CONFIG_DIR = was;
    }
  });
});

describe("cursor: fromHook", () => {
  it("maps every Cursor lifecycle event and session metadata", () => {
    const start = hook("sessionStart", common("sessionStart", { is_background_agent: false }));
    expect(start?.session).toEqual({
      id: CID,
      cwd: "/Users/dev/projects/app",
      model: "claude-opus-4-7",
      effort: "high",
    });
    expect(start?.events).toEqual([
      { type: "session.started", data: { source: "startup" }, harnessEvent: "sessionStart" },
    ]);
    expect(start?.hints?.version).toBe("2026.11.22-e9042b2");
    expect(start?.transcript).toBe("/Users/dev/.cursor/projects/app/agent-transcripts/c/c.jsonl");

    const prompt = hook("beforeSubmitPrompt", common("beforeSubmitPrompt", { prompt: "hello 👋" }));
    expect(prompt?.events).toEqual([
      { type: "turn.started", data: { turn_id: GID, prompt_chars: 7 }, harnessEvent: "beforeSubmitPrompt" },
    ]);
    expect(prompt?.hints?.prompt).toBe("hello 👋");

    const pre = hook(
      "preToolUse",
      common("preToolUse", { tool_name: "Shell", tool_input: { command: "ls" }, tool_use_id: "c1", cwd: "/w" }),
    );
    expect(pre?.session.cwd).toBe("/w");
    expect(pre?.events).toEqual([
      {
        type: "tool.started",
        data: { tool: "Shell", call_id: "c1", turn_id: GID, input: { command: "ls" } },
        harnessEvent: "preToolUse",
      },
    ]);

    const post = hook(
      "postToolUse",
      common("postToolUse", {
        tool_name: "Shell",
        tool_input: { command: "ls" },
        tool_output: '{"ok":true}',
        tool_use_id: "c1",
        duration: 12.6,
      }),
    );
    expect(post?.events).toEqual([
      {
        type: "tool.ended",
        data: {
          tool: "Shell",
          call_id: "c1",
          turn_id: GID,
          ms: 13,
          ok: true,
          input: { command: "ls" },
          output: '{"ok":true}',
        },
        harnessEvent: "postToolUse",
      },
    ]);

    const fail = hook(
      "postToolUseFailure",
      common("postToolUseFailure", {
        tool_name: "Shell",
        tool_input: { command: "bad" },
        tool_use_id: "c2",
        error_message: "exit 1",
        failure_type: "error",
        duration: 50,
      }),
    );
    expect(fail?.events[0]?.data).toMatchObject({ ok: false, error: "exit 1", ms: 50 });

    const failFallback = hook(
      "postToolUseFailure",
      common("postToolUseFailure", { tool_name: "Shell", failure_type: "timeout" }),
    );
    expect(failFallback?.events[0]?.data).toMatchObject({ ok: false, error: "timeout" });

    const edit = hook("afterFileEdit", common("afterFileEdit", { file_path: "/w/a.ts" }));
    expect(edit?.events).toEqual([
      { type: "files.changed", data: { paths: ["/w/a.ts"] }, harnessEvent: "afterFileEdit" },
    ]);

    const subStart = hook("subagentStart", common("subagentStart", { subagent_id: "s1", subagent_type: "explore" }));
    expect(subStart?.events).toEqual([
      { type: "subagent.started", data: { agent_id: "s1", agent_type: "explore" }, harnessEvent: "subagentStart" },
    ]);
    const subStartFallback = hook("subagentStart", common("subagentStart", { tool_call_id: "tc1" }));
    expect(subStartFallback?.events[0]?.data).toEqual({ agent_id: "tc1" });

    const subStop = hook("subagentStop", common("subagentStop", { subagent_type: "explore" }));
    expect(subStop?.events).toEqual([
      { type: "subagent.ended", data: { agent_id: "explore", agent_type: "explore" }, harnessEvent: "subagentStop" },
    ]);
    const subStopId = hook("subagentStop", common("subagentStop", { subagent_id: "s1", tool_call_id: "tc1" }));
    expect(subStopId?.events[0]?.data).toEqual({ agent_id: "s1" });
    const subStopTc = hook("subagentStop", common("subagentStop", { tool_call_id: "tc1" }));
    expect(subStopTc?.events[0]?.data).toEqual({ agent_id: "tc1" });

    expect(hook("preCompact", common("preCompact", { trigger: "manual" }))?.events[0]?.data).toEqual({
      trigger: "manual",
    });
    expect(hook("preCompact", common("preCompact", { trigger: "auto" }))?.events[0]?.data).toEqual({ trigger: "auto" });

    expect(hook("stop", common("stop", { status: "completed" }))?.events[0]?.data).toEqual({
      turn_id: GID,
      reason: "stop",
    });
    expect(hook("stop", common("stop", { status: "aborted" }))?.events[0]?.data).toEqual({
      turn_id: GID,
      reason: "interrupt",
    });
    expect(hook("stop", common("stop", { status: "error" }))?.events[0]?.data).toEqual({
      turn_id: GID,
      reason: "error",
    });

    expect(hook("sessionEnd", common("sessionEnd", { reason: "completed" }))?.events[0]?.data).toEqual({
      reason: "exit",
    });
    expect(hook("sessionEnd", common("sessionEnd", { reason: "user_close" }))?.events[0]?.data).toEqual({
      reason: "exit",
    });
    expect(hook("sessionEnd", common("sessionEnd", { reason: "window_close" }))?.events[0]?.data).toEqual({
      reason: "exit",
    });
    expect(hook("sessionEnd", common("sessionEnd", { reason: "aborted" }))?.events[0]?.data).toEqual({
      reason: "other",
    });
  });

  it("handles fallbacks, invalid payloads, missing optional fields, and env paths", () => {
    expect(hook("stop", "")).toBeNull();
    expect(hook("stop", "not json")).toBeNull();
    expect(hook("stop", "null")).toBeNull();
    expect(hook("stop", { conversation_id: "bad id with spaces" })).toBeNull();
    expect(hook("beforeSubmitPrompt", common("beforeSubmitPrompt"))?.events[0]?.data).toEqual({ turn_id: GID });
    expect(hook("unknownEvent", common("unknownEvent"))).toBeNull();
    expect(cursor.fromHook({ argv: ["cursor"], stdin: JSON.stringify(common("stop")), env: {}, cwd: "/" })).toBeNull();

    // session_id fallback, env fallbacks, unknown/auto model skipped, non-object model_params skipped.
    const r = hook(
      "sessionStart",
      {
        session_id: CID,
        model: "auto",
        model_params: [null, { id: "thinking", value: "true" }],
        transcript_path: null,
      },
      { CURSOR_PROJECT_DIR: "/env-proj", CURSOR_TRANSCRIPT_PATH: "/env/t.jsonl" },
      "/cwd-fallback",
    );
    expect(r?.session).toEqual({ id: CID, cwd: "/env-proj" });
    expect(r?.transcript).toBe("/env/t.jsonl");

    // cwd fallback when neither payload nor env has a path; model slug fallback.
    const r2 = hook("sessionStart", { session_id: CID, model: "gpt-5", workspace_roots: [] }, {}, "/cwd-fallback");
    expect(r2?.session).toEqual({ id: CID, cwd: "/cwd-fallback", model: "gpt-5" });
    expect(r2?.transcript).toBeUndefined();

    // Missing required fields on tool / file / subagent events emit empty events[].
    expect(hook("preToolUse", common("preToolUse"))?.events).toEqual([]);
    expect(hook("postToolUse", common("postToolUse"))?.events).toEqual([]);
    expect(hook("postToolUseFailure", common("postToolUseFailure"))?.events).toEqual([]);
    expect(hook("afterFileEdit", common("afterFileEdit"))?.events).toEqual([]);
    expect(hook("subagentStart", common("subagentStart"))?.events).toEqual([]);
    expect(hook("subagentStop", common("subagentStop"))?.events).toEqual([]);
  });

  it("claude-code adapter ignores Cursor payloads from imported ~/.claude/settings.json hooks", () => {
    const payload = common("Stop");
    expect(isCursorPayload(payload)).toBe(true);
    expect(isCursorPayload({ conversation_id: CID })).toBe(false);
    expect(notClaudeCode(CID, payload)).toBe(true);
    expect(
      claudeCode.fromHook({ argv: ["claude-code", "Stop"], stdin: JSON.stringify(payload), env: {}, cwd: "/" }),
    ).toBeNull();
  });
});

describe("cursor: transcript reader, facts, and backfill", () => {
  it("reads Cursor JSONL transcripts including metadata, <user_query>, tool_use, and turn_ended", () => {
    const lines = [
      JSON.stringify({ type: "metadata", metadata: { overview: "Summary" } }),
      JSON.stringify({
        role: "user",
        message: { content: [{ type: "text", text: "<user_query>\nExplain foo\n</user_query>" }] },
      }),
      JSON.stringify({
        role: "assistant",
        message: {
          content: [
            { type: "text", text: "Foo does bar." },
            { type: "tool_use", name: "Read", input: {} },
          ],
        },
      }),
      JSON.stringify({ type: "turn_ended", status: "success" }),
      JSON.stringify({
        role: "user",
        message: { content: [{ type: "text", text: "<system_reminder>ignored</system_reminder>" }] },
      }),
      JSON.stringify({ role: "user", message: { content: "Second prompt" } }),
      JSON.stringify({ type: "turn_ended", status: "aborted" }),
      JSON.stringify({ role: "user", message: { content: "Third prompt" } }),
      JSON.stringify({ type: "turn_ended", status: "error", error: "rate_limit" }),
      JSON.stringify({ role: "system", message: { content: "skip system" } }),
      JSON.stringify({ role: "assistant", message: { content: [{ type: "tool_use", name: "Shell" }] } }),
      "not json",
      "",
    ];
    const read = readCursor(lines, 0);
    expect(read.ended).toBe(true);
    expect(read.turns).toHaveLength(3);
    expect(read.turns[0]).toMatchObject({ user: "Explain foo", assistant: "Foo does bar." });
    expect(read.turns[1]).toMatchObject({ user: "Second prompt", assistant: "", interrupted: true });
    expect(read.turns[2]).toMatchObject({ user: "Third prompt", assistant: "", failed: true });
    // Reading a missing file returns empty turns.
    expect(cursor.readTranscript(path.join(home, "missing.jsonl"), 3)).toEqual({ turns: [], line: 3 });

    const file = path.join(home, "t.jsonl");
    writeFileSync(file, `${lines.slice(0, 4).join("\n")}\n`);
    expect(cursor.readTranscript(file, 0).turns[0]).toMatchObject({ user: "Explain foo", assistant: "Foo does bar." });
    expect(readCursor(lines.slice(0, 3), 0).ended).toBeUndefined();
  });

  it("gathers facts from hints and transcript, and backfills recent sessions", () => {
    expect(cursor.facts({ id: CID }, undefined, { version: "2026.11.22-e9042b2" }, {} as never)).toEqual({
      harness_version: "2026.11.22-e9042b2",
    });
    expect(cursor.facts({ id: CID }, path.join(home, "missing.jsonl"), {}, {} as never)).toEqual({});

    const projDir = path.join(home, ".cursor", "projects", "Users-dev-projects-app", "agent-transcripts");
    const conv1 = path.join(projDir, CID);
    mkdirSync(conv1, { recursive: true });
    const t1 = path.join(conv1, `${CID}.jsonl`);
    writeFileSync(
      t1,
      [
        JSON.stringify({ type: "metadata", metadata: { overview: "x" } }),
        JSON.stringify({ role: "assistant", message: { content: "before" } }),
        JSON.stringify({ role: "user", message: { content: 42 } }),
        JSON.stringify({
          role: "user",
          message: { content: [{ type: "text", text: "<system_reminder>injected context</system_reminder>" }] },
        }),
        JSON.stringify({
          role: "user",
          message: {
            content: [
              {
                type: "text",
                text: `<user_query>\n${"word ".repeat(25)}\nsecond line\n</user_query>`,
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const facts = cursor.facts({ id: CID }, t1, { version: "2026.11.22" }, {} as never);
    expect(facts.harness_version).toBe("2026.11.22");
    expect(facts.title_source).toBe("first-ask");
    expect(facts.title?.endsWith("…")).toBe(true);
    expect(facts.started_at).toBeGreaterThan(0);
    expect(facts.last_at).toBeGreaterThanOrEqual(facts.started_at!);

    // Second conversation with string content, invalid id dir, and old mtime.
    const conv2 = path.join(projDir, "conv-2");
    mkdirSync(conv2, { recursive: true });
    const t2 = path.join(conv2, "conv-2.jsonl");
    writeFileSync(t2, `${JSON.stringify({ role: "user", message: { content: "Short title" } })}\n`);
    mkdirSync(path.join(projDir, "bad id"), { recursive: true });
    const oldConv = path.join(projDir, "old-conv");
    mkdirSync(oldConv, { recursive: true });
    const tOld = path.join(oldConv, "old-conv.jsonl");
    writeFileSync(tOld, `${JSON.stringify({ role: "user", message: { content: "Old" } })}\n`);
    utimesSync(tOld, new Date(1000), new Date(1000));
    // Missing jsonl inside valid dir is skipped.
    mkdirSync(path.join(projDir, "empty-conv"), { recursive: true });

    // Force t2 newer than t1 for deterministic sort order.
    const now = Date.now();
    utimesSync(t1, new Date(now - 5000), new Date(now - 5000));
    utimesSync(t2, new Date(now), new Date(now));

    const rows = cursor.backfill(now - 60_000, env);
    expect(rows.map((r) => r.session.id)).toEqual(["conv-2", CID]);
    expect(rows[0]?.session.title).toBe("Short title");
    expect(rows[0]?.transcript).toBe(t2);
    // Missing projects dir returns [].
    expect(cursor.backfill(0, { HOME: path.join(home, "nowhere") })).toEqual([]);
    // Default env works too.
    expect(Array.isArray(cursor.backfill(Date.now() + 60_000))).toBe(true);
  });

  it("handles large unclosed <user_query> in linear time and rejects dot session ids", () => {
    const unclosed = `<user_query>${" \n\t ".repeat(5000)}tail`;
    const line = JSON.stringify({ role: "user", message: { content: unclosed } });
    const reply = JSON.stringify({ role: "assistant", message: { content: "ok" } });
    const file = path.join(home, "redos.jsonl");
    writeFileSync(file, `${line}\n${reply}\n`);

    const t0 = performance.now();
    const read = readCursor([line, reply], 0);
    const facts = cursor.facts({ id: CID }, file, {}, {} as never);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(50);
    expect(read.turns[0]?.user).toBe(unclosed);
    expect(facts.title_source).toBe("first-ask");
    expect(hook("sessionStart", { ...common("sessionStart"), conversation_id: ".", session_id: "." })).toBeNull();
    expect(hook("sessionStart", { ...common("sessionStart"), conversation_id: "..", session_id: ".." })).toBeNull();
  });
});
