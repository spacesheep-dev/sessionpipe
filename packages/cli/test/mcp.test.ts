// SPDX-License-Identifier: Apache-2.0
// RFC 0001 Steps 3 & 5: proto-generated doors table, shared handlers, and the native
// stdio MCP server (`sessionpipe mcp`).
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { configFile, makeEvent, Outbox, writeConfig } from "@sessionpipe/core";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { ControlDaemon } from "../src/control/daemon.js";
import { writeControl } from "../src/control/store.js";
import {
  assertMcpHandlersComplete,
  CallError,
  type DoorContext,
  exitCodeFor,
  HANDLERS,
  invokeDoor,
  readTailEvents,
  redactUrl,
} from "../src/doors/handlers.js";
import { doorById, doorFor, helpFor, mcpDoors, usageTable } from "../src/doors/table.js";
import { handleMcpMessage, listMcpTools, MCP_PROTOCOL_VERSION, mcpMain, serveMcp } from "../src/mcp.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-mcp-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function makeCtx(over: Partial<DoorContext> = {}): DoorContext {
  const dir = mkdtempSync(path.join(tmp, "ctx-"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_STATE_HOME: path.join(dir, "state"),
    SESSIONPIPE_CONFIG: path.join(dir, "config"),
    SESSIONPIPE_STATE: path.join(dir, "state"),
  };
  return {
    version: "0.19.1",
    stateDir: path.join(dir, "state"),
    cwd: dir,
    env,
    statusReport: async () => ({ version: "0.19.1", ok: true }),
    doctorReport: async () => ({ version: "0.19.1", warnings: [] }),
    poolReport: async () => ({ on: false, accounts: [] }),
    socketAsk: async () => null,
    socketAskMany: async () => null,
    ...over,
  };
}

describe("doors table (proto → shared/doors.json → CLI & MCP)", () => {
  it("expands harness flags, parent groups, and legacy aliases", () => {
    const u = usageTable(["claude-code", "codex"]);
    expect(u.install).toContain("[--claude-code --codex]");
    expect(u.sink).toBe("sink add|list|remove|test|exclude (use --help after a subcommand for its options)");
    expect(u.control).toBe("control pair|mode|status|keys|off|run (use --help after a subcommand for its options)");
    expect(u["--version"]).toBe("--version (print the installed version)");
    expect(u["-v"]).toBe("-v (print the installed version)");
    expect(u.mcp).toContain("mcp");
    expect(helpFor(["control", "keys", "remove", "k1"])).toBe("control keys remove");
    expect(helpFor(["unknown"])).toBe("");
  });

  it("looks up doors by Service.Method, CLI args, aliases, and MCP list", () => {
    expect(doorById("ClientService.Status")?.cli.name).toBe("status");
    expect(doorById("NoSuch.Method")).toBeUndefined();
    expect(doorFor(["sink", "list"])?.id).toBe("SinkService.List");
    expect(doorFor(["-v"])?.id).toBe("ClientService.Version");
    expect(doorFor(["nope"])).toBeUndefined();
    const names = mcpDoors().map((d) => d.mcp?.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "status",
        "doctor",
        "tail",
        "version",
        "sink_list",
        "control_status",
        "pool",
        "ask",
        "ask_status",
      ]),
    );
  });

  it("Gate 3: every MCP door has a handler and every handler matches a proto door", () => {
    expect(() => assertMcpHandlersComplete()).not.toThrow();
    expect(Object.keys(HANDLERS).length).toBe(mcpDoors().length);
    expect(() => assertMcpHandlersComplete({})).toThrow(/missing handler for MCP door/);
    expect(() => assertMcpHandlersComplete({ ...HANDLERS, "FakeService.Ghost": async () => ({}) })).toThrow(
      /has no matching door in proto/,
    );
  });

  it("maps proto ErrorCode values to process exit codes", () => {
    expect(exitCodeFor("invalid_argument")).toBe(2);
    expect(exitCodeFor("daemon_offline")).toBe(3);
    expect(exitCodeFor("unavailable")).toBe(3);
    expect(exitCodeFor("refused")).toBe(1);
    expect(exitCodeFor("not_found")).toBe(1);
  });

  it("redacts embedded URL credentials and sensitive query tokens", () => {
    expect(redactUrl("https://alice:s3cr3t@rx.example/events?token=abc&keep=1")).toBe(
      "https://rx.example/events?token=REDACTED&keep=1",
    );
    expect(redactUrl("https://rx.example/events")).toBe("https://rx.example/events");
    expect(redactUrl("stdout")).toBe("stdout");
    expect(redactUrl("file:/tmp/out.jsonl")).toBe("file:/tmp/out.jsonl");
    expect(redactUrl("https://[invalid")).toBe("https://[invalid");
  });
});

