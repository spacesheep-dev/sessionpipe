// SPDX-License-Identifier: Apache-2.0
// Any ACP agent as the control daemon drives it (CONTROL.md §6, ADAPTERS.md "Agents
// driven through ACP"): which agents and how they are found, and one JSON-RPC client
// against a stand-in agent that speaks the protocol's own shapes (initialize,
// session/new, session/load, session/prompt, session/update, session/request_permission,
// session/cancel), as recorded from codex-acp 2.2.2 on 2026-10-22; the texts in them are
// made up. The stand-in reads the prompt's text for what to do next.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  ACP_AGENTS,
  ACP_HARNESSES,
  type AcpHeld,
  acpAgent,
  acpHarnesses,
  acpOverride,
  findAcpAgent,
  permissionChoice,
  startAcp,
} from "../src/adapters/acp-control.js";
import { drivableHarnesses, HELLO_HARNESSES_MAX } from "../src/adapters/index.js";
import { type Picture, pictureFacts } from "../src/control/index.js";

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sp-acp-")));
const project = path.join(tmp, "project");
mkdirSync(project, { recursive: true });
// A stand-in still leaving may hold the folder for a moment (Windows).
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }));

const SESSION = "01a15fcd-05fc-78f3-83d7-6cc03f65676c"; // what codex-acp named a new session
const fake = path.join(tmp, "fake-acp.cjs");
const calls = path.join(tmp, "calls.jsonl");

/** The stand-in agent: codex-acp 2.2.2's shapes, driven by FAKE_ACP (how it opens) and
 *  by each prompt's first word (how it answers). */
