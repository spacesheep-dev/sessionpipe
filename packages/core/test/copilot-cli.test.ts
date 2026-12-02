// SPDX-License-Identifier: Apache-2.0
// The GitHub Copilot CLI adapter: where its hooks go (~/.copilot/hooks/sessionpipe.json,
// version: 1, flat command entries with timeoutSec), how camelCase and snake_case payloads
// map, the events.jsonl transcript reader, facts, and backfill.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COPILOT_EVENTS, copilotCli, copilotHome } from "../src/adapters/copilot-cli.js";
import type { HookCommand } from "../src/adapters/types.js";
import { readCopilot } from "../src/readers/transcripts.js";

const cmd: HookCommand = (a) => ({
  argv: ["/usr/local/bin/node", "/opt/sessionpipe/dist/hook.js", ...a],
  command: `"/usr/local/bin/node" "/opt/sessionpipe/dist/hook.js" ${a.join(" ")}`,
});
const cmd2: HookCommand = (a) => ({
  argv: ["/new/node", "/new/sessionpipe/dist/hook.js", ...a],
  command: `"/new/node" "/new/sessionpipe/dist/hook.js" ${a.join(" ")}`,
});

const SID = "9b2f4e10-3a7c-4d8e-b512-6f0a1b2c3d4e";
let home: string;
let env: NodeJS.ProcessEnv;
let hooksFile: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "sp-copilot-"));
  env = { HOME: home };
  hooksFile = copilotCli.configFiles(env)[0] as string;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const base = (more: Record<string, unknown> = {}) => ({
  sessionId: SID,
  timestamp: 1796150400000,
  cwd: "/Users/dev/projects/app",
  ...more,
});

const hook = (event: string, payload: unknown, e: Record<string, string | undefined> = {}, cwd = "/elsewhere") =>
  copilotCli.fromHook({
    argv: ["copilot-cli", event],
    stdin: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: e,
    cwd,
  });

describe("copilot-cli: where it lives", () => {
  it("resolves ~/.copilot or COPILOT_HOME", () => {
    expect(copilotHome(env)).toBe(path.join(home, ".copilot"));
    expect(copilotHome({ COPILOT_HOME: "/opt/copilot" })).toBe("/opt/copilot");
    expect(copilotHome({})).toBe(path.join(os.homedir(), ".copilot"));
    expect(typeof copilotHome()).toBe("string");
    expect(copilotCli.detect(env)).toBe(false);
    mkdirSync(path.join(home, ".copilot"));
    expect(copilotCli.detect(env)).toBe(true);
    expect(typeof copilotCli.detect()).toBe("boolean");
    expect(copilotCli.configFiles()).toHaveLength(1);
    expect(hooksFile).toBe(path.join(home, ".copilot", "hooks", "sessionpipe.json"));
    expect(copilotCli.events).toBe(COPILOT_EVENTS);
  });
});