describe("shared door handlers", () => {
  it("ClientService.Version, Status, Doctor, and input validation", async () => {
    const ctx = makeCtx();
    expect(await invokeDoor("ClientService.Version", {}, ctx)).toEqual({ version: "0.19.1" });
    expect(await invokeDoor("ClientService.Status", {}, ctx)).toEqual({ report: { version: "0.19.1", ok: true } });
    expect(await invokeDoor("ClientService.Doctor", {}, ctx)).toEqual({ report: { version: "0.19.1", warnings: [] } });

    await expect(invokeDoor("NoSuch.Door", {}, ctx)).rejects.toMatchObject({ code: "not_found" });
    await expect(invokeDoor("ClientService.Tail", { tier: 99 }, ctx)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    // CLI-only flags and unknown extra properties are rejected by strict MCP input schema
    await expect(invokeDoor("ClientService.Status", { json: true }, ctx)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(invokeDoor("ClientService.Tail", { all: true }, ctx)).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  it("ClientService.Tail defaults to tier 1, refuses tier > 1, redacts PII, and reads from tail", async () => {
    const ctx = makeCtx();
    const ob = new Outbox(ctx.stateDir);
    const e1 = makeEvent(
      { type: "session.started", harnessEvent: "SessionStart", data: { source: "startup" } },
      {
        harness: { name: "claude-code" },
        session: { id: "sess-1", seq: 1, title: "review for alice@example.com" },
        now: 1700000001000,
      },
    );
    const e2 = makeEvent(
      { type: "turn.started", harnessEvent: "UserPromptSubmit", data: { prompt: "contact alice@example.com" } },
      { harness: { name: "claude-code" }, session: { id: "sess-1", seq: 2 }, now: 1700000002000 },
    );
    const e2b = makeEvent(
      {
        type: "tool.started",
        harnessEvent: "PreToolUse",
        data: { tool: "Bash", input: "secret cmd" },
      },
      { harness: { name: "claude-code" }, session: { id: "sess-1", seq: 3 }, now: 1700000002500 },
    );
    const e3 = makeEvent(
      { type: "session.started", harnessEvent: "SessionStart", data: { source: "startup" } },
      { harness: { name: "codex" }, session: { id: "sess-2", seq: 1 }, now: 1700000003000 },
    );
    ob.append({ harness: "claude-code", session: "sess-1" }, [e1, e2, e2b]);
    ob.append({ harness: "codex", session: "sess-2" }, [e3]);

    // Default tier is 1: tier 2/3 fields (prompt, tool input) are stripped and PII is redacted
    const all = await invokeDoor("ClientService.Tail", {}, ctx);
    const events = all.events as { type: string; session: { title?: string }; data: Record<string, unknown> }[];
    expect(events.length).toBe(4);
    expect(events.find((e) => e.type === "session.started" && e.session.title)?.session.title).toBe(
      "review for [email]",
    );
    expect(events.find((e) => e.type === "turn.started")?.data.prompt).toBeUndefined();
    const toolEv = events.find((e) => e.type === "tool.started");
    expect(toolEv?.data.input).toBeUndefined();

    // Tier > 1 is refused over MCP
    await expect(invokeDoor("ClientService.Tail", { tier: 2 }, ctx)).rejects.toMatchObject({ code: "refused" });
    await expect(invokeDoor("ClientService.Tail", { tier: 3 }, ctx)).rejects.toMatchObject({ code: "refused" });

    // Tier 0 filters out tier-1 events (`tool.started`)
    const byHarness = await invokeDoor(
      "ClientService.Tail",
      { harness: "claude-code", session: "sess-1", tier: 0, limit: 1 },
      ctx,
    );
    expect((byHarness.events as { type: string }[]).length).toBe(1);

    const none = await invokeDoor("ClientService.Tail", { session: "other" }, ctx);
    expect(none.events).toEqual([]);

    // Empty, corrupt, and >256 KiB outbox files: reads from tail (newest events) and skips partial leading line
    const bigCtx = makeCtx();
    const bigOb = new Outbox(bigCtx.stateDir);
    const bigRef = { harness: "claude-code", session: "big-sess" };
    const filler = "x".repeat(4000);
    const bulk = Array.from({ length: 80 }, (_, i) =>
      makeEvent(
        { type: "tool.started", harnessEvent: "PreToolUse", data: { tool: `T${i}`, input: filler } },
        { harness: { name: "claude-code" }, session: { id: "big-sess", seq: i + 1 }, now: 1700000000000 + i * 1000 },
      ),
    );
    bigOb.append(bigRef, bulk);
    // Add an empty file, a file with corrupt lines, and a single >256 KiB line with no newline
    const emptyRef = { harness: "claude-code", session: "empty-sess" };
    bigOb.append(emptyRef, [e1]);
    writeFileSync(bigOb.file(emptyRef), "");
    const corruptRef = { harness: "claude-code", session: "corrupt-sess" };
    bigOb.append(corruptRef, [e1]);
    writeFileSync(bigOb.file(corruptRef), "\n{bad-json\nnull\n");
    const singleLongRef = { harness: "claude-code", session: "long-line-sess" };
    bigOb.append(singleLongRef, [e1]);
    writeFileSync(bigOb.file(singleLongRef), "a".repeat(300 * 1024));

    const tailLatest = await invokeDoor("ClientService.Tail", { session: "big-sess", limit: 3 }, bigCtx);
    const latestTools = (tailLatest.events as { data: { tool: string } }[]).map((e) => e.data.tool);
    expect(latestTools).toEqual(["T77", "T78", "T79"]);
    expect((await invokeDoor("ClientService.Tail", { session: "empty-sess" }, bigCtx)).events).toEqual([]);
    expect((await invokeDoor("ClientService.Tail", { session: "corrupt-sess" }, bigCtx)).events).toEqual([]);
    expect((await invokeDoor("ClientService.Tail", { session: "long-line-sess" }, bigCtx)).events).toEqual([]);

    // Missing file and non-regular directory entries are safely skipped by readTailEvents
    expect(readTailEvents(path.join(bigCtx.stateDir, "does-not-exist.jsonl"), 1024)).toEqual([]);
    expect(readTailEvents(bigCtx.stateDir, 1024)).toEqual([]);
  });

  it("SinkService.List returns configured sinks without secrets or URL credentials", async () => {
    const ctx = makeCtx();
    writeConfig(
      {
        sinks: [
          {
            name: "rx",
            url: "https://user:pass@rx.example/events?api_key=xyz",
            tier: 2,
            pii: true,
            token: "secret-tok",
            secret: "whsec_secret",
            token_in: "keychain",
            tools: "main",
            paused: "rate limited",
            exclude_folders: ["~/private"],
          },
          { name: "local", url: "stdout", tier: 0 },
          { name: "empty", url: "stdout", tier: 0, exclude_folders: [] },
        ],
        harnesses: {},
      },
      configFile(ctx.env),
    );
    const got = await invokeDoor("SinkService.List", {}, ctx);
    expect(got).toEqual({
      sinks: [
        {
          name: "rx",
          url: "https://rx.example/events?api_key=REDACTED",
          tier: 2,
          pii: true,
          token_in: "keychain",
          tools: "main",
          paused: "rate limited",
          exclude_folders: ["~/private"],
        },
        { name: "local", url: "stdout", tier: 0 },
        { name: "empty", url: "stdout", tier: 0 },
      ],
    });
  });

  it("ControlService.Status, PoolService.Status, and AgentService.AskStatus handle running and offline daemon", async () => {
    const offline = makeCtx();
    expect(await invokeDoor("ControlService.Status", {}, offline)).toEqual({ running: false });
    expect(await invokeDoor("PoolService.Status", {}, offline)).toEqual({ status: { on: false, accounts: [] } });
    expect(await invokeDoor("AgentService.AskStatus", {}, offline)).toEqual({
      status: { enabled: false, daemon_running: false, agents: [], folders: [] },
    });

    const online = makeCtx({
      socketAsk: async (_sock, req) => {
        if (req.op === "status")
          return {
            op: "status",
            status: { pid: 123, version: "0.19.1", ask: { harnesses: ["codex"] } },
          };
        if (req.op === "pool") return { op: "pool", outcome: "delivered", detail: "ok", status: { enabled: true } };
        return null;
      },
    });
    writeControl(
      {
        name: "m",
        mode: "safe",
        folders: ["/work"],
        receivers: [],
        ask: true,
      },
      online.env,
    );
    expect(await invokeDoor("ControlService.Status", {}, online)).toEqual({
      running: true,
      status: { pid: 123, version: "0.19.1", ask: { harnesses: ["codex"] } },
    });
    expect(await invokeDoor("PoolService.Status", {}, online)).toEqual({ status: { enabled: true } });
    expect(await invokeDoor("AgentService.AskStatus", {}, online)).toEqual({
      status: {
        enabled: true,
        daemon_running: true,
        daemon_pid: 123,
        daemon_version: "0.19.1",
        agents: ["codex"],
        folders: ["/work"],
      },
    });

    const legacy = makeCtx({
      socketAsk: async () => ({ op: "status", status: { start: { "claude-code": {} } } }),
    });
    expect(await invokeDoor("AgentService.AskStatus", {}, legacy)).toEqual({
      status: { enabled: false, daemon_running: true, agents: ["claude-code"], folders: [] },
    });
  });

  it("AgentService.Ask from outside any session: no `from` and an empty chain", async () => {
    const seen: unknown[] = [];
    const ctx = makeCtx({
      socketAskMany: async (_sock, req) => {
        seen.push(req);
        return { op: "answer", ask_id: "a2", session: "codex:2", text: "ok", ms: 1 };
      },
    });
    delete ctx.env.CLAUDE_CODE_SESSION_ID;
    delete ctx.env.CODEX_SESSION_ID;
    delete ctx.env.SESSIONPIPE_ASK_CHAIN;
    await invokeDoor("AgentService.Ask", { target: "codex", task: "hello" }, ctx);
    expect(seen[0]).toMatchObject({ op: "ask", harness: "codex", chain: [] });
    expect(seen[0]).not.toHaveProperty("from");
  });

  it("AgentService.Ask sets `from`, resolves relative `cwd`, validates target/permission, and maps daemon replies", async () => {
    const seen: unknown[] = [];
    const ctx = makeCtx({
      socketAskMany: async (_sock, req, onReply) => {
        seen.push(req);
        onReply({ op: "asked", ask_id: "a1" });
        return { op: "answer", ask_id: "a1", session: "codex:1", text: "all green", ms: 42 };
      },
    });
    ctx.env.CLAUDE_CODE_SESSION_ID = "parent-sess";
    ctx.env.SESSIONPIPE_ASK_CHAIN = "claude-code:root, ";
    const res = await invokeDoor(
      "AgentService.Ask",
      { target: "codex:1", task: "run tests", cwd: "sub/dir", permission: "read", model: "gpt-5" },
      ctx,
    );
    expect(res).toEqual({ ask_id: "a1", session: "codex:1", text: "all green", ms: 42 });
    expect(seen[0]).toMatchObject({
      op: "ask",
      from: "claude-code:parent-sess",
      harness: "codex",
      session: "codex:1",
      text: "run tests",
      cwd: path.resolve(ctx.cwd, "sub/dir"),
      chain: ["claude-code:root"],
      permission: "read",
      model: "gpt-5",
    });

    // Harness-only target (no colon) and invalid targets / permissions
    const bare = await invokeDoor("AgentService.Ask", { target: "codex", task: "hello" }, ctx);
    expect(bare.ask_id).toBe("a1");
    await expect(invokeDoor("AgentService.Ask", { target: " ", task: "x" }, ctx)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(
      invokeDoor("AgentService.Ask", { target: "bad:ref with space", task: "x" }, ctx),
    ).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(invokeDoor("AgentService.Ask", { target: "BAD!", task: "x" }, ctx)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(
      invokeDoor("AgentService.Ask", { target: "codex", task: "x", permission: "auto" }, ctx),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      invokeDoor("AgentService.Ask", { target: "codex", task: "x", quiet: true }, ctx),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Real socket fallback against nonexistent socket
    const realSock = makeCtx({ socketAsk: undefined, socketAskMany: undefined });
    realSock.env.SESSIONPIPE_SOCKET = path.join(realSock.stateDir, "no-such.sock");
    expect(await invokeDoor("ControlService.Status", {}, realSock)).toEqual({ running: false });
    expect(await invokeDoor("PoolService.Status", {}, realSock)).toEqual({ status: { on: false, accounts: [] } });
    expect(await invokeDoor("AgentService.AskStatus", {}, realSock)).toEqual({
      status: { enabled: false, daemon_running: false, agents: [], folders: [] },
    });
    await expect(invokeDoor("AgentService.Ask", { target: "codex", task: "x" }, realSock)).rejects.toMatchObject({
      code: "daemon_offline",
    });

    // Offline, refused, failed
    await expect(invokeDoor("AgentService.Ask", { target: "codex", task: "x" }, makeCtx())).rejects.toMatchObject({
      code: "daemon_offline",
    });
    const refused = makeCtx({
      socketAskMany: async () => ({ op: "refused", code: "ask_off", detail: "ask is off" }),
    });
    await expect(invokeDoor("AgentService.Ask", { target: "codex", task: "x" }, refused)).rejects.toMatchObject({
      code: "refused",
      message: "ask_off: ask is off",
    });
    const failed = makeCtx({
      socketAskMany: async () => ({ op: "failed", detail: "crashed" }),
    });
    await expect(invokeDoor("AgentService.Ask", { target: "codex", task: "x" }, failed)).rejects.toMatchObject({
      code: "unavailable",
      message: "crashed",
    });
  });

  it("AgentService.Ask integration against a real ControlDaemon enforces `from`, loop detection, and depth", async () => {
    const ctx = makeCtx({ socketAsk: undefined, socketAskMany: undefined });
    const sock =
      process.platform === "win32" ? `\\\\.\\pipe\\sp-mcp-${randomUUID()}` : path.join(ctx.stateDir, "control.sock");
    const selfId = "11111111-1111-4111-8111-111111111111";
    const parentId = "22222222-2222-4222-8222-222222222222";
    const claudeDir = path.join(ctx.cwd, ".claude");
    const projDir = path.join(claudeDir, "projects", ctx.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      path.join(projDir, `${selfId}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: ctx.cwd, message: { content: "hi" } })}\n`,
    );
    ctx.env.SESSIONPIPE_SOCKET = sock;
    ctx.env.CLAUDE_CODE_SESSION_ID = selfId;
    const daemon = new ControlDaemon(
      { name: "m", mode: "safe", folders: [ctx.cwd], receivers: [], ask: true },
      ctx.stateDir,
      sock,
      {
        now: () => 1700000000000,
        fetch: async () => new Response("{}", { status: 200 }),
        log: () => {},
        claudeDirs: () => [claudeDir],
        claude: () => ({
          bin: "claude",
          caps: { hasMode: true, modes: ["default", "dontAsk"], promptsNone: false, fork: true },
        }),
        codex: () => "codex",
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
      },
    );
    await daemon.start();
    try {
      // Self-ask triggers loop detection because `from` is stamped from CLAUDE_CODE_SESSION_ID
      const loopReply = await handleMcpMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "ask", arguments: { target: `claude-code:${selfId}`, task: "loop me" } },
        }),
        ctx,
      );
      const loopErr = JSON.parse((loopReply!.result as { content: [{ text: string }] }).content[0].text);
      expect(loopErr).toMatchObject({ code: "refused" });
      expect(loopErr.message).toMatch(/^loop:/);

      // Depth-2 chain is refused by daemon depth cap
      ctx.env.SESSIONPIPE_ASK_CHAIN = `claude-code:${parentId},codex:b2`;
      const depthReply = await handleMcpMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "ask", arguments: { target: "codex", task: "too deep" } },
        }),
        ctx,
      );
      const depthErr = JSON.parse((depthReply!.result as { content: [{ text: string }] }).content[0].text);
      expect(depthErr).toMatchObject({ code: "refused" });
      expect(depthErr.message).toMatch(/^depth:/);
    } finally {
      await daemon.stop();
    }
  });
});

