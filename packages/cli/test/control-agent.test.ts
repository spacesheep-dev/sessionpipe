// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunOptions, RunResult } from "@sessionpipe/core";
import { AGENT_SESSION } from "@sessionpipe/core/control";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Carried, ControlDaemon, type DaemonDeps, type SdkHost, type SdkSession } from "../src/control/daemon.js";
import { type AskRequest, ask, askMany, type LocalReply } from "../src/control/local.js";
import { type ControlConfig, type ControlMode, type PairedReceiver, readState } from "../src/control/store.js";
import { FakeReceiver } from "./helpers/receiver.js";

const ALL_MODES = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"];
const AGENT_A_SID = "11111111-1111-4111-8111-111111111111";
const AGENT_A_SID2 = "11111111-1111-4111-8111-111111111112";
const AGENT_B_SID = "22222222-2222-4222-8222-222222222222";
const HUMAN_SID = "33333333-3333-4333-8333-333333333333";
const CODEX_RECV = "codex-agent-1";
const CODEX_THREAD = "0199b6f2-7c1d-7e3a-9b4c-5d6e7f8a9b0c";
const ACP_RECV = "acp-agent-1";

interface RecordedRun {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

let tmp: string;
let rx: FakeReceiver;
let d: ControlDaemon | null = null;
let project: string;
let configDir: string;
let codexHome: string;
let sock: string;
let runs: RecordedRun[];

function makeCfg(mode: ControlMode = "auto", over: Partial<ControlConfig> = {}): ControlConfig {
  return {
    name: "testbox",
    folders: [project],
    mode,
    ask: true,
    limits: { start_concurrent: 6, start_per_hour: 50, headless: 6, copies_per_day: 10 },
    receivers: [
      {
        url: rx.url,
        control: `${rx.url}/api/sessionpipe/v1/control`,
        rpId: "localhost",
        machine: rx.machine,
        token: rx.token,
        keys: [{ ...rx.passkey.key, added_at: new Date().toISOString() }],
        paired_at: new Date().toISOString(),
      },
    ],
    ...over,
  };
}

function makeTranscript(sid: string): void {
  const dir = path.join(configDir, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "user", cwd: project, message: { content: "hi" } })}\n`);
  const past = new Date(Date.now() - 600_000);
  utimesSync(file, past, past);
}

function makeCodexRollout(threadId: string): void {
  const day = path.join(codexHome, "sessions", "2026", "10", "28");
  mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-10-28T10-00-00-${threadId}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "session_meta", payload: { id: threadId, cwd: project } })}\n`);
  const past = new Date(Date.now() - 600_000);
  utimesSync(file, past, past);
}

function fastRun(bin: string, args: string[], o: RunOptions): Promise<RunResult> {
  runs.push({ bin, args, cwd: o.cwd, env: o.env });
  if (bin === "codex") {
    const resume = args[1] === "resume";
    const thread = resume ? (args[args.indexOf("--") + 1] as string) : CODEX_THREAD;
    if (!resume) makeCodexRollout(thread);
    const lines = [
      { type: "thread.started", thread_id: thread },
      { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "codex ok" } },
      { type: "turn.completed" },
    ];
    return Promise.resolve({
      code: 0,
      signal: null,
      stdout: lines.map((l) => JSON.stringify(l)).join("\n"),
      stderr: "",
      tooBig: false,
      timedOut: false,
    });
  }
  const i = args.indexOf("--session-id");
  const j = args.indexOf("--resume");
  const sid = (i >= 0 ? args[i + 1] : args[j + 1]) as string;
  if (i >= 0) makeTranscript(sid);
  return Promise.resolve({
    code: 0,
    signal: null,
    stdout: JSON.stringify({ type: "result", is_error: false, result: "claude ok", session_id: sid }),
    stderr: "",
    tooBig: false,
    timedOut: false,
  });
}

async function startDaemon(
  o: { mode?: ControlMode; sdk?: SdkHost | null; run?: DaemonDeps["run"]; extra?: Partial<DaemonDeps> } = {},
): Promise<void> {
  d = new ControlDaemon(makeCfg(o.mode ?? "auto"), path.join(tmp, "state", "control"), sock, {
    now: Date.now,
    fetch,
    log: () => {},
    claudeDirs: () => [configDir],
    claude: () => ({ bin: "claude", caps: { hasMode: true, modes: ALL_MODES, promptsNone: false, fork: true } }),
    codex: () => "codex",
    run: o.run ?? fastRun,
    sdk: o.sdk ?? null,
    env: { ...process.env, CODEX_HOME: codexHome, SESSIONPIPE_AGENT_ID: "stale-daemon-shell-agent" },
    ...o.extra,
  });
  await d.start();
}

const flag = (args: string[] | undefined, f: string): string | undefined =>
  args?.includes(f) ? args[args.indexOf(f) + 1] : undefined;

const askReq = (over: Partial<AskRequest>): AskRequest => ({
  op: "ask",
  harness: "claude-code",
  text: "check this",
  cwd: project,
  chain: [],
  ...over,
});

const sendAsk = async (
  req: AskRequest,
): Promise<{ replies: LocalReply[]; end: Awaited<ReturnType<typeof askMany>> }> => {
  const replies: LocalReply[] = [];
  const end = await askMany(sock, req, (r) => replies.push(r), 10_000);
  return { replies, end };
};

beforeAll(async () => {
  rx = new FakeReceiver();
  await rx.start();
});