describe("copilot-cli: install / uninstall / installed", () => {
  it("writes version: 1 and flat command entries with timeoutSec, and removes the created file", () => {
    expect(copilotCli.installed(cmd, env)[0]).toEqual({ file: hooksFile, state: "missing" });
    const r = copilotCli.install(cmd, env);
    expect(r[0]).toEqual({ file: hooksFile, changed: true, created: true });
    const doc = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(doc.version).toBe(1);
    expect(Object.keys(doc.hooks).sort()).toEqual([...COPILOT_EVENTS].sort());
    expect(doc.hooks.agentStop[0]).toEqual({
      type: "command",
      command: `"/usr/local/bin/node" "/opt/sessionpipe/dist/hook.js" copilot-cli agentStop`,
      timeoutSec: 5,
    });
    expect(doc.hooks.notification[0].matcher).toBe("permission_prompt|elicitation_dialog|agent_idle");
    expect(copilotCli.install(cmd, env)[0]).toEqual({ file: hooksFile, changed: false });
    expect(copilotCli.installed(cmd, env)[0]).toEqual({ file: hooksFile, state: "current" });
    expect(copilotCli.installed(cmd2, env)[0]?.state).toBe("stale");

    expect(copilotCli.install(cmd2, env)[0]).toEqual({ file: hooksFile, changed: true, created: false });
    expect(copilotCli.installed(cmd2, env)[0]).toEqual({ file: hooksFile, state: "current" });
    expect(copilotCli.uninstall(env, { created: [hooksFile] })[0]?.changed).toBe(true);
    expect(existsSync(hooksFile)).toBe(false);
  });

  it("lean mode omits preToolUse and strips it on reinstall", () => {
    copilotCli.install(cmd, env);
    expect(copilotCli.install(cmd, env, { lean: true })[0]?.changed).toBe(true);
    const doc = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(doc.hooks.preToolUse).toBeUndefined();
    expect(doc.hooks.postToolUse).toHaveLength(1);
    expect(copilotCli.installed(cmd, env, { lean: true })[0]?.state).toBe("current");
    expect(copilotCli.installed(cmd, env)[0]?.state).toBe("stale");
    copilotCli.install(cmd, env);
    expect(copilotCli.installed(cmd, env, { lean: true })[0]?.state).toBe("stale");
  });

  it("preserves foreign hooks byte-identically and handles disableAllHooks, bad JSON, and bad version", () => {
    expect(copilotCli.uninstall(env)[0]).toEqual({ file: hooksFile, changed: false });
    const before =
      '{\n  "version": 1,\n  "hooks": {\n    "agentStop": [\n      { "type": "command", "bash": "./custom.sh" }\n    ]\n  }\n}\n';
    mkdirSync(path.dirname(hooksFile), { recursive: true });
    writeFileSync(hooksFile, before);
    copilotCli.install(cmd, env);
    copilotCli.uninstall(env);
    expect(readFileSync(hooksFile, "utf8")).toBe(before);
    expect(copilotCli.uninstall(env)[0]).toEqual({ file: hooksFile, changed: false });

    // Non-plain JSON is never touched.
    writeFileSync(hooksFile, "{ // comment\n}\n");
    expect(copilotCli.install(cmd, env)[0]?.skipped).toBe(true);
    expect(copilotCli.uninstall(env)[0]?.skipped).toBe(true);
    expect(copilotCli.installed(cmd, env)[0]?.state).toBe("missing");

    // Missing hooks object on uninstall is a no-op.
    writeFileSync(hooksFile, '{"version": 1}\n');
    expect(copilotCli.uninstall(env)[0]).toEqual({ file: hooksFile, changed: false });

    // Non-array event slots + foreign entry on lean reinstall.
    writeFileSync(
      hooksFile,
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", bash: "./f.sh" },
            { type: "command", command: cmd(["copilot-cli", "preToolUse"]).command, timeoutSec: 5 },
          ],
          weird: "not-an-array",
          agentStop: "not-an-array",
        },
      }),
    );
    expect(copilotCli.install(cmd, env, { lean: true })[0]?.changed).toBe(true);
    const doc = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(doc.hooks.preToolUse).toEqual([{ type: "command", bash: "./f.sh" }]);
    expect(doc.hooks.weird).toBe("not-an-array");

    // disableAllHooks: true -> inactive.
    doc.disableAllHooks = true;
    writeFileSync(hooksFile, JSON.stringify(doc));
    expect(copilotCli.installed(cmd, env, { lean: true })[0]?.state).toBe("inactive");

    // Missing version -> inactive.
    delete doc.disableAllHooks;
    doc.version = 2;
    writeFileSync(hooksFile, JSON.stringify(doc));
    expect(copilotCli.installed(cmd, env, { lean: true })[0]?.state).toBe("inactive");

    expect(copilotCli.uninstall(env)[0]?.changed).toBe(true);
  });

  it("uses process.env defaults when env is omitted", () => {
    const was = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = path.join(home, "own");
    try {
      expect(copilotCli.install(cmd)[0]?.created).toBe(true);
      expect(copilotCli.installed(cmd)[0]?.state).toBe("current");
      expect(copilotCli.uninstall()[0]?.changed).toBe(true);
    } finally {
      if (was === undefined) delete process.env.COPILOT_HOME;
      else process.env.COPILOT_HOME = was;
    }
  });
});

