// SPDX-License-Identifier: Apache-2.0
// RFC 0001 Steps 3 & 5: proto-generated doors table, shared handlers, and the native
// stdio MCP server (`sessionpipe mcp`).
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { configFile, makeEvent, Outbox, writeConfig } from "@sessionpipe/core";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { writeControl } from "../src/control/store.js";
import {
  assertMcpHandlersComplete,
  CallError,
  type DoorContext,
  exitCodeFor,
  HANDLERS,
  invokeDoor,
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
    runCliJson: async (argv) => ({ code: 0, stdout: JSON.stringify({ argv }), stderr: "" }),
    socketAsk: async () => null,
    socketAskMany: async () => null,
    ...over,
  };
}

describe("doors table (proto → shared/doors.json → CLI & MCP)", () => {
  it("expands harness flags, parent groups, and legacy aliases", () => {
    const u = usageTable(["claude-code", "codex"]);
    expect(u.install).toContain("[--claude-code --codex]");
    expect(u.sink).toBe("sink add|list|remove|test (use --help after a subcommand for its options)");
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
});

describe("shared door handlers", () => {
  it("ClientService.Version, Status, Doctor, and error handling", async () => {
    const ctx = makeCtx();
    expect(await invokeDoor("ClientService.Version", {}, ctx)).toEqual({ version: "0.19.1" });
    expect(await invokeDoor("ClientService.Status", {}, ctx)).toEqual({ report: { argv: ["status", "--json"] } });
    expect(await invokeDoor("ClientService.Doctor", {}, ctx)).toEqual({ report: { argv: ["doctor", "--json"] } });

    const badExit = makeCtx({ runCliJson: async () => ({ code: 1, stdout: "", stderr: "boom\n" }) });
    await expect(invokeDoor("ClientService.Status", {}, badExit)).rejects.toMatchObject({
      code: "unavailable",
      message: "boom",
    });

    const emptyErr = makeCtx({ runCliJson: async () => ({ code: 2, stdout: "", stderr: "" }) });
    await expect(invokeDoor("ClientService.Doctor", {}, emptyErr)).rejects.toMatchObject({
      code: "unavailable",
      message: "doctor failed with exit 2",
    });

    const badJson = makeCtx({ runCliJson: async () => ({ code: 0, stdout: "not-json", stderr: "" }) });
    await expect(invokeDoor("ClientService.Status", {}, badJson)).rejects.toMatchObject({
      code: "internal",
      message: "status returned non-JSON output",
    });

    await expect(invokeDoor("NoSuch.Door", {}, ctx)).rejects.toMatchObject({ code: "not_found" });
    await expect(invokeDoor("ClientService.Tail", { tier: 99 }, ctx)).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  it("ClientService.Tail reads, filters by harness/session/tier, and bounds results", async () => {
    const ctx = makeCtx();
    const ob = new Outbox(ctx.stateDir);
    const e1 = makeEvent(
      { type: "session.start", harnessEvent: "SessionStart", data: { cwd: "/work" } },
      { harness: { name: "claude-code" }, session: { id: "sess-1", seq: 1 }, now: 1700000001000 },
    );
    const e2 = makeEvent(
      { type: "turn.start", harnessEvent: "UserPromptSubmit", data: { prompt: "hello secret" } },
      { harness: { name: "claude-code" }, session: { id: "sess-1", seq: 2 }, now: 1700000002000 },
    );
    const e2b = makeEvent(
      { type: "tool.started", harnessEvent: "PreToolUse", data: { tool: "Bash" } },
      { harness: { name: "claude-code" }, session: { id: "sess-1", seq: 3 }, now: 1700000002500 },
    );
    const e3 = makeEvent(
      { type: "session.start", harnessEvent: "SessionStart", data: {} },
      { harness: { name: "codex" }, session: { id: "sess-2", seq: 1 }, now: 1700000003000 },
    );
    ob.append({ harness: "claude-code", session: "sess-1" }, [e1, e2, e2b]);
    ob.append({ harness: "codex", session: "sess-2" }, [e3]);

    const all = await invokeDoor("ClientService.Tail", {}, ctx);
    expect((all.events as unknown[]).length).toBe(4);

    // At tier 0, `tool.started` (tier 1) is filtered out by filterEvent
    const byHarness = await invokeDoor(
      "ClientService.Tail",
      { harness: "claude-code", session: "sess-1", tier: 0, limit: 1 },
      ctx,
    );
    expect((byHarness.events as { type: string }[]).length).toBe(1);

    const none = await invokeDoor("ClientService.Tail", { session: "other" }, ctx);
    expect(none.events).toEqual([]);
  });

  it("SinkService.List returns configured sinks without secrets", async () => {
    const ctx = makeCtx();
    writeConfig(
      {
        sinks: [
          {
            name: "rx",
            url: "https://rx.example/events",
            tier: 2,
            pii: true,
            token: "secret-tok",
            secret: "whsec_secret",
            token_in: "keychain",
            tools: "main",
            paused: "rate limited",
          },
          { name: "local", url: "stdout", tier: 0 },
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
          url: "https://rx.example/events",
          tier: 2,
          pii: true,
          token_in: "keychain",
          tools: "main",
          paused: "rate limited",
        },
        { name: "local", url: "stdout", tier: 0 },
      ],
    });
  });

  it("ControlService.Status, PoolService.Status, and AgentService.AskStatus handle running and offline daemon", async () => {
    const offline = makeCtx();
    expect(await invokeDoor("ControlService.Status", {}, offline)).toEqual({ running: false });
    expect(await invokeDoor("PoolService.Status", {}, offline)).toEqual({ status: { argv: ["pool", "--json"] } });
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

    // Daemon without `ask` field falls back to `start` keys
    const legacy = makeCtx({
      socketAsk: async () => ({ op: "status", status: { start: { "claude-code": {} } } }),
    });
    expect(await invokeDoor("AgentService.AskStatus", {}, legacy)).toEqual({
      status: { enabled: false, daemon_running: true, agents: ["claude-code"], folders: [] },
    });
  });

  it("AgentService.Ask delegates to daemon socket and maps answers, refusals, failures, and offline", async () => {
    const seen: unknown[] = [];
    const ctx = makeCtx({
      socketAskMany: async (_sock, req, onReply) => {
        seen.push(req);
        onReply({ op: "asked", ask_id: "a1" });
        return { op: "answer", ask_id: "a1", session: "codex:1", text: "all green", ms: 42 };
      },
    });
    ctx.env.SESSIONPIPE_ASK_CHAIN = "claude-code:parent, ";
    const res = await invokeDoor(
      "AgentService.Ask",
      { target: "codex:1", task: "run tests", cwd: "/repo", permission: "read", model: "gpt-5" },
      ctx,
    );
    expect(res).toEqual({ ask_id: "a1", session: "codex:1", text: "all green", ms: 42 });
    expect(seen[0]).toMatchObject({
      op: "ask",
      harness: "codex",
      session: "codex:1",
      text: "run tests",
      cwd: "/repo",
      chain: ["claude-code:parent"],
      permission: "read",
      model: "gpt-5",
    });

    // Harness-only target (no colon) and whitespace validation
    const bare = await invokeDoor("AgentService.Ask", { target: "codex", task: "hello" }, ctx);
    expect(bare.ask_id).toBe("a1");
    await expect(invokeDoor("AgentService.Ask", { target: " ", task: "x" }, ctx)).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // Also exercise default real socketAsk / socketAskMany fallbacks against a nonexistent socket
    const realSock = makeCtx({ socketAsk: undefined, socketAskMany: undefined });
    realSock.env.SESSIONPIPE_SOCKET = path.join(realSock.stateDir, "no-such.sock");
    expect(await invokeDoor("ControlService.Status", {}, realSock)).toEqual({ running: false });
    expect(await invokeDoor("PoolService.Status", {}, realSock)).toEqual({ status: { argv: ["pool", "--json"] } });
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
});

describe("stdio MCP door (sessionpipe mcp)", () => {
  it("lists proto-generated tools with schemas and annotations", () => {
    const tools = listMcpTools();
    const askTool = tools.find((t) => t.name === "ask");
    expect(askTool?.inputSchema).toMatchObject({ type: "object", required: ["target", "task"] });
    const statusTool = tools.find((t) => t.name === "status");
    expect(statusTool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
  });

  it("handles initialize, ping, notifications, tools/list, tools/call, and JSON-RPC errors", async () => {
    const ctx = makeCtx();
    expect(await handleMcpMessage("{bad", ctx)).toMatchObject({ error: { code: -32700 } });
    expect(await handleMcpMessage(JSON.stringify({ id: 1 }), ctx)).toMatchObject({ error: { code: -32600 } });
    expect(
      await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), ctx),
    ).toBeNull();
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", method: "notifications/unknown" }), ctx)).toBeNull();

    const init = await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }), ctx);
    expect(init?.result).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: "sessionpipe", version: "0.19.1" },
    });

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

    // Invalid params (missing params, non-object arguments) & unknown tool
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 40, method: "tools/call" }), ctx)).toMatchObject(
      { error: { code: -32602 } },
    );
    expect(
      await handleMcpMessage(
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "version", arguments: [] } }),
        ctx,
      ),
    ).toMatchObject({ error: { code: -32602 } });
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", method: "ping" }), ctx)).toEqual({
      jsonrpc: "2.0",
      id: null,
      result: {},
    });
    expect(
      await handleMcpMessage(
        JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } }),
        ctx,
      ),
    ).toMatchObject({ error: { code: -32602 } });

    // CallError maps to isError: true
    const errCall = await handleMcpMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "ask", arguments: {} } }),
      ctx,
    );
    expect(errCall?.result).toMatchObject({ isError: true, structuredContent: { code: "invalid_argument" } });

    // Unexpected non-CallError throws internal isError: true
    const boomCtx = makeCtx({
      runCliJson: async () => {
        throw new Error("unexpected boom");
      },
    });
    const boomCall = await handleMcpMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "status", arguments: {} } }),
      boomCtx,
    );
    expect(boomCall?.result).toMatchObject({
      isError: true,
      structuredContent: { code: "internal", message: "unexpected boom" },
    });

    // Unknown method with id
    expect(await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "nope/method" }), ctx)).toMatchObject(
      { error: { code: -32601 } },
    );
  });

  it("streams newline-delimited JSON-RPC via serveMcp, mcpMain, and CLI `sessionpipe mcp` + `sink list --json`", async () => {
    const out: string[] = [];
    const input = Readable.from([
      "\n",
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "version", arguments: {} } })}\n`,
    ]);
    await mcpMain("0.19.1", makeCtx().stateDir, {
      input,
      write: (l) => out.push(l),
      runCliJson: async () => ({ code: 0, stdout: "{}", stderr: "" }),
    });
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toMatchObject({ id: 1, result: { structuredContent: { version: "0.19.1" } } });

    // End-to-end through `cli.ts main(["mcp"])` and nested `status --json` + `sink list --json`
    const cliLines: string[] = [];
    const cliInput = Readable.from([
      `${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "status", arguments: {} } })}\n`,
    ]);
    await main(["mcp"], {
      out: (s = "") => cliLines.push(s),
      err: () => {},
      exit: () => {},
      stdin: cliInput,
    });
    expect(cliLines).toHaveLength(1);
    expect(JSON.parse(cliLines[0]!).result.isError).toBe(false);

    // `sessionpipe sink list --json`
    const sinkOut: string[] = [];
    await main(["sink", "list", "--json"], { out: (s = "") => sinkOut.push(s), err: () => {}, exit: () => {} });
    expect(JSON.parse(sinkOut.join("\n"))).toHaveProperty("sinks");

    // Direct serveMcp check + CallError class name
    expect(new CallError("refused", "nope").name).toBe("CallError");
    const sOut: string[] = [];
    await serveMcp(
      Readable.from([`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })}\n`]),
      (l) => sOut.push(l),
      makeCtx(),
    );
    expect(JSON.parse(sOut[0]!)).toEqual({ jsonrpc: "2.0", id: 99, result: {} });
  });
});