writeFileSync(
  fake,
  `const fs = require("fs");
const how = process.env.FAKE_ACP || "";
// The folder it was started in is what the client is checked on; holding it would keep
// Windows from removing the test's folder while a stand-in is still leaving.
const startCwd = process.cwd();
process.chdir(require("os").tmpdir());
const log = (o) => fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(o) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const raw = (s) => process.stdout.write(s);
const update = (update) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: ${JSON.stringify(SESSION)}, update } });
const chunk = (text, messageId = "msg_1") => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
const reply = (id, result) => out({ jsonrpc: "2.0", id, result });
let nextId = 100;
const waiting = new Map();
const ask = (method, params) => new Promise((res) => { const id = nextId++; waiting.set(id, res); out({ jsonrpc: "2.0", id, method, params }); });
const permission = (title) => ask("session/request_permission", {
  sessionId: ${JSON.stringify(SESSION)},
  toolCall: { toolCallId: "call_" + title, ...(title.startsWith("t:") ? {} : { title }) },
  options: [
    { optionId: "allow-once", name: "Allow", kind: "allow_once" },
    { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ],
});
if (how === "stubborn" || how === "deaf") process.on("SIGTERM", () => {});
// "deaf": it stays when its input ends, too.
if (how === "deaf") setInterval(() => {}, 1000);
let cancelled = null;
let buf = "";
process.stdin.on("data", (b) => {
  buf += b.toString();
  const lines = buf.split("\\n");
  buf = lines.pop();
  for (const line of lines) if (line.trim()) handle(JSON.parse(line));
});
process.stdin.on("end", () => { log({ stdin: "end" }); if (how !== "deaf") setTimeout(() => process.exit(0), 50); });
if (how !== "quiet") process.stderr.write("fake-acp starting\\n");
async function handle(m) {
  if (m.id !== undefined && m.method === undefined) { const w = waiting.get(m.id); waiting.delete(m.id); log({ answer: m }); w?.(m); return; }
  log({ method: m.method, params: m.params, job: process.env.SESSIONPIPE_CONTROL_JOB || null, fxMode: process.env.FX_PERMISSION_MODE || null, cwd: startCwd });
  if (m.method === "initialize") {
    if (how === "mute") return;
    if (how === "garbage") return reply(m.id, null);
    return reply(m.id, {
      protocolVersion: 1,
      agentInfo: { name: "@agentclientprotocol/codex-acp", title: "Codex", version: "2.2.2" },
      agentCapabilities: { loadSession: how !== "noload", promptCapabilities: how === "noimage" ? { embeddedContext: true } : how === "imagefalse" ? { image: false } : { embeddedContext: true, image: true } },
      authMethods: how === "auth" ? [{ id: "chat-gpt", name: "ChatGPT", description: "Use ChatGPT to authenticate" }] : how === "provider" ? [{ id: "goose-provider", name: "Configure Provider" }] : how === "authbare" ? [{ id: "x" }, "junk"] : [],
    });
  }
  if (m.method === "session/new") {
    if (how === "auth" || how === "authbare") return out({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Authentication required" } });
    if (how === "provider") return out({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error", data: "Failed to resolve provider: Configuration value not found: GOOSE_PROVIDER" } });
    if (how === "noid") return reply(m.id, {});
    // "shut": it opens a session, stops reading its input, and stays.
    if (how === "shut") { setInterval(() => {}, 1000); process.stdin.pause(); }
    return reply(m.id, { sessionId: ${JSON.stringify(SESSION)}, models: { availableModels: [] } });
  }
  if (m.method === "session/load") {
    if (how === "loadfail") return out({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "no such session" } });
    // The replay: history that is nobody's answer, and a question outside any turn.
    chunk("old words", "msg_old");
    update({ sessionUpdate: "tool_call", toolCallId: "exec-1", name: "exec_command", kind: "execute", title: "printf 'hi' > hello.txt", status: "completed" });
    await permission("replayed");
    return reply(m.id, {});
  }
  if (m.method === "session/cancel") { log({ cancel: m.params }); cancelled?.(); return; }
  if (m.method !== "session/prompt") return;
  const text = m.params.prompt[0].text;
  const word = text.split(/\\s/)[0];
  // Pictures come after the text, as image blocks.
  const images = m.params.prompt.filter((b) => b.type === "image");
  const done = (stopReason) => reply(m.id, stopReason === undefined ? {} : { stopReason, usage: null });
  update({ sessionUpdate: "session_info_update", _meta: { codex: { threadStatus: { type: "active" } } } });
  switch (word) {
    case "pong": chunk("pong"); return done("end_turn");
    case "two":
      chunk("I’ll create \`hello.txt\` in this folder.\\n", "msg_a");
      update({ sessionUpdate: "tool_call", toolCallId: "exec-2", name: "exec_command", kind: "execute", title: "printf 'hi' > hello.txt", status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "exec-2", status: "completed" });
      chunk("hello", "msg_b"); chunk(".txt", "msg_b"); return done("end_turn");
    case "three": chunk("one", "msg_a"); chunk("two", "msg_b"); chunk("three"); return done("end_turn");
    case "ask": {
      const a = await permission("rm -rf build");
      const b = await permission("rm -rf build");
      update({ sessionUpdate: "tool_call", toolCallId: "call_t:titled", title: "git push --force", status: "pending" });
      const c = await permission("t:titled");
      const d = await ask("session/request_permission", { sessionId: ${JSON.stringify(SESSION)}, toolCall: { toolCallId: "call_x", name: "shell" }, options: [] });
      const e = await ask("session/request_permission", { sessionId: ${JSON.stringify(SESSION)}, toolCall: { toolCallId: "" }, options: [{ optionId: "only", name: "x", kind: "reject_always" }] });
      const f = await ask("session/request_permission", { sessionId: ${JSON.stringify(SESSION)}, options: [{ optionId: "no", name: "x", kind: "reject_once" }] });
      chunk("asked: " + [a, b, c, d, e, f].map((r) => JSON.stringify(r.result.outcome)).join(" "));
      return done("end_turn");
    }
    case "many": { for (let i = 0; i < 25; i++) await permission("tool" + i); chunk("many"); return done("end_turn"); }
    case "fsreq": { const r = await ask("fs/read_text_file", { sessionId: ${JSON.stringify(SESSION)}, path: "/x" }); chunk("fs: " + JSON.stringify(r.error)); return done("end_turn"); }
    case "refuse": chunk("No."); return done("refusal");
    // An agent that turns a message's pictures down: at once, after it began, by leaving,
    // or once the turn is cancelled. The words alone it answers.
    case "picky": if (images.length) return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: "image/webp is not supported" } }); chunk("words only"); return done("end_turn");
    case "pickylate": if (images.length) { chunk("Looking"); return out({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "the model refused the image" } }); } return done("end_turn");
    case "pickytool": if (images.length) { update({ sessionUpdate: "tool_call", toolCallId: "v", status: "pending" }); return out({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "too big" } }); } return done("end_turn");
    case "pickyask": if (images.length) { await permission("look"); return out({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "too big" } }); } return done("end_turn");
    case "pickydie": if (images.length) return process.exit(3); return done("end_turn");
    case "pickyslow": if (images.length) { cancelled = () => out({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "cancelled while reading the image" } }); return; } return done("end_turn");
    case "look": chunk("I see " + images.length + " picture(s)"); return done("end_turn");
    case "max": return done("max_tokens");
    case "weird": return done("max_turn_requests");
    case "nostop": return done(undefined);
    case "wait": cancelled = () => { chunk("partial"); done("cancelled"); }; return;
    case "err": return out({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "boom" } });
    case "errcode": return out({ jsonrpc: "2.0", id: m.id, error: { code: 5 } });
    case "errdata": return out({ jsonrpc: "2.0", id: m.id, error: { code: 5, data: { message: "the data says why" } } });
    case "errsame": return out({ jsonrpc: "2.0", id: m.id, error: { code: 5, message: "same", data: "same" } });
    case "errnothing": return out({ jsonrpc: "2.0", id: m.id, error: {} });
    case "die": process.stderr.write("fatal: out of credits\\n"); return process.exit(3);
    case "exit": return process.exit(0);
    case "junk":
      raw("\\n\\nnot json\\n[1,2]\\n\\"str\\"\\n{\\"jsonrpc\\":\\"2.0\\",\\"id\\":999,\\"result\\":{}}\\n{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\\"s\\",\\"result\\":{}}\\n{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"_auth/status_update\\",\\"params\\":{}}\\n{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"session/update\\"}\\n");
      update({ sessionUpdate: "usage_update", used: 1, size: 2 });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } });
      update({ sessionUpdate: "tool_call", toolCallId: "", title: "no id" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first\\n" } });
      update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "second" } });
      return done("end_turn");
    case "blank": {
      // One write: a message, an empty line, a line of spaces, a message. The reader
      // must drop the two blanks and deliver both (the blank-line branch, on purpose).
      const line = (text, messageId) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}) } } });
      raw(line("one\\n") + "\\n\\n   \\n" + line("two", "m-blank") + "\\n");
      return done("end_turn");
    }
    // Past 4 MB by more than one 64 KB pipe read: the read that crosses 4 MB can never also
    // hold the newline, however far behind the reader is (a 20 kB margin flaked under load).
    case "bigline": raw("x".repeat(4 * 1024 * 1024 + 256 * 1024)); setTimeout(() => { raw("y".repeat(10)); setTimeout(() => { raw("\\n"); chunk("after"); done("end_turn"); }, 50); }, 50); return;
    case "titles": { for (let i = 0; i < 201; i++) update({ sessionUpdate: "tool_call", toolCallId: "t" + i, title: "tool " + i }); chunk("titled"); return done("end_turn"); }
    default: return done("end_turn");
  }
}
`,
);