describe("copilot-cli: fromHook", () => {
  it("maps every Copilot CLI lifecycle event (camelCase and snake_case)", () => {
    expect(hook("sessionStart", base({ source: "new" }))?.events[0]?.data).toEqual({ source: "startup" });
    expect(hook("sessionStart", base({ source: "startup" }))?.events[0]?.data).toEqual({ source: "startup" });
    expect(hook("sessionStart", base({ source: "resume" }))?.events[0]?.data).toEqual({ source: "resume" });
    expect(hook("sessionStart", base({ source: "other" }))?.events[0]?.data).toEqual({ source: "unknown" });

    const p = hook("userPromptSubmitted", base({ prompt: "hi 🚀" }));
    expect(p?.events[0]?.data).toEqual({ prompt_chars: 4 });
    expect(p?.hints?.prompt).toBe("hi 🚀");
    expect(hook("userPromptSubmitted", base())?.events[0]?.data).toEqual({});

    expect(
      hook("preToolUse", base({ toolName: "bash", toolArgs: { command: "ls" }, agentId: "sub1" }))?.events[0]?.data,
    ).toEqual({
      tool: "bash",
      agent_id: "sub1",
      input: { command: "ls" },
    });
    expect(
      hook("preToolUse", { session_id: SID, tool_name: "Bash", tool_input: { command: "ls" } })?.events[0]?.data,
    ).toEqual({
      tool: "Bash",
      input: { command: "ls" },
    });

    expect(
      hook(
        "postToolUse",
        base({ toolName: "bash", toolArgs: { c: 1 }, toolResult: { resultType: "success", textResultForLlm: "ok" } }),
      )?.events[0]?.data,
    ).toEqual({ tool: "bash", ok: true, input: { c: 1 }, output: "ok" });
    expect(
      hook("postToolUse", {
        session_id: SID,
        tool_name: "Bash",
        tool_input: { c: 1 },
        tool_result: { result_type: "failure", text_result_for_llm: "boom" },
      })?.events[0]?.data,
    ).toEqual({ tool: "Bash", ok: false, input: { c: 1 }, output: "boom" });
    expect(hook("postToolUse", base({ toolName: "bash", toolResult: "raw-text" }))?.events[0]?.data).toEqual({
      tool: "bash",
      ok: true,
      output: "raw-text",
    });

    expect(hook("postToolUseFailure", base({ toolName: "bash", error: "exit 1" }))?.events[0]?.data).toEqual({
      tool: "bash",
      ok: false,
      error: "exit 1",
    });
    expect(hook("postToolUseFailure", base({ toolName: "bash", error: { message: "msg" } }))?.events[0]?.data).toEqual({
      tool: "bash",
      ok: false,
      error: "msg",
    });
    expect(hook("postToolUseFailure", base({ toolName: "bash", error: { name: "EPERM" } }))?.events[0]?.data).toEqual({
      tool: "bash",
      ok: false,
      error: "EPERM",
    });
    expect(hook("postToolUseFailure", base({ toolName: "bash", error: {} }))?.events[0]?.data).toEqual({
      tool: "bash",
      ok: false,
    });
    expect(hook("postToolUseFailure", base({ toolName: "bash" }))?.events[0]?.data).toEqual({
      tool: "bash",
      ok: false,
    });

    const pr1 = hook("permissionRequest", base({ toolName: "bash", toolArgs: { command: "ls" } }));
    const pr2 = hook("permissionRequest", base({ toolName: "bash", toolArgs: { command: "ls" } }));
    expect(pr1?.events[0]?.data).toEqual(pr2?.events[0]?.data);
    expect(pr1?.events[0]?.data.kind).toBe("permission");
    expect(hook("permissionRequest", base())?.events[0]?.data.kind).toBe("permission");

    expect(
      hook("notification", base({ notification_type: "permission_prompt", message: "Approve?" }))?.events[0]?.data,
    ).toMatchObject({
      kind: "permission",
      message: "Approve?",
    });
    expect(hook("notification", base({ notification_type: "elicitation_dialog" }))?.events[0]?.data).toMatchObject({
      kind: "elicitation",
    });
    expect(hook("notification", base({ notification_type: "agent_idle" }))?.events[0]?.data).toMatchObject({
      kind: "idle",
    });
    expect(hook("notification", base({ notification_type: "shell_completed" }))?.events).toEqual([]);

    const stop = hook("agentStop", base({ transcriptPath: "/t/events.jsonl" }));
    expect(stop?.events[0]?.data).toEqual({ reason: "stop" });
    expect(stop?.transcript).toBe("/t/events.jsonl");
    expect(hook("agentStop", { session_id: SID, transcript_path: "/t/e2.jsonl" })?.transcript).toBe("/t/e2.jsonl");

    expect(hook("subagentStart", base({ agentName: "explore" }))?.events[0]?.data).toEqual({
      agent_id: "explore",
      agent_type: "explore",
    });
    expect(
      hook("subagentStop", base({ agentId: "a1", agentType: "task", agentName: "task" }))?.events[0]?.data,
    ).toEqual({
      agent_id: "a1",
      agent_type: "task",
    });
    expect(hook("subagentStop", { session_id: SID, agent_name: "explore" })?.events[0]?.data).toEqual({
      agent_id: "explore",
      agent_type: "explore",
    });
    expect(hook("subagentStart", base())?.events).toEqual([]);
    expect(hook("subagentStop", base())?.events).toEqual([]);

    expect(hook("preCompact", base({ trigger: "manual" }))?.events[0]?.data).toEqual({ trigger: "manual" });
    expect(hook("preCompact", base({ trigger: "auto" }))?.events[0]?.data).toEqual({ trigger: "auto" });

    expect(
      hook(
        "errorOccurred",
        base({ error: { name: "AuthError", message: "expired" }, errorContext: "model_call", recoverable: false }),
      )?.events[0]?.data,
    ).toEqual({ reason: "error", error: "AuthError" });
    expect(
      hook("errorOccurred", base({ error: {}, errorContext: "model_call", recoverable: false }))?.events[0]?.data,
    ).toEqual({ reason: "error", error: "model_call" });
    expect(
      hook("errorOccurred", { session_id: SID, error_context: "system", recoverable: false })?.events[0]?.data,
    ).toEqual({ reason: "error", error: "system" });
    expect(hook("errorOccurred", base({ errorContext: "tool_execution", recoverable: true }))?.events).toEqual([]);

    expect(hook("sessionEnd", base({ reason: "complete" }))?.events[0]?.data).toEqual({ reason: "exit" });
    expect(hook("sessionEnd", base({ reason: "user_exit" }))?.events[0]?.data).toEqual({ reason: "exit" });
    expect(hook("sessionEnd", base({ reason: "clear" }))?.events[0]?.data).toEqual({ reason: "clear" });
    expect(hook("sessionEnd", base({ reason: "timeout" }))?.events[0]?.data).toEqual({ reason: "other" });
  });

  it("handles invalid stdin, unknown events, missing tools, and cwd fallback", () => {
    expect(hook("agentStop", "")).toBeNull();
    expect(hook("agentStop", "not json")).toBeNull();
    expect(hook("agentStop", "null")).toBeNull();
    expect(hook("agentStop", { sessionId: "bad id" })).toBeNull();
    expect(hook("unknownEvent", base())).toBeNull();
    expect(copilotCli.fromHook({ argv: ["copilot-cli"], stdin: JSON.stringify(base()), env: {}, cwd: "/" })).toBeNull();
    expect(hook("preToolUse", base())?.events).toEqual([]);
    expect(hook("postToolUse", base())?.events).toEqual([]);
    expect(hook("postToolUseFailure", base())?.events).toEqual([]);
    expect(hook("agentStop", { sessionId: SID }, {}, "/fallback-cwd")?.session.cwd).toBe("/fallback-cwd");
  });
});