afterAll(async () => {
  await rx.stop();
});

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "sp-agent-"));
  project = path.join(tmp, "project");
  configDir = path.join(tmp, "claude-config");
  codexHome = path.join(tmp, "codex-home");
  sock = process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(tmp)}` : path.join(tmp, "control.sock");
  mkdirSync(project, { recursive: true });
  mkdirSync(path.join(configDir, "sessions"), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  runs = [];
  rx.queue.clear();
  rx.acks.length = 0;
  rx.hellos.length = 0;
});

afterEach(async () => {
  if (d) {
    await d.stop();
    d = null;
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 25, retryDelay: 150 });
});

describe("agent_id ownership persistence & env propagation", () => {
  it("stamps SESSIONPIPE_AGENT_ID on start, persists across restart, propagates to prompts, and keeps human runs clean", async () => {
    await startDaemon({ mode: "auto" });

    const q1 = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "initial task",
      permission: "edits",
      agent_id: "chief-of-staff",
    });
    expect(await rx.waitAck(q1.id)).toMatchObject({ outcome: "delivered" });
    expect(runs[0]?.env.SESSIONPIPE_AGENT_ID).toBe("chief-of-staff");

    const stateFile = path.join(tmp, "state", "control", "state.json");
    const persisted = JSON.parse(readFileSync(stateFile, "utf8")) as { agents?: Record<string, string> };
    expect(persisted.agents?.[`claude-code:${AGENT_A_SID}`]).toBe("chief-of-staff");

    await d!.stop();
    d = null;
    await startDaemon({ mode: "auto" });

    const q2 = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "follow up",
    });
    expect(await rx.waitAck(q2.id)).toMatchObject({ outcome: "delivered" });
    expect(runs[1]?.env.SESSIONPIPE_AGENT_ID).toBe("chief-of-staff");

    const q3 = await rx.send({
      kind: "start",
      session: `claude-code:${HUMAN_SID}`,
      cwd: project,
      text: "human task",
    });
    expect(await rx.waitAck(q3.id)).toMatchObject({ outcome: "delivered" });
    expect(runs[2]?.env.SESSIONPIPE_AGENT_ID).toBeUndefined();
  });

  it("enforces the single-owner (1:N) invariant and never lets a colliding start hijack an existing session", async () => {
    await startDaemon({ mode: "auto" });

    const q1 = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "owned by a",
      agent_id: "agent-a",
    });
    expect(await rx.waitAck(q1.id)).toMatchObject({ outcome: "delivered" });

    const q2 = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "hijack attempt",
      agent_id: "agent-b",
    });
    expect(await rx.waitAck(q2.id)).toMatchObject({ outcome: "refused", code: "scope" });

    makeTranscript(HUMAN_SID);
    const q3 = await rx.send({
      kind: "start",
      session: `claude-code:${HUMAN_SID}`,
      cwd: project,
      text: "hijack human",
      agent_id: "agent-a",
    });
    expect(await rx.waitAck(q3.id)).toMatchObject({ outcome: "refused", code: "bad_session" });
    const state = JSON.parse(readFileSync(path.join(tmp, "state", "control", "state.json"), "utf8")) as {
      agents?: Record<string, string>;
    };
    expect(state.agents?.[`claude-code:${HUMAN_SID}`]).toBeUndefined();
  });

  it("ignores malformed agent entries in persisted state.json and keeps valid ones", () => {
    const file = path.join(tmp, "state.json");
    writeFileSync(
      file,
      JSON.stringify({
        agents: {
          [`claude-code:${AGENT_A_SID}`]: "valid-agent",
          [`claude-code:${AGENT_B_SID}`]: "INVALID_UPPER",
          [`claude-code:${HUMAN_SID}`]: 123,
        },
      }),
    );
    const loaded = readState(file);
    expect(loaded.agents).toEqual({ [`claude-code:${AGENT_A_SID}`]: "valid-agent" });
  });

  it("propagates agent_id to forked Claude Code copies and resolves copies back to their original owner", async () => {
    const COPY_SID = "44444444-4444-4444-8444-444444444444";
    const forkRun = (bin: string, args: string[], o: RunOptions): Promise<RunResult> => {
      runs.push({ bin, args, cwd: o.cwd, env: o.env });
      if (args.includes("--fork-session")) {
        makeTranscript(COPY_SID);
        return Promise.resolve({
          code: 0,
          signal: null,
          stdout: JSON.stringify({ type: "result", is_error: false, result: "forked ok", session_id: COPY_SID }),
          stderr: "",
          tooBig: false,
          timedOut: false,
        });
      }
      return fastRun(bin, args, o);
    };
    await startDaemon({ mode: "auto", run: forkRun });

    const s1 = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "owned root",
      agent_id: "fork-owner",
    });
    expect(await rx.waitAck(s1.id)).toMatchObject({ outcome: "delivered" });

    // Hold original session in a live window so follow-up prompt forks a copy.
    writeFileSync(
      path.join(configDir, "sessions", `${process.pid}.json`),
      JSON.stringify({ sessionId: AGENT_A_SID, pid: process.pid, kind: "interactive" }),
    );
    const pFork = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "follow up in fork",
    });
    expect(await rx.waitAck(pFork.id)).toMatchObject({
      outcome: "delivered",
      mode: "fork",
      session: `claude-code:${COPY_SID}`,
      copy_of: `claude-code:${AGENT_A_SID}`,
    });
    const stateFile = path.join(tmp, "state", "control", "state.json");
    const persisted = JSON.parse(readFileSync(stateFile, "utf8")) as { agents?: Record<string, string> };
    expect(persisted.agents?.[`claude-code:${COPY_SID}`]).toBe("fork-owner");

    // Even if state only records the original owner (not the copy key), agentOf resolves via originalOf.
    await d!.stop();
    d = null;
    const saved = JSON.parse(readFileSync(stateFile, "utf8")) as { agents?: Record<string, string> };
    delete saved.agents?.[`claude-code:${COPY_SID}`];
    writeFileSync(stateFile, JSON.stringify(saved));
    await startDaemon({ mode: "auto", run: forkRun });
    makeTranscript(HUMAN_SID);
    const copyAskHuman = await sendAsk(
      askReq({ from: `claude-code:${COPY_SID}`, session: `claude-code:${HUMAN_SID}` }),
    );
    expect(copyAskHuman.end).toMatchObject({ op: "refused", code: "scope" });
  });

  it("records agent_id and injects SESSIONPIPE_AGENT_ID when starting an ACP session", async () => {
    const fakeAcp = path.join(tmp, "fake-acp.cjs");
    const seenFile = path.join(tmp, "acp-env.json");
    writeFileSync(
      fakeAcp,
      `const fs = require("fs");