const runs = (): Record<string, unknown>[] => {
  try {
    return readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};
const held: AcpHeld[] = [];
afterEach(() => {
  for (const h of held.splice(0)) h.close();
  rmSync(calls, { force: true });
});

const base = (extra: Partial<Parameters<typeof startAcp>[0]> = {}) => ({
  bin: process.execPath,
  args: [fake],
  cwd: project,
  mode: "safe" as const,
  label: "Codex",
  env: { ...process.env },
  closeGraceMs: 100,
  ...extra,
});

/** A session opened in the stand-in, kept for the afterEach close. */
async function open(extra: Partial<Parameters<typeof startAcp>[0]> = {}, how = ""): Promise<AcpHeld> {
  const r = await startAcp(base({ env: { ...process.env, FAKE_ACP: how }, ...extra }));
  if (!("held" in r)) throw new Error(JSON.stringify(r));
  held.push(r.held);
  return r.held;
}

/** Run `f` with process.platform reported as `p`; the real value is put back after. */
async function onPlatform<T>(p: NodeJS.Platform, f: () => T | Promise<T>): Promise<T> {
  const real = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  Object.defineProperty(process, "platform", { value: p, configurable: true });
  try {
    return await f();
  } finally {
    Object.defineProperty(process, "platform", real);
  }
}
const script = (p: string) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, "#!/bin/sh\n");
  chmodSync(p, 0o755);
  return p;
};