describe("copilot-cli: transcript reader, facts, and backfill", () => {
  it("reads events.jsonl turns including session.task_complete and session.abort", () => {
    const lines = [
      JSON.stringify({
        id: "1",
        timestamp: "2026-12-01T10:00:00.000Z",
        type: "session.start",
        data: { sessionId: SID, cwd: "/w", model: "gpt-5" },
      }),
      JSON.stringify({
        id: "2",
        timestamp: "2026-12-01T10:00:01.000Z",
        type: "user.message",
        data: { content: "Fix bug" },
      }),
      JSON.stringify({
        id: "3",
        timestamp: "2026-12-01T10:00:05.000Z",
        type: "assistant.message",
        data: { content: "Fixed it." },
      }),
      JSON.stringify({ id: "4", timestamp: "2026-12-01T10:00:06.000Z", type: "session.task_complete", data: {} }),
      JSON.stringify({
        id: "5",
        timestamp: "2026-12-01T10:01:00.000Z",
        type: "user.message",
        data: { text: "<system-reminder>skip</system-reminder>" },
      }),
      JSON.stringify({
        id: "6",
        timestamp: "2026-12-01T10:01:01.000Z",
        type: "user.message",
        data: { content: [{ type: "text", text: "Second ask" }] },
      }),
      JSON.stringify({ id: "7", timestamp: "2026-12-01T10:01:02.000Z", type: "session.abort", data: {} }),
      JSON.stringify({ id: "8", type: "session.abort", data: {} }),
      JSON.stringify({ id: "9", type: "user.message", data: null }),
      "not json",
      "",
    ];
    const read = readCopilot(lines, 0);
    expect(read.ended).toBe(true);
    expect(read.turns).toHaveLength(2);
    expect(read.turns[0]).toMatchObject({ user: "Fix bug", assistant: "Fixed it." });
    expect(read.turns[1]).toMatchObject({ user: "Second ask", assistant: "", interrupted: true });
    expect(copilotCli.readTranscript(path.join(home, "missing.jsonl"), 2)).toEqual({ turns: [], line: 2 });

    const file = path.join(home, "events.jsonl");
    writeFileSync(file, `${lines.slice(0, 4).join("\n")}\n`);
    expect(copilotCli.readTranscript(file, 0).turns[0]).toMatchObject({ user: "Fix bug", assistant: "Fixed it." });
    // Without session.task_complete/abort, ended is unset; missing timestamps fall back to now.
    const open = readCopilot(
      [
        JSON.stringify({ id: "1", type: "user.message", data: { content: "No timestamp" } }),
        JSON.stringify({ id: "2", type: "assistant.message", data: { text: "Reply" } }),
      ],
      0,
    );
    expect(open.ended).toBeUndefined();
    expect(open.turns[0]).toMatchObject({ user: "No timestamp", assistant: "Reply" });
  });

  it("gathers facts from modern and legacy transcripts, and backfills recent sessions", () => {
    const stateRoot = path.join(home, ".copilot", "session-state");
    const modernDir = path.join(stateRoot, SID);
    mkdirSync(modernDir, { recursive: true });
    const modernFile = path.join(modernDir, "events.jsonl");
    writeFileSync(
      modernFile,
      [
        JSON.stringify({
          id: "1",
          timestamp: "2026-12-01T10:00:00.000Z",
          type: "session.start",
          data: { cwd: "/Users/dev/proj", model: "claude-sonnet-4" },
        }),
        JSON.stringify({
          id: "2",
          timestamp: "2026-12-01T10:00:02.000Z",
          type: "user.message",
          data: { content: `${"word ".repeat(25)}\nline2` },
        }),
        JSON.stringify({
          id: "3",
          timestamp: "2026-12-01T10:00:10.000Z",
          type: "session.model_change",
          data: { newModel: "claude-opus-4-7" },
        }),
      ].join("\n") + "\n",
    );

    const facts = copilotCli.facts({ id: SID }, undefined, {}, {} as never, env);
    expect(facts.cwd).toBe("/Users/dev/proj");
    expect(facts.model).toBe("claude-opus-4-7");
    expect(facts.title_source).toBe("first-ask");
    expect(facts.title?.endsWith("…")).toBe(true);
    expect(facts.started_at).toBe(Date.parse("2026-12-01T10:00:00.000Z"));
    expect(facts.last_at).toBe(Date.parse("2026-12-01T10:00:10.000Z"));

    // Legacy flat file session, plus invalid / empty / old entries.
    const legacyId = "legacy-session-1";
    const legacyFile = path.join(stateRoot, `${legacyId}.jsonl`);
    writeFileSync(
      legacyFile,
      [JSON.stringify({ id: "1", type: "user.message", data: { text: "Short legacy ask" } })].join("\n") + "\n",
    );
    expect(copilotCli.facts({ id: legacyId }, undefined, {}, {} as never, env)).toEqual({
      title: "Short legacy ask",
      title_source: "first-ask",
    });
    expect(copilotCli.facts({ id: "bad id" }, undefined, {}, {} as never, env)).toEqual({});
    expect(copilotCli.facts({ id: "." }, undefined, {}, {} as never, env)).toEqual({});
    expect(copilotCli.facts({ id: ".." }, undefined, {}, {} as never, env)).toEqual({});
    expect(hook("sessionStart", { sessionId: "." })).toBeNull();
    expect(hook("sessionStart", { sessionId: ".." })).toBeNull();
    expect(copilotCli.facts({ id: "no-such-id" }, undefined, {}, {} as never, env)).toEqual({});
    expect(copilotCli.facts({ id: SID }, path.join(home, "missing.jsonl"), {}, {} as never, env)).toEqual({});
    // Model names in session.start and session.model_change are capped at 128 chars.
    const longModelFile = path.join(home, "long-model.jsonl");
    writeFileSync(
      longModelFile,
      [
        JSON.stringify({ id: "1", type: "session.start", data: { model: "a".repeat(200) } }),
        JSON.stringify({ id: "2", type: "session.model_change", data: { newModel: "b".repeat(200) } }),
      ].join("\n") + "\n",
    );
    expect(copilotCli.facts({ id: SID }, longModelFile, {}, {} as never, env).model).toBe("b".repeat(128));
    // Whitespace-only user message and non-object model_change data.
    const blankFile = path.join(home, "blank.jsonl");
    writeFileSync(
      blankFile,
      [
        JSON.stringify({ id: "1", type: "user.message", data: { content: "   \n  " } }),
        JSON.stringify({ id: "2", type: "session.model_change", data: null }),
      ].join("\n") + "\n",
    );
    expect(copilotCli.facts({ id: SID }, blankFile, {}, {} as never, env)).toEqual({});
    // Transcript with no user.message line at all.
    const noUserFile = path.join(home, "no-user.jsonl");
    writeFileSync(noUserFile, `${JSON.stringify({ id: "1", type: "session.start", data: { model: "gpt-5" } })}\n`);
    expect(copilotCli.facts({ id: SID }, noUserFile, {}, {} as never, env)).toEqual({ model: "gpt-5" });

    // Extra entries in session-state for backfill edge cases.
    writeFileSync(path.join(stateRoot, "notes.txt"), "ignore");
    mkdirSync(path.join(stateRoot, "bad id"), { recursive: true });
    mkdirSync(path.join(stateRoot, "empty-dir"), { recursive: true });
    const oldFile = path.join(stateRoot, "old-session.jsonl");
    writeFileSync(
      oldFile,
      `${JSON.stringify({ id: "1", timestamp: "2020-01-01T00:00:00.000Z", type: "user.message", data: { content: "old" } })}\n`,
    );
    utimesSync(oldFile, new Date(1000), new Date(1000));
    // File with recent mtime but old internal timestamp.
    const staleTsFile = path.join(stateRoot, "stale-ts.jsonl");
    writeFileSync(
      staleTsFile,
      `${JSON.stringify({ id: "1", timestamp: "2020-01-01T00:00:00.000Z", type: "user.message", data: { content: "old ts" } })}\n`,
    );

    const rows = copilotCli.backfill(Date.parse("2026-12-01T00:00:00.000Z"), env);
    expect(rows.map((r) => r.session.id)).toContain(SID);
    expect(rows.map((r) => r.session.id)).toContain(legacyId);
    expect(rows.map((r) => r.session.id)).not.toContain("old-session");
    expect(rows.map((r) => r.session.id)).not.toContain("stale-ts");
    // Missing session-state dir returns [].
    expect(copilotCli.backfill(0, { HOME: path.join(home, "nowhere") })).toEqual([]);
    // Default env works too.
    expect(Array.isArray(copilotCli.backfill(Date.now() + 60_000))).toBe(true);
  });
});