describe("stdio MCP door (sessionpipe mcp)", () => {
  it("lists proto-generated tools with strict inputSchema, outputSchema, and annotations", () => {
    const tools = listMcpTools();
    const askTool = tools.find((t) => t.name === "ask");
    expect(askTool?.inputSchema).toMatchObject({
      type: "object",
      required: ["target", "task"],
      additionalProperties: false,
    });
    const askProps = askTool?.inputSchema.properties as Record<string, unknown>;
    expect(askProps.json).toBeUndefined();
    expect(askProps.quiet).toBeUndefined();
    expect(askProps.permission).toMatchObject({ type: "string", enum: ["read", "safe"] });
    expect(askTool?.outputSchema).toMatchObject({ type: "object", required: ["ask_id", "session", "text", "ms"] });

    const statusTool = tools.find((t) => t.name === "status");
    expect(statusTool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect((statusTool!.inputSchema.properties as Record<string, unknown>).json).toBeUndefined();
  });

  it("handles initialize negotiation, notifications, ping, tools/list, tools/call, and JSON-RPC 2.0 errors", async () => {
    const ctx = makeCtx();
    expect(await handleMcpMessage("{bad", ctx)).toMatchObject({ id: null, error: { code: -32700 } });
    expect(await handleMcpMessage("[]", ctx)).toMatchObject({ id: null, error: { code: -32600 } });
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: {}, method: "ping" }), ctx)).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    // Missing jsonrpc:"2.0" or method preserves valid id on -32600
    expect(await handleMcpMessage(JSON.stringify({ id: 1, method: "ping" }), ctx)).toMatchObject({
      id: 1,
      error: { code: -32600 },
    });
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: "x" }), ctx)).toMatchObject({
      id: "x",
      error: { code: -32600 },
    });

    // Notifications (no `id`) MUST NEVER receive a response — even for ping / initialize / tools/*
    expect(
      await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), ctx),
    ).toBeNull();
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", method: "ping" }), ctx)).toBeNull();
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", method: "initialize" }), ctx)).toBeNull();
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", method: "tools/list" }), ctx)).toBeNull();

    // Protocol version negotiation
    const initDefault = await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }), ctx);
    expect(initDefault?.result).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: "sessionpipe", version: "0.19.1" },
    });
    const init202503 = await handleMcpMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
      ctx,
    );
    expect(init202503?.result).toMatchObject({ protocolVersion: "2025-03-26" });
    const initUnknown = await handleMcpMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 12, method: "initialize", params: { protocolVersion: "1999-01-01" } }),
      ctx,
    );
    expect(initUnknown?.result).toMatchObject({ protocolVersion: MCP_PROTOCOL_VERSION });

    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: "p", method: "ping" }), ctx)).toEqual({
      jsonrpc: "2.0",
      id: "p",
      result: {},
    });

    const listed = await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }), ctx);
    expect((listed!.result as { tools: unknown[] }).tools.length).toBe(mcpDoors().length);

    const called = await handleMcpMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "version" } }),
      ctx,
    );
    expect(called?.result).toMatchObject({ structuredContent: { version: "0.19.1" }, isError: false });

    // Invalid params & unknown tool
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 40, method: "tools/call" }), ctx)).toMatchObject(
      { error: { code: -32602 } },
    );
    expect(
      await handleMcpMessage(
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "version", arguments: [] } }),
        ctx,
      ),
    ).toMatchObject({ error: { code: -32602 } });
    expect(
      await handleMcpMessage(
        JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } }),
        ctx,
      ),
    ).toMatchObject({ error: { code: -32602 } });

    // CallError maps to isError: true without invalid structuredContent
    const errCall = await handleMcpMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "ask", arguments: {} } }),
      ctx,
    );
    const errRes = errCall!.result as { isError: boolean; structuredContent?: unknown; content: [{ text: string }] };
    expect(errRes.isError).toBe(true);
    expect(errRes.structuredContent).toBeUndefined();
    expect(JSON.parse(errRes.content[0].text)).toMatchObject({ code: "invalid_argument" });

    // Unexpected Error and non-Error throw
    const boomCtx = makeCtx({
      statusReport: async () => {
        throw new Error("unexpected boom");
      },
      doctorReport: async () => {
        throw "plain string boom";
      },
    });
    const boomCall = await handleMcpMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "status", arguments: {} } }),
      boomCtx,
    );
    expect(JSON.parse((boomCall!.result as { content: [{ text: string }] }).content[0].text)).toEqual({
      code: "internal",
      message: "unexpected boom",
    });
    const strBoom = await handleMcpMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "doctor", arguments: {} } }),
      boomCtx,
    );
    expect(JSON.parse((strBoom!.result as { content: [{ text: string }] }).content[0].text)).toEqual({
      code: "internal",
      message: "plain string boom",
    });

    // Unknown method with id
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "nope/method" }), ctx)).toMatchObject(
      { error: { code: -32601 } },
    );
  });

  it("streams bounded, concurrent JSON-RPC via serveMcp, mcpMain, and CLI `sessionpipe mcp`", async () => {
    // 1. Concurrent dispatch: slow `status` does NOT block `ping`
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const order: (string | number)[] = [];
    const concurrentCtx = makeCtx({
      statusReport: async () => {
        await slowGate;
        return { ok: true };
      },
    });
    const stream = new PassThrough();
    const done = serveMcp(
      stream,
      (line) => {
        const msg = JSON.parse(line);
        order.push(msg.id);
        if (msg.id === "fast-ping") releaseSlow();
      },
      concurrentCtx,
    );
    stream.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: "slow-status", method: "tools/call", params: { name: "status" } })}\n`,
    );
    stream.write(`${JSON.stringify({ jsonrpc: "2.0", id: "fast-ping", method: "ping" })}\n`);
    stream.end();
    await done;
    expect(order).toEqual(["fast-ping", "slow-status"]);

    // 2. Oversized lines (both newline-terminated and EOF-terminated) & chunked Buffer splitting
    const oversizedOut: string[] = [];
    const chunked = Readable.from([
      Buffer.from("a".repeat(120)),
      Buffer.from(`${"a".repeat(80)}\n`),
      Buffer.from('{"jsonrpc":"2.0",'),
      Buffer.from('"id":1,"method":"ping"}\n'),
      Buffer.from("\n"),
      Buffer.from("b".repeat(200)),
    ]);
    await serveMcp(chunked, (l) => oversizedOut.push(l), makeCtx(), 100);
    expect(oversizedOut.map((l) => JSON.parse(l))).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: line exceeds 100 bytes" } },
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: line exceeds 100 bytes" } },
    ]);

    // 3. Concurrency cap backpressure (>16 simultaneously in-flight calls) + trailing line without newline
    const manyOut: string[] = [];
    const gates: (() => void)[] = [];
    const capCtx = makeCtx({
      statusReport: () =>
        new Promise((resolve) => {
          gates.push(() => resolve({ ok: true }));
          if (gates.length >= 16) {
            setImmediate(() => {
              while (gates.length) gates.shift()!();
            });
          }
        }),
    });
    const manyLines = Array.from({ length: 18 }, (_, i) =>
      JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "status" } }),
    ).join("\n");
    const capRun = serveMcp(Readable.from([manyLines]), (l) => manyOut.push(l), capCtx);
    const flushTimer = setInterval(() => {
      while (gates.length) gates.shift()!();
    }, 10);
    try {
      await capRun;
    } finally {
      clearInterval(flushTimer);
    }
    expect(manyOut).toHaveLength(18);

    // 4. mcpMain smoke check + interactive TTY stderr hint (never printed on piped stdin)
    const out: string[] = [];
    const pipedErr: string[] = [];
    const input = Readable.from([
      "\n",
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "version", arguments: {} } })}\n`,
    ]);
    await mcpMain("0.19.1", makeCtx().stateDir, {
      input,
      write: (l) => out.push(l),
      err: (l) => pipedErr.push(l),
      stdinTty: false,
      statusReport: async () => ({}),
      doctorReport: async () => ({}),
      poolReport: async () => ({}),
    });
    expect(out).toHaveLength(1);
    expect(pipedErr).toEqual([]);
    expect(JSON.parse(out[0]!)).toMatchObject({ id: 1, result: { structuredContent: { version: "0.19.1" } } });

    const ttyOut: string[] = [];
    const ttyErr: string[] = [];
    await main(["mcp"], {
      out: (s = "") => ttyOut.push(s),
      err: (s) => ttyErr.push(s),
      exit: () => {},
      stdin: Readable.from([]),
      stdinTty: true,
    });
    expect(ttyOut).toEqual([]);
    expect(ttyErr).toHaveLength(1);
    expect(ttyErr[0]).toContain("sessionpipe mcp: listening for JSON-RPC 2.0 on stdio");

    // 5. End-to-end through `cli.ts main(["mcp"])` calling status, doctor, and pool without clobbering globals
    const prevExit = process.exitCode;
    const cliLines: string[] = [];
    const cliInput = Readable.from([
      `${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "status", arguments: {} } })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "doctor", arguments: {} } })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "pool", arguments: {} } })}\n`,
    ]);
    await main(["mcp"], {
      out: (s = "") => cliLines.push(s),
      err: () => {},
      exit: () => {},
      stdin: cliInput,
    });
    expect(cliLines).toHaveLength(3);
    for (const line of cliLines) expect(JSON.parse(line).result.isError).toBe(false);
    expect(process.exitCode).toBe(prevExit);

    // `sessionpipe sink list --json`
    const sinkOut: string[] = [];
    await main(["sink", "list", "--json"], { out: (s = "") => sinkOut.push(s), err: () => {}, exit: () => {} });
    expect(JSON.parse(sinkOut.join("\n"))).toHaveProperty("sinks");

    expect(new CallError("refused", "nope").name).toBe("CallError");
  });
});