describe("the agents and where they are", () => {
  it("every agent has a harness name, a registry id and a launch line; names are unique", () => {
    expect(ACP_AGENTS.length).toBeGreaterThan(20);
    expect(new Set(ACP_HARNESSES).size).toBe(ACP_AGENTS.length);
    for (const a of ACP_AGENTS) {
      expect(a.harness).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(a.registry).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(a.bin).toMatch(/^[a-z][a-z0-9-]*$/);
    }
    expect(acpAgent("gemini-cli")).toMatchObject({ registry: "gemini", bin: "gemini", args: ["--acp"] });
    expect(acpAgent("fx")).toMatchObject({ bin: "fx", args: ["acp"], meta: { fx: { profileMcpServers: true } } });
    expect(acpAgent("claude-code")).toBeUndefined();
    expect(acpOverride("gemini-cli")).toBe("SESSIONPIPE_ACP_GEMINI_CLI");
  });
  it("what an agent's process is given per machine mode is conformance/control-acp-mode-env.json, and nothing else", () => {
    const fixture = JSON.parse(
      readFileSync(new URL("../../../conformance/control-acp-mode-env.json", import.meta.url), "utf8"),
    ) as { cases: { harness: string; mode: "safe" | "auto" | "inherit"; env: Record<string, string> }[] };
    for (const c of fixture.cases) {
      expect(acpAgent(c.harness), c.harness).toBeDefined();
      expect(acpAgent(c.harness)?.modeEnv?.[c.mode] ?? {}, c.harness).toEqual(c.env);
    }
    // Every agent that is given anything has every mode in the fixture.
    for (const a of ACP_AGENTS.filter((x) => x.modeEnv))
      for (const mode of ["safe", "auto", "inherit"])
        expect(
          fixture.cases.some((c) => c.harness === a.harness && c.mode === mode),
          `${a.harness} ${mode}`,
        ).toBe(true);
  });
  it("found by the override, on PATH, or in an installer's folder; a harness that isn't an agent is never found", async () => {
    const ext = process.platform === "win32" ? ".cmd" : "";
    const bin = path.join(tmp, "bin");
    const gemini = script(path.join(bin, `gemini${ext}`));
    const home = path.join(tmp, "home");
    const goose = script(path.join(home, ".local", "bin", `goose${ext}`));
    const empty = path.join(tmp, "empty");
    mkdirSync(empty, { recursive: true });
    expect(findAcpAgent("gemini-cli", { PATH: bin }, home, empty)).toEqual({ bin: gemini, args: ["--acp"] });
    expect(findAcpAgent("goose", { PATH: empty }, home, empty)).toEqual({ bin: goose, args: ["acp"] });
    expect(findAcpAgent("goose", { PATH: empty, SESSIONPIPE_ACP_GOOSE: gemini }, empty, empty)).toEqual({
      bin: gemini,
      args: ["acp"],
    });
    expect(findAcpAgent("kilo", { PATH: bin }, home, empty)).toBeNull();
    const fx = script(path.join(home, ".local", "bin", `fx${ext}`));
    expect(findAcpAgent("fx", { PATH: empty }, home, empty)).toEqual({
      bin: fx,
      args: ["acp"],
      meta: { fx: { profileMcpServers: true } },
      modeEnv: { safe: { FX_PERMISSION_MODE: "ask" }, auto: { FX_PERMISSION_MODE: "auto" } },
    });
    expect(findAcpAgent("codex", { PATH: bin }, home, empty)).toBeNull();
    expect(acpHarnesses({ PATH: bin, HOME: empty })).toContain("gemini-cli");
    expect(drivableHarnesses({ PATH: bin })).toContain("gemini-cli");
    await onPlatform("win32", () => {
      script(path.join(bin, "opencode.cmd"));
      expect(findAcpAgent("opencode", { PATH: bin }, empty, empty)).toEqual({
        bin: path.join(bin, "opencode.cmd"),
        args: ["acp"],
      });
    });
  });
  it.runIf(process.platform !== "win32")(
    "a machine with every agent installed lists 20: the four with their own drivers first, then the registry's order",
    () => {
      const all = path.join(tmp, "all");
      for (const n of ["claude", "codex", "agy", "grok", ...ACP_AGENTS.map((a) => a.bin)]) script(path.join(all, n));
      const listed = drivableHarnesses({ PATH: all, SESSIONPIPE_CLAUDE: path.join(all, "claude") });
      expect(listed).toHaveLength(HELLO_HARNESSES_MAX);
      expect(listed).toEqual([
        "claude-code",
        "codex",
        "antigravity",
        "grok-build",
        ...ACP_HARNESSES.slice(0, HELLO_HARNESSES_MAX - 4),
      ]);
    },
  );
  it("permissionChoice: safe refuses, auto allows, once before always, and nothing fitting is null", () => {
    const opts = [
      { optionId: "a", kind: "allow_always" },
      { optionId: "b", kind: "allow_once" },
      { optionId: "c", kind: "reject_always" },
      "junk",
      { kind: "reject_once" },
      { optionId: "d", kind: "reject_once" },
    ];
    expect(permissionChoice(opts, "safe")).toEqual({ optionId: "d", kind: "reject_once" });
    expect(permissionChoice(opts, "auto")).toEqual({ optionId: "b", kind: "allow_once" });
    // Inherit answers as safe: the agent asked because its own settings want a person.
    expect(permissionChoice(opts, "inherit")).toEqual({ optionId: "d", kind: "reject_once" });
    expect(permissionChoice(opts.slice(0, 1), "auto")).toEqual({ optionId: "a", kind: "allow_always" });
    expect(permissionChoice(opts.slice(2, 3), "safe")).toEqual({ optionId: "c", kind: "reject_always" });
    expect(permissionChoice(opts.slice(0, 2), "safe")).toBeNull();
    expect(permissionChoice("nope", "auto")).toBeNull();
  });
});