const os = require("os");
process.chdir(os.tmpdir());
let buf = "";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (b) => {
  buf += b.toString();
  const lines = buf.split("\\n");
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") {
      fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ agentId: process.env.SESSIONPIPE_AGENT_ID || null }));
      out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1" }, agentCapabilities: { loadSession: true }, authMethods: [] } });
    } else if (m.method === "session/new") {
      out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "acp-real-1" } });
    } else if (m.method === "session/prompt") {
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-real-1", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "acp ok" } } } });
      out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
`,
    );
    await startDaemon({
      mode: "auto",
      extra: { acp: (h) => (h === "goose" ? { bin: process.execPath, args: [fakeAcp] } : null) },
    });

    const q = await rx.send({
      kind: "start",
      session: `goose:${ACP_RECV}`,
      cwd: project,
      text: "hello acp",
      agent_id: "acp-owner",
    });
    expect(await rx.waitAck(q.id)).toMatchObject({ outcome: "delivered", mode: "api", reply: "acp ok" });
    expect(JSON.parse(readFileSync(seenFile, "utf8"))).toEqual({ agentId: "acp-owner" });
    const persisted = JSON.parse(readFileSync(path.join(tmp, "state", "control", "state.json"), "utf8")) as {
      agents?: Record<string, string>;
    };
    expect(persisted.agents?.[`goose:${ACP_RECV}`]).toBe("acp-owner");
  });
});

describe("tree-scoped ask", () => {
  it("refuses cross-tree and human-target asks with `scope`, allows same-agent asks, and inherits agent_id on new children", async () => {
    await startDaemon({ mode: "auto" });

    for (const [sid, agent] of [
      [AGENT_A_SID, "agent-a"],
      [AGENT_A_SID2, "agent-a"],
      [AGENT_B_SID, "agent-b"],
    ] as const) {
      const q = await rx.send({
        kind: "start",
        session: `claude-code:${sid}`,
        cwd: project,
        text: "boot",
        agent_id: agent,
      });
      expect(await rx.waitAck(q.id)).toMatchObject({ outcome: "delivered" });
    }
    makeTranscript(HUMAN_SID);

    const askHuman = await sendAsk(askReq({ from: `claude-code:${AGENT_A_SID}`, session: `claude-code:${HUMAN_SID}` }));
    expect(askHuman.end).toMatchObject({ op: "refused", code: "scope" });

    const askOtherAgent = await sendAsk(
      askReq({ from: `claude-code:${AGENT_A_SID}`, session: `claude-code:${AGENT_B_SID}` }),
    );
    expect(askOtherAgent.end).toMatchObject({ op: "refused", code: "scope" });

    const runsBeforeOwn = runs.length;
    const askOwn = await sendAsk(
      askReq({ from: `claude-code:${AGENT_A_SID}`, session: `claude-code:${AGENT_A_SID2}` }),
    );
    expect(askOwn.end).toMatchObject({ op: "answer", session: `claude-code:${AGENT_A_SID2}` });
    expect(runs[runsBeforeOwn]?.env.SESSIONPIPE_AGENT_ID).toBe("agent-a");

    const runsBeforeChild = runs.length;
    const askChild = await sendAsk(askReq({ from: `claude-code:${AGENT_A_SID}`, harness: "codex" }));
    expect(askChild.end).toMatchObject({ op: "answer" });
    const childSession = (askChild.end as { session: string }).session;
    expect(runs[runsBeforeChild]?.env.SESSIONPIPE_AGENT_ID).toBe("agent-a");

    const state = JSON.parse(readFileSync(path.join(tmp, "state", "control", "state.json"), "utf8")) as {
      agents?: Record<string, string>;
    };
    expect(state.agents?.[childSession]).toBe("agent-a");

    const childAskHuman = await sendAsk(askReq({ from: `codex:${CODEX_THREAD}`, session: `claude-code:${HUMAN_SID}` }));
    expect(childAskHuman.end).toMatchObject({ op: "refused", code: "scope" });

    const childAskOwn = await sendAsk(
      askReq({ from: `codex:${CODEX_THREAD}`, session: `claude-code:${AGENT_A_SID2}` }),
    );
    expect(childAskOwn.end).toMatchObject({ op: "answer" });

    const humanAsk = await sendAsk(askReq({ from: `claude-code:${HUMAN_SID}`, session: `claude-code:${AGENT_B_SID}` }));
    expect(humanAsk.end).toMatchObject({ op: "answer" });

    // Chain-based ownership lookup when `from` is omitted or unowned.
    const chainAskHuman = await sendAsk(
      askReq({ chain: [`claude-code:${AGENT_A_SID}`], session: `claude-code:${HUMAN_SID}` }),
    );
    expect(chainAskHuman.end).toMatchObject({ op: "refused", code: "scope" });
  });

  it("handles nested asks through an active unowned ask and omits agent_id on subagent delegation events", async () => {
    let releaseOuter!: () => void;
    let enteredOuter!: () => void;
    const outerReady = new Promise<void>((r) => {
      enteredOuter = r;
    });
    const nestedRun = (bin: string, args: string[], o: RunOptions): Promise<RunResult> => {
      runs.push({ bin, args, cwd: o.cwd, env: o.env });
      if (args.includes(HUMAN_SID)) {
        enteredOuter();
        return new Promise((resolve) => {
          releaseOuter = () =>
            resolve({
              code: 0,
              signal: null,
              stdout: JSON.stringify({ type: "result", is_error: false, result: "outer ok", session_id: HUMAN_SID }),
              stderr: "",
              tooBig: false,
              timedOut: false,
            });
        });
      }
      return fastRun(bin, args, o);
    };
    await startDaemon({
      mode: "auto",
      run: nestedRun,
    });

    makeTranscript(HUMAN_SID);
    makeTranscript(AGENT_B_SID);

    // Start an outer ask targeting HUMAN_SID (unowned), then send a nested ask from HUMAN_SID to AGENT_B_SID.
    const outerPromise = sendAsk(askReq({ from: `claude-code:${AGENT_B_SID}`, session: `claude-code:${HUMAN_SID}` }));
    await outerReady;
    const nested = await sendAsk(
      askReq({
        from: `claude-code:${HUMAN_SID}`,
        chain: [`claude-code:${AGENT_B_SID}`],
        session: `claude-code:${AGENT_B_SID}`,
      }),
    );
    // Loop check fires after callerAgentOf returns undefined for unowned active ask target.
    expect(nested.end).toMatchObject({ op: "refused", code: "loop" });
    releaseOuter();
    expect((await outerPromise).end).toMatchObject({ op: "answer" });

    // Subagent facts carrying `parent_id` should not stamp `agent_id` on emitted delegation events.
    const s = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "subagent owner",
      agent_id: "agent-sub",
    });
    expect(await rx.waitAck(s.id)).toMatchObject({ outcome: "delivered" });
    const factsDir = path.join(tmp, "state", "facts", "claude-code");
    mkdirSync(factsDir, { recursive: true });
    writeFileSync(
      path.join(factsDir, `${AGENT_A_SID}.json`),
      JSON.stringify({
        session: { parent_id: HUMAN_SID, cwd: project },
      }),
    );
    const subAsk = await sendAsk(askReq({ from: `claude-code:${AGENT_A_SID}`, harness: "claude-code" }));
    expect(subAsk.end).toMatchObject({ op: "answer" });
  });
});

describe("dynamic per-turn permission narrowing on prompt", () => {
  it("narrows a turn without mutating the recorded baseline, acks applied, and refuses widening", async () => {
    await startDaemon({ mode: "auto" });

    const s1 = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "start at edits",
      permission: "edits",
    });
    expect(await rx.waitAck(s1.id)).toMatchObject({ outcome: "delivered", applied: { permission: "edits" } });
    expect(flag(runs[0]?.args, "--permission-mode")).toBe("acceptEdits");

    const p1 = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "inspect only",
      permission: "read",
    });
    expect(await rx.waitAck(p1.id)).toMatchObject({ outcome: "delivered", applied: { permission: "read" } });
    expect(flag(runs[1]?.args, "--permission-mode")).toBe("plan");

    const p2 = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "back to normal edits",
    });
    expect(await rx.waitAck(p2.id)).toMatchObject({ outcome: "delivered" });
    expect(flag(runs[2]?.args, "--permission-mode")).toBe("acceptEdits");

    const p3 = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "safe turn",
      permission: "safe",
    });
    expect(await rx.waitAck(p3.id)).toMatchObject({ outcome: "delivered", applied: { permission: "safe" } });
    expect(flag(runs[3]?.args, "--permission-mode")).toBe("dontAsk");

    const pWiden = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "try auto",
      permission: "auto",
    });
    expect(await rx.waitAck(pWiden.id)).toMatchObject({ outcome: "refused", code: "permission" });
    expect(runs).toHaveLength(4);

    const s2 = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_B_SID}`,
      cwd: project,
      text: "start at safe",
      permission: "safe",
    });
    expect(await rx.waitAck(s2.id)).toMatchObject({ outcome: "delivered", applied: { permission: "safe" } });
    const pWidenSafe = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_B_SID}`,
      text: "widen to edits",
      permission: "edits",
    });
    expect(await rx.waitAck(pWidenSafe.id)).toMatchObject({ outcome: "refused", code: "permission" });
  });

  it("narrows Codex turns and refuses unsupported Codex/ACP prompt permissions", async () => {
    await startDaemon({ mode: "auto" });

    const s = await rx.send({
      kind: "start",
      session: `codex:${CODEX_RECV}`,
      cwd: project,
      text: "start codex",
      permission: "auto",
      agent_id: "codex-owner",
    });
    expect(await rx.waitAck(s.id)).toMatchObject({ outcome: "delivered", applied: { permission: "auto" } });
    expect(runs[0]?.env.SESSIONPIPE_AGENT_ID).toBe("codex-owner");

    const pRead = await rx.send({
      kind: "prompt",
      session: `codex:${CODEX_RECV}`,
      text: "read only",
      permission: "read",
    });
    expect(await rx.waitAck(pRead.id)).toMatchObject({ outcome: "delivered", applied: { permission: "read" } });
    expect(runs[1]?.args.join(" ")).toContain('sandbox_mode="read-only"');
    expect(runs[1]?.env.SESSIONPIPE_AGENT_ID).toBe("codex-owner");

    const pEdits = await rx.send({
      kind: "prompt",
      session: `codex:${CODEX_RECV}`,
      text: "edits?",
      permission: "edits",
    });
    expect(await rx.waitAck(pEdits.id)).toMatchObject({ outcome: "refused", code: "permission" });

    writeFileSync(
      path.join(tmp, "state", "control", "aliases.json"),
      JSON.stringify({
        [`codex:${CODEX_RECV}`]: { id: CODEX_THREAD, cwd: project, at: new Date().toISOString(), permission: "auto" },
        [`goose:${ACP_RECV}`]: { id: "goose-real-1", cwd: project, at: new Date().toISOString() },
      }),
    );
    await d!.stop();
    d = null;
    await startDaemon({ mode: "auto" });
    const pAcp = await rx.send({
      kind: "prompt",
      session: `goose:${ACP_RECV}`,
      text: "try permission on acp",
      permission: "read",
    });
    expect(await rx.waitAck(pAcp.id)).toMatchObject({ outcome: "refused", code: "permission" });
  });

  it("drops a wider held SDK session when a prompt requests narrower permission", async () => {
    let closed = 0;
    const sdk: SdkHost = {
      start(o) {
        makeTranscript(o.session);
        return {
          busy: false,
          lastUsed: Date.now(),
          send: async () => ({ reply: "sdk ok" }),
          interrupt: async () => {},
          close: () => {
            closed++;
          },
        };
      },
    };
    await startDaemon({ mode: "auto", sdk });

    const s = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "open in sdk at edits",
      permission: "edits",
    });
    expect(await rx.waitAck(s.id)).toMatchObject({
      outcome: "delivered",
      mode: "sdk",
      applied: { permission: "edits" },
    });

    const pNarrow = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "narrow to read",
      permission: "read",
    });
    expect(await rx.waitAck(pNarrow.id)).toMatchObject({
      outcome: "delivered",
      mode: "resume",
      applied: { permission: "read" },
    });
    expect(closed).toBe(1);
    expect(flag(runs[0]?.args, "--permission-mode")).toBe("plan");
  });

  it("keeps a held SDK session when prompt permission matches its opened level, and enforces safe/inherit machine ceilings", async () => {
    let closed = 0;
    const sdk: SdkHost = {
      start(o) {
        makeTranscript(o.session);
        return {
          busy: false,
          lastUsed: Date.now(),
          send: async () => ({ reply: "sdk same" }),
          interrupt: async () => {},
          close: () => {
            closed++;
          },
        };
      },
    };
    await startDaemon({ mode: "auto", sdk });

    const s = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "open sdk",
      permission: "edits",
    });
    expect(await rx.waitAck(s.id)).toMatchObject({ outcome: "delivered", mode: "sdk" });

    const pSame = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "same level",
      permission: "edits",
    });
    expect(await rx.waitAck(pSame.id)).toMatchObject({
      outcome: "delivered",
      mode: "sdk",
      applied: { permission: "edits" },
    });
    expect(closed).toBe(0);

    // Ceiling enforcement on `safe` and `inherit` machine modes.
    await d!.stop();
    d = null;
    await startDaemon({ mode: "safe" });
    const pSafeCeil = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "too wide for safe",
      permission: "edits",
    });
    expect(await rx.waitAck(pSafeCeil.id)).toMatchObject({
      outcome: "refused",
      code: "permission",
      detail: expect.stringContaining("safe mode"),
    });

    await d!.stop();
    d = null;
    await startDaemon({ mode: "inherit" });
    const pInheritCeil = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "too wide for inherit",
      permission: "edits",
    });
    expect(await rx.waitAck(pInheritCeil.id)).toMatchObject({
      outcome: "refused",
      code: "permission",
      detail: expect.stringContaining("inherit mode"),
    });
  });

  it("refuses explicit prompt.permission as unsupported when session is live via waiter or mid-turn, and re-checks Codex baseline after concurrent start", async () => {
    await startDaemon({ mode: "auto" });
    makeTranscript(AGENT_A_SID);
    makeTranscript(AGENT_B_SID);

    // Live waiter on AGENT_A_SID.
    const waiterPromise = ask(sock, { op: "wait", session: `claude-code:${AGENT_A_SID}` }, 5000);
    await new Promise((r) => setTimeout(r, 50));
    const pWaiter = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "narrow on waiter",
      permission: "read",
    });
    expect(await rx.waitAck(pWaiter.id)).toMatchObject({
      outcome: "unsupported",
      detail: expect.stringContaining("waiter"),
    });

    // Mid-turn on AGENT_B_SID.
    await ask(
      sock,
      { op: "event", session: `claude-code:${AGENT_B_SID}`, cwd: project, event: "UserPromptSubmit" },
      2000,
    );
    const pTurn = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_B_SID}`,
      text: "narrow mid-turn",
      permission: "read",
    });
    expect(await rx.waitAck(pTurn.id)).toMatchObject({
      outcome: "unsupported",
      detail: expect.stringContaining("mid-turn"),
    });

    // Concurrent Codex start (at `safe`) + queued prompt (requesting `auto`) exercises re-check inside serial().
    let releaseStart!: () => void;
    let startEntered!: () => void;
    const startReady = new Promise<void>((r) => {
      startEntered = r;
    });
    const slowCodexStart = (bin: string, args: string[], o: RunOptions): Promise<RunResult> => {
      if (bin === "codex" && args[1] !== "resume") {
        startEntered();
        return new Promise((resolve) => {
          releaseStart = () => resolve(fastRun(bin, args, o));
        });
      }
      return fastRun(bin, args, o);
    };
    await d!.stop();
    await waiterPromise.catch(() => {});
    d = null;
    await startDaemon({ mode: "auto", run: slowCodexStart });

    const receiver = makeCfg("auto").receivers[0] as PairedReceiver;
    const qStart = await rx.send(
      {
        kind: "start",
        session: `codex:${CODEX_RECV}`,
        cwd: project,
        text: "start safe",
        permission: "safe",
      },
      { hold: true },
    );
    void d!.handle(receiver, qStart as Carried);
    await startReady;
    const qPrompt = await rx.send(
      {
        kind: "prompt",
        session: `codex:${CODEX_RECV}`,
        text: "try auto while start in flight",
        permission: "auto",
      },
      { hold: true },
    );
    void d!.handle(receiver, qPrompt as Carried);
    await new Promise((r) => setTimeout(r, 80));
    releaseStart();
    expect(await rx.waitAck(qStart.id)).toMatchObject({ outcome: "delivered" });
    expect(await rx.waitAck(qPrompt.id)).toMatchObject({ outcome: "refused", code: "permission" });
  });
});

