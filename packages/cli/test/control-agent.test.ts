// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunOptions, RunResult } from "@sessionpipe/core";
import { AGENT_SESSION } from "@sessionpipe/core/control";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ControlDaemon, type DaemonDeps, type SdkHost, type SdkSession } from "../src/control/daemon.js";
import { type AskRequest, askMany, type LocalReply } from "../src/control/local.js";
import type { ControlConfig, ControlMode } from "../src/control/store.js";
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
  args && args.includes(f) ? args[args.indexOf(f) + 1] : undefined;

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
  rmSync(tmp, { recursive: true, force: true });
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
});