describe("one agent, driven", () => {
  it("initialize, session/new in the folder, then a turn: the chunks are the reply, in SESSIONPIPE_CONTROL_JOB", async () => {
    const seen: string[] = [];
    const log: string[] = [];
    const h = await open({ onText: (t) => seen.push(t), log: (l) => log.push(l) });
    expect(h.session).toBe(SESSION);
    expect(h.mode).toBe("api");
    expect(h.busy).toBe(false);
    expect(h.closed).toBe(false);
    expect(log).toEqual(["Codex: @agentclientprotocol/codex-acp 2.2.2 (ACP 1)"]);
    const p = h.send("pong please");
    expect(h.busy).toBe(true);
    expect(await p).toEqual({ reply: "pong" });
    expect(h.busy).toBe(false);
    expect(seen).toEqual(["pong"]);
    const [init, fresh, prompt] = runs();
    expect(init).toMatchObject({
      method: "initialize",
      job: "1",
      cwd: project,
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "sessionpipe" },
      },
    });
    expect(fresh).toMatchObject({ method: "session/new", params: { cwd: project, mcpServers: [] } });
    expect(prompt).toMatchObject({
      method: "session/prompt",
      params: { sessionId: SESSION, prompt: [{ type: "text", text: "pong please" }] },
    });
    // The next turn in the same process.
    expect(await h.send("two")).toEqual({ reply: "I’ll create `hello.txt` in this folder.\n\nhello.txt" });
    expect(await h.send("three")).toEqual({ reply: "one\n\ntwo\n\nthree" });
    expect(await h.send("silent")).toEqual({ reply: "(Codex finished without a written reply.)" });
  });
  it("permissions: safe refuses and the reply lists what, auto allows; anything else the agent asks is not found", async () => {
    const h = await open();
    expect(await h.send("ask")).toEqual({
      reply:
        'asked: {"outcome":"selected","optionId":"reject-once"} {"outcome":"selected","optionId":"reject-once"} {"outcome":"selected","optionId":"reject-once"} {"outcome":"cancelled"} {"outcome":"selected","optionId":"only"} {"outcome":"selected","optionId":"no"}' +
        "\n\n(Not allowed on this machine, since nobody was there to approve: rm -rf build, git push --force, shell.)",
    });
    expect(await h.send("many")).toEqual({
      reply: `many\n\n(Not allowed on this machine, since nobody was there to approve: ${Array.from({ length: 20 }, (_, i) => `tool${i}`).join(", ")}.)`,
    });
    expect(await h.send("fsreq")).toEqual({
      reply: 'fs: {"code":-32601,"message":"Method not found: fs/read_text_file"}',
    });
    const auto = await open({ mode: "auto" });
    expect(await auto.send("ask")).toEqual({
      reply:
        'asked: {"outcome":"selected","optionId":"allow-once"} {"outcome":"selected","optionId":"allow-once"} {"outcome":"selected","optionId":"allow-once"} {"outcome":"cancelled"} {"outcome":"cancelled"} {"outcome":"cancelled"}' +
        "\n\n(Not allowed on this machine, since nobody was there to approve: shell.)",
    });
  });
  it("how a turn ends: refusal and a cancel say so, max_tokens is an answer, anything else is an error", async () => {
    const h = await open();
    expect(await h.send("refuse")).toEqual({ reply: "No.\n\n(Codex refused the request.)" });
    expect(await h.send("max")).toEqual({ reply: "(Codex finished without a written reply.)" });
    expect(await h.send("weird")).toEqual({ reply: "", error: "Codex ended the turn with max_turn_requests" });
    expect(await h.send("nostop")).toEqual({ reply: "", error: "Codex ended the turn with no stop reason" });
    expect(await h.send("err")).toEqual({ reply: "", error: "boom" });
    expect(await h.send("errcode")).toEqual({ reply: "", error: "Codex returned error 5" });
    expect(await h.send("errdata")).toEqual({ reply: "", error: "the data says why" });
    expect(await h.send("errsame")).toEqual({ reply: "", error: "same" });
    expect(await h.send("errnothing")).toEqual({ reply: "", error: "Codex returned error ?" });
    const p = h.send("wait for it");
    await new Promise((r) => setTimeout(r, 100));
    await h.interrupt();
    expect(await p).toEqual({ reply: "partial\n\n(The turn was cancelled.)" });
    expect(runs().filter((r) => r.cancel)).toHaveLength(1);
  });
  it("a turn over its time is cancelled, then the agent is closed", async () => {
    const h = await open({ timeoutMs: 200 });
    expect(await h.send("wait")).toEqual({
      reply: "",
      error: "Codex was still working after 0 minutes, so it was stopped",
    });
    expect(runs().filter((r) => r.cancel)).toHaveLength(1);
  });
  it("lines that aren't the protocol's are skipped, a line over 4 MB is dropped, titles are kept for 200 tool calls", async () => {
    const h = await open();
    expect(await h.send("junk")).toEqual({ reply: "first\n\nsecond" });
    expect(await h.send("blank")).toEqual({ reply: "one\n\ntwo" });
    expect(await h.send("bigline")).toEqual({ reply: "after" });
    expect(await h.send("titles")).toEqual({ reply: "titled" });
  }, 20_000);
  it("the agent dies mid-turn: the error names the exit and stderr's tail, and nothing more can be sent", async () => {
    const h = await open();
    expect(await h.send("die")).toEqual({
      reply: "",
      error: "Codex exited (code 3): fake-acp starting fatal: out of credits",
    });
    expect(h.closed).toBe(true);
    expect(await h.send("pong")).toEqual({
      reply: "",
      error: "Codex exited (code 3): fake-acp starting fatal: out of credits",
    });
    await h.interrupt();
    const quiet = await open({}, "quiet");
    const before = quiet.lastUsed;
    expect(await quiet.send("exit")).toEqual({ reply: "", error: "Codex exited (code 0)" });
    expect(quiet.lastUsed).toBeGreaterThanOrEqual(before);
  });
  it("close ends stdin, then SIGTERM, then SIGKILL for an agent that ignores it; closing twice is nothing", async () => {
    const h = await open({ closeGraceMs: 50 }, "stubborn");
    h.close();
    h.close();
    await vi.waitFor(() => expect(h.closed).toBe(true), 5000);
    await new Promise((r) => setTimeout(r, 700));
    expect(h.closed).toBe(true);
    expect(await h.send("pong")).toEqual({ reply: "", error: "Codex was closed" });
    // A close after the process left is nothing either (and signals nothing: below).
    const g = await open({ closeGraceMs: 50 });
    await g.send("die");
    g.close();
    await new Promise((r) => setTimeout(r, 150));
    await onPlatform("win32", async () => {
      const w = await open({ closeGraceMs: 50 }, "stubborn");
      w.close();
      await vi.waitFor(() => expect(w.closed).toBe(true), 5000);
      await new Promise((r) => setTimeout(r, 500));
      expect(w.closed).toBe(true);
    });
  });
  it.runIf(process.platform !== "win32")(
    "an agent that goes with a message to it still unwritten: the failed write is nobody's uncaught error",
    async () => {
      const uncaught: string[] = [];
      const seen = (e: Error) => uncaught.push(e.message);
      process.on("uncaughtException", seen);
      try {
        // It has stopped reading. A message longer than a pipe holds is written to it,
        // and waits in the pipe.
        const h = await open({ closeGraceMs: 50 }, "shut");
        const sent = h.send("x".repeat(2_000_000));
        await new Promise((r) => setTimeout(r, 200));
        // It is closed, and goes: the write fails on the pipe, long after write() returned.
        // Nothing was listening on that stream, so the error was the whole process's.
        h.close();
        const out = await Promise.race([sent, new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
        expect(out).toMatchObject({ reply: "", error: expect.stringMatching(/^Codex (stopped taking input|exited)/) });
        await new Promise((r) => setTimeout(r, 300));
        expect(uncaught).toEqual([]);
        expect(h.closed).toBe(true);
      } finally {
        process.off("uncaughtException", seen);
      }
    },
  );
  it.runIf(process.platform !== "win32")(
    "an agent that stays when its input ends and ignores SIGTERM is killed, once",
    async () => {
      const h = await open({ closeGraceMs: 50 }, "deaf");
      const kill = vi.spyOn(process, "kill");
      try {
        h.close();
        await vi.waitFor(() => expect(kill.mock.calls.map((c) => c[1])).toEqual(["SIGTERM", "SIGKILL"]), 5000);
        await new Promise((r) => setTimeout(r, 700));
        // SIGTERM after the grace, SIGKILL after six of them, to its own group; nothing after it has gone.
        expect(kill.mock.calls.map((c) => c[1])).toEqual(["SIGTERM", "SIGKILL"]);
        expect(new Set(kill.mock.calls.map((c) => c[0])).size).toBe(1);
        expect(kill.mock.calls[0]?.[0]).toBeLessThan(0);
      } finally {
        kill.mockRestore();
      }
      expect(await h.send("pong")).toEqual({ reply: "", error: "Codex was closed" });
    },
  );
  it.runIf(process.platform !== "win32")(
    "a close after the agent has exited signals nothing: its group's number is no longer certain to be its own",
    async () => {
      const g = await open({ closeGraceMs: 50 });
      await g.send("die");
      const kill = vi.spyOn(process, "kill");
      try {
        g.close();
        // Past both timers (SIGTERM at 50 ms, SIGKILL at 300): each was sent to the group of
        // a process that had gone, by a number the system may have handed to another.
        await new Promise((r) => setTimeout(r, 450));
        expect(kill.mock.calls).toEqual([]);
      } finally {
        kill.mockRestore();
      }
    },
  );
  it("an agent's own meta rides on session/new and session/load, and on nothing else; without one neither carries any", async () => {
    const meta = { fx: { profileMcpServers: true } };
    const h = await open({ meta });
    expect(await h.send("pong")).toEqual({ reply: "pong" });
    const [init, fresh, prompt] = runs();
    expect(fresh).toMatchObject({ method: "session/new", params: { cwd: project, mcpServers: [], _meta: meta } });
    expect(init?.params).not.toHaveProperty("_meta");
    expect(prompt?.params).not.toHaveProperty("_meta");
    await open({ load: SESSION, meta });
    expect(runs().find((r) => r.method === "session/load")).toMatchObject({
      params: { sessionId: SESSION, _meta: meta },
    });
    await open();
    expect(
      runs()
        .filter((r) => r.method === "session/new")
        .at(-1)?.params,
    ).not.toHaveProperty("_meta");
    // Three stand-ins here: each has said its input closed before the next test reads the log.
    for (const x of held.splice(0)) x.close();
    await vi.waitFor(() => expect(runs().filter((r) => r.stdin === "end")).toHaveLength(3));
  });
  it("the agent's process gets its word for the machine's mode, over the person's own env; inherit and an agent without one leave theirs", async () => {
    const modeEnv = { safe: { FX_PERMISSION_MODE: "ask" }, auto: { FX_PERMISSION_MODE: "auto" } };
    // The person's own value, as an exported variable would give it.
    const env = { ...process.env, FX_PERMISSION_MODE: "full-access" };
    const last = () =>
      runs()
        .filter((r) => r.method === "initialize")
        .at(-1);
    for (const [mode, want] of [
      ["safe", "ask"],
      ["auto", "auto"],
      ["inherit", "full-access"],
    ] as const) {
      await open({ mode, modeEnv, env });
      expect(last(), mode).toMatchObject({ fxMode: want, job: "1" });
    }
    await open({ mode: "safe", env });
    expect(last()).toMatchObject({ fxMode: "full-access" });
    for (const x of held.splice(0)) x.close();
    await vi.waitFor(() => expect(runs().filter((r) => r.stdin === "end")).toHaveLength(4));
  });
  it("reopening: session/load where the agent can, its replay is nobody's answer; an agent that can't is unsupported", async () => {
    const seen: string[] = [];
    const h = await open({ load: SESSION, onText: (t) => seen.push(t) });
    expect(h.session).toBe(SESSION);
    expect(runs()[1]).toMatchObject({
      method: "session/load",
      params: { sessionId: SESSION, cwd: project, mcpServers: [] },
    });
    expect(seen).toEqual([]);
    expect(await h.send("pong")).toEqual({ reply: "pong" });
    const { closeGraceMs: _, ...defaultGrace } = base({ load: SESSION, env: { ...process.env, FAKE_ACP: "noload" } });
    expect(await startAcp(defaultGrace)).toEqual({
      unsupported: "Codex can't reopen a session once it has been closed (no session/load)",
    });
    expect(await startAcp(base({ load: SESSION, env: { ...process.env, FAKE_ACP: "loadfail" } }))).toEqual({
      failed: "no such session",
    });
  });
  it("opening fails in words: not signed in, no session id, an agent that says nothing, one that can't start", async () => {
    expect(await startAcp(base({ env: { ...process.env, FAKE_ACP: "auth" } }))).toEqual({
      failed:
        "Authentication required (if Codex wants a sign-in, do it at the machine's terminal: Use ChatGPT to authenticate)",
    });
    expect(await startAcp(base({ env: { ...process.env, FAKE_ACP: "authbare" } }))).toEqual({
      failed: "Authentication required (if Codex wants a sign-in, do it at the machine's terminal)",
    });
    // goose 1.55: the reason in the error's data, the way in the auth method's name.
    expect(await startAcp(base({ label: "goose", env: { ...process.env, FAKE_ACP: "provider" } }))).toEqual({
      failed:
        "Internal error: Failed to resolve provider: Configuration value not found: GOOSE_PROVIDER (if goose wants a sign-in, do it at the machine's terminal: Configure Provider)",
    });
    expect(await startAcp(base({ env: { ...process.env, FAKE_ACP: "noid" } }))).toEqual({
      failed: "Codex opened a session without naming it",
    });
    // An initialize answer that is no object says nothing about the agent, and the session still opens.
    const log: string[] = [];
    const g = await open({ log: (l) => log.push(l) }, "garbage");
    expect(log).toEqual(["Codex: agent  (ACP ?)"]);
    expect(await g.send("pong")).toEqual({ reply: "pong" });
    expect(await startAcp(base({ env: { ...process.env, FAKE_ACP: "mute" }, openTimeoutMs: 100 }))).toEqual({
      failed: "Codex didn't answer initialize in 0 s",
    });
    expect(await startAcp(base({ bin: "" }))).toMatchObject({
      failed: expect.stringMatching(/^couldn't start Codex: /),
    });
    expect(await startAcp(base({ bin: path.join(tmp, "no-such-agent") }))).toMatchObject({
      failed: expect.stringMatching(/^couldn't start Codex: spawn .* ENOENT/),
    });
  });
});

describe("a message's pictures (CONTROL.md §6 `start`, Pictures)", () => {
  /** A picture saved where the daemon would have, its name with a space and an accent. */
  const picture = (name: string, w: number, h: number): Picture => {
    const b = Buffer.alloc(33);
    Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "latin1").copy(b);
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    const dir = path.join(project, ".sessionpipe", "files", "s1", "n1");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    writeFileSync(file, b);
    return { ...pictureFacts("image/png", b)!, path: file, size: b.length };
  };
  type Block = { type: string; text?: string; mimeType?: string; data?: string; uri?: string };
  const prompts = () =>
    runs()
      .filter((r) => r.method === "session/prompt")
      .map((r) => (r.params as { prompt: Block[] }).prompt);

  it("an agent that takes images: the text first, then each picture it takes as an image block, in order", async () => {
    const log: string[] = [];
    const h = await open({ log: (l) => log.push(l) });
    const a = picture("shot é 1.png", 396, 132);
    const b = picture("shot é 2.png", 20, 30);
    const huge = picture("huge.png", 3001, 10);
    expect(await h.send("look at these", [a, huge, b])).toEqual({ reply: "I see 2 picture(s)", native: 2 });
    const [prompt] = prompts();
    expect(prompt).toEqual([
      { type: "text", text: "look at these" },
      {
        type: "image",
        mimeType: "image/png",
        data: readFileSync(a.path).toString("base64"),
        uri: pathToFileURL(a.path).href,
      },
      {
        type: "image",
        mimeType: "image/png",
        data: readFileSync(b.path).toString("base64"),
        uri: pathToFileURL(b.path).href,
      },
    ]);
    // None it takes, or none at all: the text alone, as before.
    expect(await h.send("look again", [huge])).toEqual({ reply: "I see 0 picture(s)", native: 0 });
    expect(await h.send("look once more")).toEqual({ reply: "I see 0 picture(s)" });
    expect(prompts().slice(1)).toEqual([
      [{ type: "text", text: "look again" }],
      [{ type: "text", text: "look once more" }],
    ]);
  });

  it("a picture gone between save and turn is left out; the text still goes", async () => {
    const h = await open();
    const a = picture("gone.png", 10, 10);
    rmSync(a.path);
    expect(await h.send("look", [a])).toEqual({ reply: "I see 0 picture(s)", native: 0 });
    expect(prompts()).toEqual([[{ type: "text", text: "look" }]]);
  });

  it("an agent that doesn't say it takes images, or says it doesn't: the text alone, after a reopen too", async () => {
    for (const how of ["noimage", "imagefalse"]) {
      const h = await open({}, how);
      expect(await h.send("look", [picture("a.png", 10, 10)])).toEqual({ reply: "I see 0 picture(s)", native: 0 });
      const r = await startAcp(base({ env: { ...process.env, FAKE_ACP: how }, load: SESSION }));
      if (!("held" in r)) throw new Error(JSON.stringify(r));
      held.push(r.held);
      expect(await r.held.send("look", [picture("b.png", 10, 10)])).toEqual({
        reply: "I see 0 picture(s)",
        native: 0,
      });
    }
    expect(prompts()).toEqual(Array.from({ length: 4 }, () => [{ type: "text", text: "look" }]));
  });

  it("refused with its pictures before it did anything: the same message once more as text alone", async () => {
    const log: string[] = [];
    const h = await open({ log: (l) => log.push(l) });
    // It went as text alone in the end: none of its pictures went natively.
    expect(await h.send("picky one", [picture("a.png", 10, 10)])).toEqual({ reply: "words only", native: 0 });
    const [first, second] = prompts();
    expect(first?.map((x) => x.type)).toEqual(["text", "image"]);
    expect(second).toEqual([{ type: "text", text: "picky one" }]);
    expect(log).toContain(
      "Codex refused the message with its pictures (Invalid params: image/webp is not supported); sent again as text alone",
    );
    // Without pictures the same refusal is the turn's own answer: nothing is sent again.
    expect(await h.send("err")).toEqual({ reply: "", error: "boom" });
    expect(prompts()).toHaveLength(3);
  });

  it("refused after it wrote, called a tool or asked, after its time, or by leaving: as it stands, never sent twice", async () => {
    const h = await open();
    const a = picture("a.png", 10, 10);
    expect(await h.send("pickylate", [a])).toEqual({ reply: "", error: "the model refused the image", native: 1 });
    expect(await h.send("pickytool", [a])).toEqual({ reply: "", error: "too big", native: 1 });
    expect(await h.send("pickyask", [a])).toEqual({ reply: "", error: "too big", native: 1 });
    expect(prompts()).toHaveLength(3);
    const slow = await open({ timeoutMs: 200 });
    expect(await slow.send("pickyslow", [a])).toEqual({
      reply: "",
      error: "cancelled while reading the image",
      native: 1,
    });
    const dies = await open();
    expect((await dies.send("pickydie", [a])).error).toMatch(/^Codex exited \(code 3\)/);
    expect(prompts()).toHaveLength(5);
  });
});

describe("a launcher script the agent can't be run through (#165)", () => {
  it("startAcp says so instead of spawning it", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sp-acp-shim-"));
    const bat = path.join(dir, "codex-acp.bat");
    writeFileSync(bat, "@echo off\r\nsomething %*\r\n");
    expect(await startAcp(base({ bin: bat, args: [] }))).toEqual({
      failed: expect.stringMatching(/^couldn't start Codex: codex-acp\.bat is a launcher script /),
    });
    rmSync(dir, { recursive: true, force: true });
  });
});