describe("remote Stop Agent (cancel by agent_id)", () => {
  it("cancels every active run owned by target agent_id while leaving other agents and human runs untouched", async () => {
    const active = new Map<string, { release: () => void; aborted: boolean }>();
    const blockingRun = (bin: string, args: string[], o: RunOptions): Promise<RunResult> => {
      runs.push({ bin, args, cwd: o.cwd, env: o.env });
      const i = args.indexOf("--session-id");
      const j = args.indexOf("--resume");
      const sid = (i >= 0 ? args[i + 1] : args[j + 1]) as string;
      if (i >= 0) makeTranscript(sid);
      return new Promise<RunResult>((resolve) => {
        const entry = {
          aborted: false,
          release: () =>
            resolve({
              code: 0,
              signal: null,
              stdout: JSON.stringify({ type: "result", is_error: false, result: `done ${sid}`, session_id: sid }),
              stderr: "",
              tooBig: false,
              timedOut: false,
            }),
        };
        active.set(sid, entry);
        o.signal?.addEventListener(
          "abort",
          () => {
            entry.aborted = true;
            resolve({
              code: null,
              signal: "SIGTERM",
              stdout: "",
              stderr: "",
              tooBig: false,
              timedOut: false,
              stopped: true,
            });
          },
          { once: true },
        );
      });
    };

    await startDaemon({ mode: "auto", run: blockingRun });

    const qA1 = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "a1",
      agent_id: "agent-a",
    });
    const qA2 = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID2}`,
      cwd: project,
      text: "a2",
      agent_id: "agent-a",
    });
    const qB1 = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_B_SID}`,
      cwd: project,
      text: "b1",
      agent_id: "agent-b",
    });
    const qH1 = await rx.send({
      kind: "start",
      session: `claude-code:${HUMAN_SID}`,
      cwd: project,
      text: "h1",
    });

    for (let t = 0; t < 200 && active.size < 4; t++) await new Promise((r) => setTimeout(r, 15));
    expect(active.size).toBe(4);

    const qStop = await rx.send({
      kind: "cancel",
      session: AGENT_SESSION,
      text: undefined,
      agent_id: "agent-a",
    });
    const stopAck = await rx.waitAck(qStop.id);
    expect(stopAck).toMatchObject({
      outcome: "delivered",
      detail: "stopped 2 active run(s) for agent agent-a",
    });

    expect(active.get(AGENT_A_SID)?.aborted).toBe(true);
    expect(active.get(AGENT_A_SID2)?.aborted).toBe(true);
    expect(active.get(AGENT_B_SID)?.aborted).toBe(false);
    expect(active.get(HUMAN_SID)?.aborted).toBe(false);

    active.get(AGENT_B_SID)?.release();
    active.get(HUMAN_SID)?.release();
    expect(await rx.waitAck(qB1.id)).toMatchObject({ outcome: "delivered" });
    expect(await rx.waitAck(qH1.id)).toMatchObject({ outcome: "delivered" });
    expect(await rx.waitAck(qA1.id)).toMatchObject({ outcome: "delivered" });
    expect(await rx.waitAck(qA2.id)).toMatchObject({ outcome: "delivered" });

    const qStopAgain = await rx.send({
      kind: "cancel",
      session: AGENT_SESSION,
      text: undefined,
      agent_id: "agent-a",
    });
    expect(await rx.waitAck(qStopAgain.id)).toMatchObject({
      outcome: "delivered",
      detail: "stopped 0 active run(s) for agent agent-a",
    });
  });

  it("interrupts and closes busy held SDK sessions owned by target agent_id", async () => {
    let interrupted = 0;
    let closed = 0;
    let finishTurn!: () => void;
    const sdk: SdkHost = {
      start(o) {
        makeTranscript(o.session);
        let busy = false;
        const session: SdkSession = {
          get busy() {
            return busy;
          },
          lastUsed: Date.now(),
          send: () =>
            new Promise((resolve) => {
              busy = true;
              finishTurn = () => {
                busy = false;
                resolve({ reply: "interrupted" });
              };
            }),
          interrupt: async () => {
            interrupted++;
            finishTurn();
          },
          close: () => {
            closed++;
          },
        };
        return session;
      },
    };
    await startDaemon({ mode: "auto", sdk });

    const qStart = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "long sdk turn",
      agent_id: "sdk-agent",
    });
    for (let t = 0; t < 200 && !finishTurn; t++) await new Promise((r) => setTimeout(r, 15));
    expect(finishTurn).toBeDefined();

    const qStop = await rx.send({
      kind: "cancel",
      session: AGENT_SESSION,
      text: undefined,
      agent_id: "sdk-agent",
    });
    expect(await rx.waitAck(qStop.id)).toMatchObject({
      outcome: "delivered",
      detail: "stopped 1 active run(s) for agent sdk-agent",
    });
    expect(interrupted).toBe(1);
    expect(closed).toBe(1);
    expect(await rx.waitAck(qStart.id)).toMatchObject({ outcome: "delivered" });
  });

  it("waits for arriving starts, closes idle held SDK sessions, leaves other agents' SDK sessions open, and denies parked permissions", async () => {
    const closedSessions: string[] = [];
    const sdk: SdkHost = {
      start(o) {
        makeTranscript(o.session);
        return {
          busy: false,
          lastUsed: Date.now(),
          send: async () => ({ reply: "sdk idle ok" }),
          interrupt: async () => {},
          close: () => {
            closedSessions.push(o.session);
          },
        };
      },
    };
    await startDaemon({ mode: "auto", sdk });

    // Open idle held SDK sessions for target agent AND another agent.
    const sA = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "idle a",
      agent_id: "agent-a",
    });
    const sB = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_B_SID}`,
      cwd: project,
      text: "idle b",
      agent_id: "agent-b",
    });
    expect(await rx.waitAck(sA.id)).toMatchObject({ outcome: "delivered" });
    expect(await rx.waitAck(sB.id)).toMatchObject({ outcome: "delivered" });

    // Park permission prompts on both agents' sessions.
    const permA = ask(sock, { op: "permission", session: `claude-code:${AGENT_A_SID}`, attention: "att-a" }, 5000);
    const permB = ask(sock, { op: "permission", session: `claude-code:${AGENT_B_SID}`, attention: "att-b" }, 5000);
    await new Promise((r) => setTimeout(r, 50));

    // Delay verification of a new start AND a prompt for an existing owned session so
    // cancelAgent waits on both arms of comingForAgent().
    const realVerify = crypto.subtle.verify.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, "verify").mockImplementation(async (alg, key, sig, data) => {
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const txt = Buffer.from(bytes).toString("utf8");
      if (txt.includes("arriving-slow-start") || txt.includes("arriving-slow-prompt")) {
        await new Promise((r) => setTimeout(r, 150));
      }
      return realVerify(alg, key, sig, data);
    });
    try {
      const receiver = makeCfg("auto").receivers[0] as PairedReceiver;
      const qLate = await rx.send(
        {
          kind: "start",
          session: `claude-code:${AGENT_A_SID2}`,
          cwd: project,
          text: "arriving-slow-start",
          agent_id: "agent-a",
        },
        { hold: true },
      );
      const qLatePrompt = await rx.send(
        {
          kind: "prompt",
          session: `claude-code:${AGENT_A_SID}`,
          text: "arriving-slow-prompt",
        },
        { hold: true },
      );
      const qLatePromptQueued = await rx.send(
        {
          kind: "prompt",
          session: `claude-code:${AGENT_A_SID}`,
          text: "arriving-slow-prompt-queued",
        },
        { hold: true },
      );
      const qCancel = await rx.send(
        {
          kind: "cancel",
          session: AGENT_SESSION,
          text: undefined,
          agent_id: "agent-a",
        },
        { hold: true },
      );
      void d!.handle(receiver, qLate as Carried);
      void d!.handle(receiver, qLatePrompt as Carried);
      void d!.handle(receiver, qLatePromptQueued as Carried);
      await new Promise((r) => setTimeout(r, 10));
      void d!.handle(receiver, qCancel as Carried);

      expect(await rx.waitAck(qCancel.id)).toMatchObject({ outcome: "delivered" });
      expect(["delivered", "failed"]).toContain((await rx.waitAck(qLate.id)).outcome);
      expect(await rx.waitAck(qLatePrompt.id)).toMatchObject({ outcome: "delivered" });
      expect(await rx.waitAck(qLatePromptQueued.id)).toMatchObject({ outcome: "delivered" });
    } finally {
      spy.mockRestore();
    }

    // Parked permission on agent-a was denied; agent-b's stayed open; only agent-a's idle SDK sessions closed.
    expect(await permA).toMatchObject({
      op: "decision",
      behavior: "deny",
      message: "Stopped by remote cancel for agent agent-a.",
    });
    expect(closedSessions).toContain(AGENT_A_SID);
    expect(closedSessions).not.toContain(AGENT_B_SID);

    await d!.stop();
    d = null;
    await permB.catch(() => {});
  });

  it("refuses a narrowed receiver prompt on a busy held SDK session instead of running at the wider level", async () => {
    let finishFirstTurn!: () => void;
    let sendCount = 0;
    const sdk: SdkHost = {
      start(o) {
        makeTranscript(o.session);
        let busy = false;
        return {
          get busy() {
            return busy;
          },
          lastUsed: Date.now(),
          send: () => {
            sendCount++;
            return new Promise((resolve) => {
              busy = true;
              finishFirstTurn = () => {
                busy = false;
                resolve({ reply: "auto turn done" });
              };
            });
          },
          interrupt: async () => {},
          close: () => {},
        };
      },
    };
    await startDaemon({ mode: "auto", sdk });

    // Start an SDK session at auto and keep its turn busy.
    const qStart = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_A_SID}`,
      cwd: project,
      text: "long auto turn",
      permission: "auto",
    });
    for (let t = 0; t < 200 && !finishFirstTurn; t++) await new Promise((r) => setTimeout(r, 15));
    expect(finishFirstTurn).toBeDefined();

    // Send a narrowed `read` prompt while the auto held SDK session is busy.
    const qRead = await rx.send({
      kind: "prompt",
      session: `claude-code:${AGENT_A_SID}`,
      text: "read-only question",
      permission: "read",
    });
    const ackRead = await rx.waitAck(qRead.id);
    expect(ackRead).toMatchObject({ outcome: "unsupported" });
    expect(ackRead.detail).toContain("busy in a held Agent SDK session");
    // Must not have delivered to the wider auto session or lied with applied: read.
    expect(sendCount).toBe(1);
    expect(rx.acks.filter((a) => a.id === qRead.id && a.applied)).toHaveLength(0);

    finishFirstTurn();
    expect(await rx.waitAck(qStart.id)).toMatchObject({ outcome: "delivered" });
  });

  it("keeps the narrower of plan mode and explicit safe in inherit mode for both a receiver prompt and an ask", async () => {
    await startDaemon({ mode: "inherit" });
    makeTranscript(HUMAN_SID);

    // Record that the person left this unrecorded session in `plan` mode via hook event.
    await ask(
      sock,
      {
        op: "event",
        session: `claude-code:${HUMAN_SID}`,
        event: "PostToolUse",
        mode: "plan",
      },
      500,
    );

    // 1. Receiver prompt with explicit `safe` must keep `plan` (`read`) and report applied: read.
    const beforePrompt = runs.length;
    const qPrompt = await rx.send({
      kind: "prompt",
      session: `claude-code:${HUMAN_SID}`,
      text: "safe prompt on plan session",
      permission: "safe",
    });
    const promptAck = await rx.waitAck(qPrompt.id);
    expect(promptAck).toMatchObject({ outcome: "delivered", applied: { permission: "read" } });
    expect(flag(runs[beforePrompt]?.args, "--permission-mode")).toBe("plan");
    expect(runs[beforePrompt]?.args.filter((a) => a === "--permission-mode")).toHaveLength(1);

    // 2. Local ask with explicit `safe` must also keep `plan` (`read`).
    const beforeAsk = runs.length;
    const askRes = await sendAsk(askReq({ session: `claude-code:${HUMAN_SID}`, permission: "safe" }));
    expect(askRes.end).toMatchObject({ op: "answer", session: `claude-code:${HUMAN_SID}` });
    expect(flag(runs[beforeAsk]?.args, "--permission-mode")).toBe("plan");
    expect(runs[beforeAsk]?.args.filter((a) => a === "--permission-mode")).toHaveLength(1);

    // Also verify `dontAsk` (with account default bypassPermissions) maps to `safe` and `read` narrows it further.
    writeFileSync(
      path.join(configDir, "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }),
    );
    await ask(
      sock,
      {
        op: "event",
        session: `claude-code:${HUMAN_SID}`,
        event: "PostToolUse",
        mode: "dontAsk",
      },
      500,
    );
    const beforeRead = runs.length;
    const qRead = await rx.send({
      kind: "prompt",
      session: `claude-code:${HUMAN_SID}`,
      text: "read prompt on dontAsk session",
      permission: "read",
    });
    expect(await rx.waitAck(qRead.id)).toMatchObject({ outcome: "delivered", applied: { permission: "read" } });
    expect(flag(runs[beforeRead]?.args, "--permission-mode")).toBe("plan");
  });

  it("stops an opening ACP start and an opening ACP prompt reopen cleanly when cancelAgent fires mid-open", async () => {
    const fakeAcp = path.join(tmp, "slow-acp.cjs");
    const promptLog = path.join(tmp, "slow-acp-prompts.log");
    const openedLog = path.join(tmp, "slow-acp-opened.log");
    const delayFlag = path.join(tmp, "slow-acp-delay.flag");
    writeFileSync(delayFlag, "1");
    writeFileSync(
      fakeAcp,
      `const fs = require("fs");
const os = require("os");
process.chdir(os.tmpdir());
let buf = "";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (b) => {
  buf += b.toString();
  const lines = buf.split("\\n");
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") {
      out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "slow", version: "1" }, agentCapabilities: { loadSession: true }, authMethods: [] } });
    } else if (m.method === "session/new") {
      fs.appendFileSync(${JSON.stringify(openedLog)}, "new\\n");
      const delay = fs.existsSync(${JSON.stringify(delayFlag)}) ? 350 : 0;
      setTimeout(() => out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "acp-slow-1" } }), delay);
    } else if (m.method === "session/load") {
      fs.appendFileSync(${JSON.stringify(openedLog)}, "load\\n");
      const delay = fs.existsSync(${JSON.stringify(delayFlag)}) ? 350 : 0;
      setTimeout(() => out({ jsonrpc: "2.0", id: m.id, result: {} }), delay);
    } else if (m.method === "session/prompt") {
      fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify(m.params) + "\\n");
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-slow-1", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "acp turn ok" } } } });
      out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
`,
    );
    await startDaemon({
      mode: "auto",
      extra: { acp: (h) => (h === "goose" ? { bin: process.execPath, args: [fakeAcp] } : null) },
    });

    // 1. Start an ACP session that pauses inside session/new, then cancelAgent mid-open.
    const qSlowStart = await rx.send({
      kind: "start",
      session: `goose:${ACP_RECV}-opening`,
      cwd: project,
      text: "should never run",
      agent_id: "acp-open-agent",
    });
    for (let t = 0; t < 200; t++) {
      try {
        if (readFileSync(openedLog, "utf8").includes("new")) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 15));
    }
    const qCancelStart = await rx.send({
      kind: "cancel",
      session: AGENT_SESSION,
      text: undefined,
      agent_id: "acp-open-agent",
    });
    expect(await rx.waitAck(qCancelStart.id)).toMatchObject({
      outcome: "delivered",
      detail: "stopped 1 active run(s) for agent acp-open-agent",
    });
    expect(await rx.waitAck(qSlowStart.id)).toMatchObject({ outcome: "failed", code: "cancelled" });
    // First turn must NEVER have reached session/prompt, and failed/cancelled start left no owner in state.
    expect(() => readFileSync(promptLog, "utf8")).toThrow();
    expect(
      readState(path.join(tmp, "state", "control", "state.json"))?.agents?.[`goose:${ACP_RECV}-opening`],
    ).toBeUndefined();

    // 2. Start an ACP session fast, drop its held process via restart, then cancelAgent during session/load reopen.
    rmSync(delayFlag);
    const qGoodStart = await rx.send({
      kind: "start",
      session: `goose:${ACP_RECV}-reopen`,
      cwd: project,
      text: "initial turn",
      agent_id: "acp-reopen-agent",
    });
    expect(await rx.waitAck(qGoodStart.id)).toMatchObject({ outcome: "delivered", mode: "api", reply: "acp turn ok" });
    const promptLinesBefore = readFileSync(promptLog, "utf8").trim().split("\n").length;

    // Restart daemon so the ACP session is no longer held and the next prompt must reopen via session/load.
    await d!.stop();
    d = null;
    writeFileSync(delayFlag, "1");
    await startDaemon({
      mode: "auto",
      extra: { acp: (h) => (h === "goose" ? { bin: process.execPath, args: [fakeAcp] } : null) },
    });

    const qReopenPrompt = await rx.send({
      kind: "prompt",
      session: `goose:${ACP_RECV}-reopen`,
      text: "reopen should be cancelled",
    });
    for (let t = 0; t < 200; t++) {
      if (readFileSync(openedLog, "utf8").includes("load")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const qCancelReopen = await rx.send({
      kind: "cancel",
      session: AGENT_SESSION,
      text: undefined,
      agent_id: "acp-reopen-agent",
    });
    expect(await rx.waitAck(qCancelReopen.id)).toMatchObject({
      outcome: "delivered",
      detail: "stopped 1 active run(s) for agent acp-reopen-agent",
    });
    expect(await rx.waitAck(qReopenPrompt.id)).toMatchObject({ outcome: "delivered", mode: "resume" });
    // Reopen prompt must NEVER have reached session/prompt.
    expect(readFileSync(promptLog, "utf8").trim().split("\n").length).toBe(promptLinesBefore);

    // 3. Cancel an ACP start while it is fetching an attachment AND while it is waiting for a headless slot.
    await d!.stop();
    d = null;
    let releaseFile!: () => void;
    let releaseBlocker!: () => void;
    const fileStarted = new Promise<void>((res) => {
      releaseFile = res;
    });
    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/files/")) {
        releaseFile();
        return new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      return fetch(input, init);
    };
    const cfgSlot1 = makeCfg("auto", {
      limits: { start_concurrent: 6, start_per_hour: 50, headless: 1, copies_per_day: 10 },
    });
    d = new ControlDaemon(cfgSlot1, path.join(tmp, "state", "control"), sock, {
      now: Date.now,
      fetch: customFetch,
      log: () => {},
      claudeDirs: () => [configDir],
      claude: () => ({ bin: "claude", caps: { hasMode: true, modes: ALL_MODES, promptsNone: false, fork: true } }),
      codex: () => "codex",
      acp: (h) => (h === "goose" ? { bin: process.execPath, args: [fakeAcp] } : null),
      run: async (bin, args, o) => {
        if (args.includes(AGENT_B_SID)) {
          await new Promise<void>((res) => {
            releaseBlocker = res;
          });
        }
        return fastRun(bin, args, o);
      },
      sdk: null,
      env: { ...process.env, CODEX_HOME: codexHome },
    });
    await d.start();

    // 3a: Cancel ACP start during attachment download.
    const qAttachStart = await rx.send({
      kind: "start",
      session: `goose:${ACP_RECV}-attach`,
      cwd: project,
      text: "has file",
      files: [{ name: "a.txt", size: 4, type: "text/plain", sha256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }],
      agent_id: "acp-attach-agent",
    });
    await fileStarted;
    const qCancelAttach = await rx.send({
      kind: "cancel",
      session: AGENT_SESSION,
      text: undefined,
      agent_id: "acp-attach-agent",
    });
    expect(await rx.waitAck(qCancelAttach.id)).toMatchObject({
      outcome: "delivered",
      detail: "stopped 1 active run(s) for agent acp-attach-agent",
    });
    expect(await rx.waitAck(qAttachStart.id)).toMatchObject({ outcome: "failed", code: "cancelled" });

    // 3b: Hold the single headless slot with an unrelated run, queue an ACP start behind it, then cancelAgent before slot frees.
    const qBlocker = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_B_SID}`,
      cwd: project,
      text: "occupy slot",
    });
    for (let t = 0; t < 200 && !releaseBlocker; t++) await new Promise((r) => setTimeout(r, 15));
    const qSlotAcp = await rx.send({
      kind: "start",
      session: `goose:${ACP_RECV}-slot`,
      cwd: project,
      text: "waiting on slot",
      agent_id: "acp-slot-agent",
    });
    await new Promise((r) => setTimeout(r, 80));
    const qCancelSlot = await rx.send({
      kind: "cancel",
      session: AGENT_SESSION,
      text: undefined,
      agent_id: "acp-slot-agent",
    });
    expect(await rx.waitAck(qCancelSlot.id)).toMatchObject({
      outcome: "delivered",
      detail: "stopped 1 active run(s) for agent acp-slot-agent",
    });
    expect(await rx.waitAck(qSlotAcp.id)).toMatchObject({ outcome: "failed", code: "cancelled" });
    releaseBlocker();
    expect(await rx.waitAck(qBlocker.id)).toMatchObject({ outcome: "delivered" });
  });

  it("refuses explicit receiver prompt.permission when Codex falls back to queueLive, advertises hello caps, and does not record agent_id on failed starts", async () => {
    await startDaemon({
      mode: "auto",
      run: async (bin, args, o) => {
        runs.push({ bin, args, cwd: o.cwd, env: o.env });
        if (bin === "codex" && args[1] === "resume") {
          return {
            code: 1,
            signal: null,
            stdout: "",
            stderr: `Error: thread/resume: thread/resume failed: thread ${CODEX_THREAD} already has an active writer (code -32600)\n`,
            tooBig: false,
            timedOut: false,
          };
        }
        if (bin === "claude" && args.includes("--session-id") && args.includes(AGENT_B_SID)) {
          return {
            code: 1,
            signal: null,
            stdout: "",
            stderr: "boom: failed before creating session",
            tooBig: false,
            timedOut: false,
          };
        }
        return fastRun(bin, args, o);
      },
    });

    // Hello advertises prompt_permission and agent_id capabilities.
    for (let t = 0; t < 100 && rx.hellos.length === 0; t++) await new Promise((r) => setTimeout(r, 15));
    const lastHello = rx.hellos.at(-1) as Record<string, unknown> | undefined;
    expect(lastHello?.prompt_permission).toBe(true);
    expect(lastHello?.agent_id).toBe(true);

    // Failed start must NOT leave session owned in state.agents.
    const qFailStart = await rx.send({
      kind: "start",
      session: `claude-code:${AGENT_B_SID}`,
      cwd: project,
      text: "will fail",
      agent_id: "ghost-agent",
    });
    expect(await rx.waitAck(qFailStart.id)).toMatchObject({ outcome: "failed" });
    expect(
      readState(path.join(tmp, "state", "control", "state.json"))?.agents?.[`claude-code:${AGENT_B_SID}`],
    ).toBeUndefined();

    // Start a Codex session, then send a receiver prompt with explicit `read` that hits live-thread refusal -> queueLive.
    const qCodexStart = await rx.send({
      kind: "start",
      session: `codex:${CODEX_RECV}`,
      cwd: project,
      text: "codex boot",
      permission: "auto",
      agent_id: "codex-agent",
    });
    expect(await rx.waitAck(qCodexStart.id)).toMatchObject({ outcome: "delivered" });

    const qLiveNarrow = await rx.send({
      kind: "prompt",
      session: `codex:${CODEX_RECV}`,
      text: "narrow on live codex",
      permission: "read",
    });
    const liveAck = await rx.waitAck(qLiveNarrow.id);
    expect(liveAck).toMatchObject({ outcome: "unsupported" });
    expect(liveAck.detail).toContain(
      "prompt with an explicit permission is not put into a live Codex session's own queue",
    );
  });
});
