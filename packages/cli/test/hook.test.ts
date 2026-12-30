// SPDX-License-Identifier: Apache-2.0
// The hook path in-process (launcher.test.ts and the bench spawn the real binary):
// every branch of hook.ts under a temp SESSIONPIPE_STATE, the worker spawn mocked,
// the control daemon played by a small node:net server.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AG_STALE_PRETOOL, claudeCode, type Event, filterEvent, Outbox } from "@sessionpipe/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({ spawn: vi.fn(), unref: vi.fn() }));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: (...a: unknown[]) => {
    spawned.spawn(...a);
    return { unref: spawned.unref };
  },
}));

import { hookMain } from "../src/hook.js";
import { claimJob, runJob } from "../src/run.js";

const here = path.dirname(fileURLToPath(import.meta.url));
let state: string;
let config: string;
let out: string[];
let base: NodeJS.ProcessEnv;
beforeEach(() => {
  state = mkdtempSync(path.join(os.tmpdir(), "sp-hook-"));
  config = path.join(state, "config.json");
  out = [];
  base = { SESSIONPIPE_STATE: state, SESSIONPIPE_CONFIG: config };
  spawned.spawn.mockClear();
  spawned.unref.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(state, { recursive: true, force: true });
});

type Job = {
  id: string;
  harness: string;
  event: string;
  argv: string[];
  stdin: string;
  env: Record<string, string>;
  at: number;
};
const jobs = (): Job[] => {
  const dir = path.join(state, "jobs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Job);
};
const timing = (): Record<string, unknown>[] =>
  readFileSync(path.join(state, "timing.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const io = (
  stdin: string | Buffer | (() => Buffer) = "{}",
  stdout: (t: string) => void = (t) => {
    out.push(t);
  },
) => ({
  stdin: typeof stdin === "function" ? stdin : () => Buffer.from(stdin),
  stdout,
});
const run = (
  argv: string[],
  stdin?: string | Buffer | (() => Buffer),
  env: NodeJS.ProcessEnv = {},
  stdout?: (t: string) => void,
) => hookMain(argv, { ...base, ...env }, io(stdin, stdout));
// A Claude Code session id is a UUID: the control wait refuses a payload with any other
// shape and no transcript_path (another harness running our settings.json entry).
const SID = "0b4a6e3c-1d2f-4a5b-8c6d-7e8f9a0b1c2d";
const claude = (extra: Record<string, unknown> = {}) => JSON.stringify({ session_id: SID, ...extra });

/** Run `f` with process.platform reported as `p`; the real value is put back after. */
async function onPlatform<T>(p: NodeJS.Platform, f: () => Promise<T>): Promise<T> {
  const real = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  Object.defineProperty(process, "platform", { value: p, configurable: true });
  try {
    return await f();
  } finally {
    Object.defineProperty(process, "platform", real);
  }
}

/** A stand-in daemon on `sock`: answers every request with `reply`, keeps what it was asked. */
async function daemon(sock: string, reply: (req: Record<string, unknown>) => unknown) {
  const asked: Record<string, unknown>[] = [];
  const server = net.createServer((c) =>
    c.once("data", (d) => {
      const req = JSON.parse(d.toString("utf8").split("\n")[0] as string) as Record<string, unknown>;
      asked.push(req);
      c.end(`${JSON.stringify(reply(req))}\n`);
    }),
  );
  await new Promise<void>((r) => server.listen(sock, () => r()));
  return { asked, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("the hook writes one job and spawns the worker", () => {
  it.runIf(process.platform !== "win32")(
    "the timing file and a state folder the hook made are the user's alone",
    async () => {
      const fresh = path.join(state, "fresh");
      await run(["claude-code", "UserPromptSubmit"], claude({ prompt: "hi" }), { SESSIONPIPE_STATE: fresh });
      expect(statSync(path.join(fresh, "timing.jsonl")).mode & 0o777).toBe(0o600);
      // No event: no job is written, so the timing line's own mkdir makes the state folder.
      const bare = path.join(state, "bare");
      await run(["claude-code"], "{}", { SESSIONPIPE_STATE: bare });
      expect(existsSync(path.join(bare, "jobs"))).toBe(false);
      expect(statSync(bare).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(bare, "timing.jsonl")).mode & 0o777).toBe(0o600);
    },
  );
  it("the job carries argv, stdin, the eight env keys and nothing else; the worker is detached", async () => {
    const env = {
      CLAUDE_CODE_HOST_SESSION_ID: "host-1",
      CLAUDE_CONFIG_DIR: "/c",
      CLAUDE_PROJECT_DIR: "/p",
      CODEX_HOME: "/x",
      GEMINI_CLI_HOME: "/g",
      SESSIONPIPE_ASKED_BY: "codex:0199a8c0-1111-7000-8000-000000000001",
      SESSIONPIPE_LAUNCHED_BY: "claude-code:ed6c7665-589f-40c7-b7b4-e38ee662b7bc",
      SESSIONPIPE_TRIGGERED_BY: "card-todo",
      HOME: "/not/copied",
    };
    await run(["claude-code", "UserPromptSubmit", "extra"], claude({ prompt: "hi" }), env);
    const [job] = jobs();
    expect(job).toMatchObject({
      harness: "claude-code",
      event: "UserPromptSubmit",
      argv: ["claude-code", "UserPromptSubmit", "extra"],
      stdin: claude({ prompt: "hi" }),
      env: expect.not.objectContaining({ HOME: "/not/copied" }),
      cwd: process.cwd(),
      ppid: process.ppid,
    });
    expect(Object.keys(job?.env ?? {})).toHaveLength(8);
    const jobFile = path.join(state, "jobs", readdirSync(path.join(state, "jobs"))[0] as string);
    // The job says which hook event it is, by the name its file was given: every copy of
    // it says the same (run.ts jobKey).
    expect(job?.id).toMatch(/^[0-9a-z]+-[0-9a-z]+$/);
    expect(path.basename(jobFile)).toBe(`${job?.id}.json`);
    expect(spawned.spawn).toHaveBeenCalledWith(process.execPath, [path.resolve(here, "../src/worker.js"), jobFile], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: expect.objectContaining(env),
    });
    expect(spawned.unref).toHaveBeenCalledTimes(1);
    expect(out).toEqual([]);
    expect(timing()).toEqual([
      expect.objectContaining({ harness: "claude-code", event: "UserPromptSubmit", spawned: true }),
    ]);
    expect(timing()[0]).not.toHaveProperty("control_wait_ms");
  });

  // Issue #200: a payload over 1 MiB used to be cut there, mid-JSON, and its event was
  // dropped as one the adapter did not claim. It is handed on whole now; the outbox cuts
  // its text the way the filter cuts it for every sink (core outbox.ts).
  const MiB = 1024 * 1024;
  /** One sink, at `tier`, for the hook and the worker both. */
  const sinkAt = (tier: number) => {
    writeFileSync(config, JSON.stringify({ sinks: [{ name: "a", url: "stdout", tier }] }));
    vi.stubEnv("SESSIONPIPE_CONFIG", config);
  };
  /** The hook's one job, claimed and run as its worker would, its events not drained. */
  async function worked() {
    const file = path.join(state, "jobs", readdirSync(path.join(state, "jobs"))[0] as string);
    const claimed = claimJob(file) as NonNullable<ReturnType<typeof claimJob>>;
    const r = await runJob(claimed.job, { state, claimed: claimed.file, drain: false });
    return { ...r, stored: new Outbox(state).read({ harness: "claude-code", session: SID }, 0).events };
  }
  const log = () => readFileSync(path.join(state, "log"), "utf8");

  it("stdin is read once; up to 1 MiB it rides in the job's JSON, past that after it, as it came", async () => {
    const small = claude({ prompt: "x".repeat(MiB - 100) });
    await run(["claude-code", "UserPromptSubmit"], small);
    expect(jobs()[0]?.stdin).toBe(small);
    rmSync(path.join(state, "jobs"), { recursive: true });
    const big = claude({ prompt: 'é\n"'.repeat(MiB) });
    await run(["claude-code", "UserPromptSubmit"], big);
    const file = path.join(state, "jobs", readdirSync(path.join(state, "jobs"))[0] as string);
    const text = readFileSync(file, "utf8");
    expect(text.slice(text.indexOf("\n") + 1)).toBe(big);
    expect(JSON.parse(text.slice(0, text.indexOf("\n")))).toMatchObject({ event: "UserPromptSubmit", stdin: "" });
    expect(claimJob(file)?.job).toMatchObject({ harness: "claude-code", event: "UserPromptSubmit", stdin: big });
  }, 30_000);

  it("a 2 MiB prompt makes its turn.started and turn.progress, the prompt cut as the filter cuts it", async () => {
    const prompt = "a pasted log line\n".repeat((2 * MiB) / 18);
    const env = { CLAUDE_CONFIG_DIR: path.join(state, "claude") };
    sinkAt(2);
    await run(
      ["claude-code", "UserPromptSubmit"],
      claude({ transcript_path: path.join(state, "t.jsonl"), cwd: state, prompt_id: "p1", prompt }),
      env,
    );
    const r = await worked();
    expect(r.events.map((e) => e.type)).toEqual(["turn.started", "turn.progress"]);
    expect(r.events[0]?.data).toMatchObject({ turn_id: "p1", prompt_chars: prompt.length });
    expect(r.stored).toEqual(r.events);
    expect(filterEvent(r.stored[1] as Event, 2, false)?.data.user).toBe(prompt.slice(0, 20_000));
    expect(log()).toContain("claude-code UserPromptSubmit: turn.started,turn.progress");
  }, 30_000);

  it("a Write of a 2 MiB file makes its tool.ended, and a sink is sent its input cut as before", async () => {
    const content = 'const s = "a line of the file";\n'.repeat((2 * MiB) / 32);
    const input = { file_path: path.join(state, "a.ts"), content };
    sinkAt(3);
    await run(
      ["claude-code", "PostToolUse"],
      claude({ tool_name: "Write", tool_use_id: "toolu_w", tool_input: input, tool_response: { type: "create" } }),
    );
    const r = await worked();
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ type: "tool.ended", data: { tool: "Write", call_id: "toolu_w", ok: true } });
    const sent = filterEvent(r.stored[0] as Event, 3, false)?.data.input;
    expect(sent).toBe(`${JSON.stringify(input).slice(0, 64 * 1024)}…`);
    expect(sent).toEqual(filterEvent(r.events[0] as Event, 3, false)?.data.input);
  }, 30_000);

  it("a Read of a big picture is handed on whole; the adapter leaves its bytes out as for a small one", async () => {
    const dimensions = { originalWidth: 2560, originalHeight: 1920, displayWidth: 2000, displayHeight: 1500 };
    const payload = (base64: string) =>
      claude({
        transcript_path: "/t.jsonl",
        hook_event_name: "PostToolUse",
        tool_name: "Read",
        tool_input: { file_path: "/w/.sessionpipe/files/s/photo.jpg" },
        tool_response: { type: "image", file: { base64, type: "image/jpeg", originalSize: 2_400_000, dimensions } },
        tool_use_id: "toolu_1",
      });
    sinkAt(1);
    await run(["claude-code", "PostToolUse"], payload("A".repeat(3 * MiB)));
    const r = await worked();
    const small = claudeCode.fromHook({
      argv: ["claude-code", "PostToolUse"],
      stdin: payload("AAAA"),
      cwd: "/",
      env: {},
    });
    expect(r.events[0]?.data.output).toEqual(small?.events[0]?.data.output);
    expect(readFileSync(new Outbox(state).file({ harness: "claude-code", session: SID })).length).toBeLessThan(4096);
  }, 30_000);

  it("a payload over 1 MiB that is not JSON is dropped with a log line that names its size", async () => {
    sinkAt(1);
    await run(["claude-code", "PostToolUse"], `{"session_id":"${SID}", ${"x".repeat(2 * MiB)}`);
    const r = await worked();
    expect(r.events).toEqual([]);
    expect(log()).toContain(
      `claude-code PostToolUse: the payload (${2 * MiB + 54} bytes) could not be read as JSON; event dropped`,
    );
    expect(log()).not.toContain("did not claim");
  }, 30_000);

  it("past 64 MiB the job carries only the payload's size, and the log names it", async () => {
    sinkAt(0);
    const big = Buffer.alloc(64 * MiB + 1, "x");
    await run(["claude-code", "UserPromptSubmit"], big);
    expect(jobs()[0]).toMatchObject({ stdin: "", omitted_bytes: 64 * MiB + 1 });
    expect((await worked()).events).toEqual([]);
    expect(log()).toContain(
      `claude-code UserPromptSubmit: the payload (${64 * MiB + 1} bytes) could not be read, too big for the hook to hand on; event dropped`,
    );
  }, 30_000);

  it("a stdin that cannot be read is an empty one", async () => {
    await run(["claude-code", "UserPromptSubmit"], () => {
      throw new Error("EAGAIN");
    });
    expect(jobs()[0]?.stdin).toBe("");
    expect(timing()[0]).toMatchObject({ spawned: true });
  });

  it("Codex notify reads no stdin at all (Codex gives none; the payload is in argv)", async () => {
    const stdin = vi.fn(() => Buffer.from("{}"));
    await run(["codex", "notify", '{"type":"agent-turn-complete","thread-id":"t1"}'], stdin);
    expect(stdin).not.toHaveBeenCalled();
    expect(jobs()[0]).toMatchObject({
      stdin: "",
      argv: ["codex", "notify", '{"type":"agent-turn-complete","thread-id":"t1"}'],
    });
  });

  it("SESSIONPIPE_NO_WORKER writes the job and starts nothing", async () => {
    await run(["claude-code", "UserPromptSubmit"], claude(), { SESSIONPIPE_NO_WORKER: "1" });
    expect(jobs()).toHaveLength(1);
    expect(spawned.spawn).not.toHaveBeenCalled();
    expect(timing()[0]).toMatchObject({ spawned: true });
  });

  it("without a harness and event nothing is written but the timing line", async () => {
    await run(["claude-code"]);
    expect(jobs()).toEqual([]);
    expect(timing()).toEqual([expect.objectContaining({ harness: "claude-code", event: "", spawned: false })]);
  });

  it("an internal error ends the hook quietly, even when the timing line can't be written", async () => {
    const file = path.join(state, "a-file");
    writeFileSync(file, "");
    await expect(
      run(["claude-code", "UserPromptSubmit"], claude(), { SESSIONPIPE_STATE: file }),
    ).resolves.toBeUndefined();
    expect(existsSync(path.join(file, "timing.jsonl"))).toBe(false);
    expect(spawned.spawn).not.toHaveBeenCalled();
  });
});

describe("the heartbeat throttle: a tool event is a job once a minute when no sink takes tier ≥ 1", () => {
  const tool = (extra: Record<string, unknown> = {}) => run(["claude-code", "PostToolUse"], claude(extra));

  it("the first tool event of a session goes, the next within a minute does not, an old stamp lets one through", async () => {
    await tool();
    expect(jobs()).toHaveLength(1);
    await tool();
    expect(jobs()).toHaveLength(1);
    expect(timing().map((t) => t.spawned)).toEqual([true, false]);
    const stamp = path.join(state, "beats", `claude-code-${SID}`);
    expect(existsSync(stamp)).toBe(true);
    const old = new Date(Date.now() - 2 * 60_000);
    utimesSync(stamp, old, old);
    await tool();
    expect(jobs()).toHaveLength(2);
  });

  it("session ids are read from any harness's key and made safe for a file name", async () => {
    await run(["antigravity", "PostInvocation"], JSON.stringify({ conversationId: "a/b c" }));
    expect(readdirSync(path.join(state, "beats"))).toEqual(["antigravity-a_b_c"]);
    await run(["gemini-cli", "AfterTool"], JSON.stringify({ sessionId: "g1" }));
    expect(readdirSync(path.join(state, "beats")).sort()).toEqual(["antigravity-a_b_c", "gemini-cli-g1"]);
  });

  it("a tool event without a session id is nothing", async () => {
    await run(["claude-code", "PreToolUse"], JSON.stringify({ tool_name: "Bash" }));
    expect(jobs()).toEqual([]);
    expect(timing()[0]).toMatchObject({ spawned: false });
  });

  it("a sink at tier ≥ 1 wants every tool event; a paused one, or none, does not", async () => {
    writeFileSync(config, JSON.stringify({ sinks: [{ name: "a", url: "stdout", tier: 1 }] }));
    await tool();
    await tool();
    expect(jobs()).toHaveLength(2);
    writeFileSync(config, JSON.stringify({ sinks: [{ name: "a", url: "stdout", tier: 1, paused: "2026-10-20" }] }));
    await tool();
    expect(jobs()).toHaveLength(3); // the first beat of the session
    await tool();
    expect(jobs()).toHaveLength(3);
    writeFileSync(config, "{}");
    await tool();
    expect(jobs()).toHaveLength(3);
    writeFileSync(config, "not json");
    await tool();
    expect(jobs()).toHaveLength(3);
  });

  it("a tier of 0.5 an older release stored, or a receiver's max_tier of 0, is tier 0: tool events stay a beat", async () => {
    writeFileSync(config, JSON.stringify({ sinks: [{ name: "a", url: "stdout", tier: 0.5 }] }));
    await tool();
    await tool();
    expect(jobs()).toHaveLength(1);
    writeFileSync(config, JSON.stringify({ sinks: [{ name: "a", url: "stdout", tier: 2, max_tier: 0 }] }));
    await tool();
    expect(jobs()).toHaveLength(1);
  });

  it("a stamp that cannot be written still lets the beat through", async () => {
    writeFileSync(path.join(state, "beats"), "");
    await tool();
    await tool();
    expect(jobs()).toHaveLength(2);
  });
});

describe("Claude Code's status line: the limits on screen, a job only when they change", () => {
  const limits = (five: number, extra: Record<string, unknown> = {}) =>
    claude({
      transcript_path: "/x.jsonl",
      rate_limits: {
        five_hour: { used_percentage: five, resets_at: 1738425600 },
        seven_day: { used_percentage: 41.2 },
        ...extra,
      },
    });
  const line = (stdin: string, env: NodeJS.ProcessEnv = {}, stdout?: (t: string) => void) =>
    run(["claude-code", "StatusLine"], stdin, env, stdout);
  const tier1 = () => writeFileSync(config, JSON.stringify({ sinks: [{ name: "a", url: "stdout", tier: 1 }] }));

  it("prints the windows it knows by a short name, and any other by its own", async () => {
    await line(limits(23.5, { spend_limit: { used_percentage: 62.8 }, other_cap: { used_percentage: 7 } }));
    expect(out).toEqual(["5h 24% · week 41% · spend 63% · other_cap 7%\n"]);
  });
  it("no sink at tier ≥ 1: on screen only, never a job", async () => {
    await line(limits(10));
    expect(jobs()).toEqual([]);
    expect(timing()[0]).toMatchObject({ event: "StatusLine", spawned: false });
  });
  it("a change goes, the same limits never again, a second change only after a minute", async () => {
    tier1();
    await line(limits(10));
    await line(limits(10));
    expect(jobs().map((j) => j.event)).toEqual(["StatusLine"]);
    await line(limits(11));
    expect(jobs()).toHaveLength(1);
    const stamp = path.join(state, "beats", readdirSync(path.join(state, "beats"))[0] as string);
    const old = new Date(Date.now() - 2 * 60_000);
    utimesSync(stamp, old, old);
    await line(limits(11));
    expect(jobs()).toHaveLength(2);
  });
  it("each config dir (one account each) has its own minute", async () => {
    tier1();
    await line(limits(10));
    await line(limits(12), { CLAUDE_CONFIG_DIR: "/Users/x/.claude-work" });
    expect(jobs()).toHaveLength(2);
    expect(readdirSync(path.join(state, "beats"))).toHaveLength(2);
  });
  it("nothing to show and nothing to send before the first response, or from a payload that is not JSON", async () => {
    tier1();
    await line(claude({ transcript_path: "/x.jsonl" }));
    await line(claude({ rate_limits: { five_hour: { used_percentage: "high" } } }));
    await line("not json");
    expect(out).toEqual([]);
    expect(jobs()).toEqual([]);
  });
  it("a closed stdout, or a stamp that cannot be written, still lets the job go", async () => {
    tier1();
    writeFileSync(path.join(state, "beats"), "");
    await line(limits(10), {}, () => {
      throw new Error("EPIPE");
    });
    expect(jobs()).toHaveLength(1);
  });
});

describe("Antigravity reads stdout", () => {
  it("`{}` to what sessionpipe hooks, an ask to a leftover PreToolUse", async () => {
    const stdin = JSON.stringify({ conversationId: "c1", toolCall: { name: "run_command" } });
    await run(["antigravity", "PostInvocation"], stdin);
    expect(out).toEqual(["{}\n"]);
    out.length = 0;
    await run(["antigravity", "PreToolUse"], stdin);
    expect(out).toEqual([AG_STALE_PRETOOL]);
    expect(jobs()).toHaveLength(1); // the second tool event of the minute is only a beat
  });

  it("a stdout that is closed does not stop the job", async () => {
    await run(["antigravity", "Stop"], JSON.stringify({ conversationId: "c1" }), {}, () => {
      throw new Error("EPIPE");
    });
    expect(jobs()).toHaveLength(1);
    expect(timing()[0]).toMatchObject({ spawned: true });
  });
});

// A Unix socket: Windows has none, and the hook there looks for control.json instead (below).
describe.runIf(process.platform !== "win32")("control: a prompt carries what the session's copies did", () => {
  let sock: string;
  beforeEach(() => {
    sock = path.join(state, "control.sock");
  });

  it("the notes come back as the prompt's context; none prints nothing; a turn the daemon runs never asks", async () => {
    let reply: unknown = { op: "notes", text: "A copy answered: dropped the line" };
    const d = await daemon(sock, () => reply);
    try {
      await run(["claude-code", "UserPromptSubmit"], claude());
      expect(d.asked).toEqual([{ op: "notes", session: `claude-code:${SID}` }]);
      expect(out).toEqual([
        `${JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "A copy answered: dropped the line" } })}\n`,
      ]);
      expect(jobs()).toHaveLength(1);
      reply = { op: "none" };
      await run(["claude-code", "UserPromptSubmit"], claude());
      expect(out).toHaveLength(1);
      await run(["claude-code", "UserPromptSubmit"], claude(), { SESSIONPIPE_CONTROL_JOB: "job-1" });
      await run(["codex", "UserPromptSubmit"], claude());
      expect(d.asked).toHaveLength(2);
      expect(jobs()).toHaveLength(4);
    } finally {
      await d.close();
    }
  });
});

describe.runIf(process.platform !== "win32")("control: the Stop hook asks the daemon for a queued message", () => {
  let sock: string;
  beforeEach(() => {
    sock = path.join(state, "control.sock");
  });

  it("no daemon socket: nothing asked, the job goes as usual", async () => {
    await run(["claude-code", "Stop"], claude());
    expect(out).toEqual([]);
    expect(jobs()).toHaveLength(1);
  });

  it("only claude-code's Stop asks; a turn the daemon itself runs never does", async () => {
    const d = await daemon(sock, () => ({ op: "block", reason: "x", id: "1" }));
    try {
      await run(["codex", "Stop"], claude());
      await run(["claude-code", "Stop"], claude(), { SESSIONPIPE_CONTROL_JOB: "job-1" });
      await run(["claude-code", "Stop"], "not json");
      await run(["claude-code", "Stop"], JSON.stringify({ session_id: 7 }));
      // Another harness running our settings.json entry: no transcript, no UUID.
      await run(["claude-code", "Stop"], JSON.stringify({ session_id: "zest-lantana" }));
      // Grok Build running it: a UUID and a transcript, like Claude Code's, and its own two keys.
      await run(
        ["claude-code", "Stop"],
        claude({ transcript_path: "/g/updates.jsonl", hookEventName: "stop", workspaceRoot: "/w" }),
      );
      // Autopilot running it (its imported Claude Code hooks, once switched on): it says so in `client`.
      await run(["claude-code", "Stop"], claude({ client: "autopilot" }));
      // Cursor running it (imported ~/.claude/settings.json): it stamps `cursor_version` + `conversation_id`.
      await run(
        ["claude-code", "Stop"],
        claude({ cursor_version: "2026.11.22", conversation_id: "c7d4e2a1-8f30-4b9c-9a12-5e6f7a8b9c0d" }),
      );
      expect(d.asked).toEqual([]);
      expect(out).toEqual([]);
      expect(jobs()).toHaveLength(8);
      // One of the two keys alone is not Grok's payload: the wait is asked.
      await run(["claude-code", "Stop"], claude({ hookEventName: "stop" }));
      expect(d.asked).toHaveLength(1);
    } finally {
      await d.close();
    }
  });

  it("a block comes back as the hook's answer, before the job is written; a none prints nothing", async () => {
    let reply: unknown = { op: "block", reason: "Do the thing", id: "m1" };
    const d = await daemon(sock, () => reply);
    try {
      await run(["claude-code", "Stop"], claude({ stop_hook_active: true }));
      expect(d.asked).toEqual([{ op: "stop", session: `claude-code:${SID}`, active: true }]);
      expect(out).toEqual([`${JSON.stringify({ decision: "block", reason: "Do the thing" })}\n`]);
      expect(jobs()).toHaveLength(1);
      reply = { op: "none" };
      await run(["claude-code", "Stop"], claude());
      expect(d.asked[1]).toEqual({ op: "stop", session: `claude-code:${SID}`, active: false });
      expect(out).toHaveLength(1);
      expect(jobs()).toHaveLength(2);
      // The session's own permission mode rides along when the payload names one
      // (CONTROL.md §6, The session's mode); a value of another shape is not a mode.
      await run(["claude-code", "Stop"], claude({ permission_mode: "bypassPermissions" }));
      expect(d.asked[2]).toMatchObject({ op: "stop", mode: "bypassPermissions" });
      await run(["claude-code", "Stop"], claude({ permissionMode: "plan" }));
      expect(d.asked[3]).toMatchObject({ op: "stop", mode: "plan" });
      await run(["claude-code", "Stop"], claude({ permission_mode: "a mode with spaces" }));
      expect(d.asked[4]).not.toHaveProperty("mode");
    } finally {
      await d.close();
    }
  });

  it("Codex's Stop asks too, under Codex's own id for the thread; nothing else of Codex's does", async () => {
    let reply: unknown = { op: "block", reason: "Do the thing", id: "m1" };
    const d = await daemon(sock, () => reply);
    const THREAD = "0199b6f2-7c1d-7e3a-9b4c-5d6e7f8a9b0c";
    const rollout = `/h/.codex/sessions/2026/11/24/rollout-2026-11-24T11-11-00-${THREAD}.jsonl`;
    const codex = (extra: Record<string, unknown> = {}) =>
      JSON.stringify({ session_id: THREAD, transcript_path: rollout, cwd: "/w", hook_event_name: "Stop", ...extra });
    try {
      await run(["codex", "Stop"], codex({ stop_hook_active: true }));
      expect(d.asked).toEqual([{ op: "stop", session: `codex:${THREAD}`, active: true }]);
      // What Codex continues a turn with (0.171.0), in the words the daemon gave.
      expect(out).toEqual([`${JSON.stringify({ decision: "block", reason: "Do the thing" })}\n`]);
      reply = { op: "none" };
      await run(["codex", "Stop"], codex());
      expect(d.asked[1]).toEqual({ op: "stop", session: `codex:${THREAD}`, active: false });
      expect(out).toHaveLength(1);
      // Never asked: a thread Codex keeps nowhere, a payload that names another thread's
      // rollout under this id, a payload with no session, one that is not JSON, a
      // turn the daemon itself runs, and Codex's permission prompt: a hook parked there would
      // hold the prompt back from the person at the keyboard (Codex waits for its hooks first).
      await run(["codex", "Stop"], codex({ transcript_path: null }));
      await run(
        ["codex", "Stop"],
        codex({ transcript_path: rollout.replace(THREAD, "0199b6f2-0000-7e3a-9b4c-000000000000") }),
      );
      await run(["codex", "Stop"], codex({ session_id: "" }));
      await run(["codex", "Stop"], "not json");
      await run(["codex", "Stop"], codex(), { SESSIONPIPE_CONTROL_JOB: "1" });
      await run(["codex", "PermissionRequest"], codex());
      await run(["codex", "SessionEnd"], codex());
      expect(d.asked).toHaveLength(2);
      expect(out).toHaveLength(1);
      // The worker is told which Stop was answered with a message: that turn goes on
      // (run.ts). One job of the nine, whatever order their files sort in.
      expect(jobs()).toHaveLength(9);
      const answered = jobs().filter((j) => (j as { continued?: boolean }).continued === true);
      expect(answered.map((j) => JSON.parse(j.stdin).stop_hook_active)).toEqual([true]);
      expect(jobs().filter((j) => "continued" in j)).toHaveLength(1);
    } finally {
      await d.close();
    }
  });

  it("a closed stdout swallows the block; the job still goes", async () => {
    const d = await daemon(sock, () => ({ op: "block", reason: "x", id: "m1" }));
    try {
      await run(["claude-code", "Stop"], claude(), {}, () => {
        throw new Error("EPIPE");
      });
      expect(jobs()).toHaveLength(1);
      expect(timing()[0]).toMatchObject({ spawned: true });
    } finally {
      await d.close();
    }
  });

  it("SESSIONPIPE_SOCKET names the socket (tests, a daemon elsewhere)", async () => {
    const other = path.join(state, "other.sock");
    const d = await daemon(other, () => ({ op: "none" }));
    try {
      await run(["claude-code", "Stop"], claude(), { SESSIONPIPE_SOCKET: other });
      expect(d.asked).toHaveLength(1);
    } finally {
      await d.close();
    }
  });
});

describe.runIf(process.platform !== "win32")("control: the PermissionRequest hook waits for the owner's answer", () => {
  let sock: string;
  beforeEach(() => {
    sock = path.join(state, "control.sock");
  });
  const perm = (extra: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}, stdout?: (t: string) => void) =>
    run(["claude-code", "PermissionRequest"], claude(extra), env, stdout);
  const attention = (turn: string, tool: string, input: unknown) =>
    `perm-${createHash("sha256")
      .update(`${turn}|${tool}|${JSON.stringify(input)}`)
      .digest("hex")
      .slice(0, 16)}`;

  it("no daemon: the job goes, nothing is printed, no control wait is recorded", async () => {
    await perm({ tool_name: "Bash", tool_input: { command: "ls" } });
    expect(out).toEqual([]);
    expect(jobs()).toHaveLength(1);
    expect(timing()[0]).not.toHaveProperty("control_wait_ms");
  });

  it("asks after the job is on its way, naming the adapter's attention id, and prints an allow", async () => {
    const d = await daemon(sock, () => ({ op: "decision", behavior: "allow", id: "a1" }));
    try {
      await perm({ tool_name: "Bash", tool_input: { command: "ls" }, prompt_id: "p1" });
      expect(d.asked).toEqual([
        {
          op: "permission",
          session: `claude-code:${SID}`,
          attention: attention("p1", "Bash", { command: "ls" }),
          tool: "Bash",
          // The main thread asks, and when: the time its job carries, which becomes its
          // attention.needed's.
          agent: "",
          at: jobs()[0]?.at,
        },
      ]);
      expect(jobs()[0]?.at).toBeGreaterThan(0);
      expect(out).toEqual([
        `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } })}\n`,
      ]);
      expect(jobs()).toHaveLength(1);
      const t = timing()[0] as { ms: number; control_wait_ms: number; spawned: boolean };
      expect(t.spawned).toBe(true);
      expect(t.control_wait_ms).toBeGreaterThanOrEqual(0);
    } finally {
      await d.close();
    }
  });

  it("a turn the daemon itself runs still parks its prompt: nobody is at a terminal there", async () => {
    const d = await daemon(sock, () => ({ op: "decision", behavior: "allow", id: "a1" }));
    try {
      await perm(
        { tool_name: "Bash", tool_input: { command: "cp a b" }, prompt_id: "p2" },
        { SESSIONPIPE_CONTROL_JOB: "1" },
      );
      expect(d.asked).toEqual([
        {
          op: "permission",
          session: `claude-code:${SID}`,
          attention: attention("p2", "Bash", { command: "cp a b" }),
          tool: "Bash",
          agent: "",
          at: jobs()[0]?.at,
        },
      ]);
      expect(out).toEqual([
        `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } })}\n`,
      ]);
    } finally {
      await d.close();
    }
  });

  it("says which thread asks: a subagent's question carries its agent id, and an id that is no string is the main thread's", async () => {
    const d = await daemon(sock, () => ({ op: "none" }));
    try {
      await perm({ tool_name: "Bash", tool_input: { command: "ls" }, prompt_id: "p3", agent_id: "a42867b781ec114cb" });
      await perm({ tool_name: "Bash", tool_input: { command: "ls" }, prompt_id: "p3", agent_id: 7 });
      expect(d.asked.map((a) => (a as { agent: unknown }).agent)).toEqual(["a42867b781ec114cb", ""]);
      // The same question from either thread has the same id: the id is the adapter's.
      expect(new Set(d.asked.map((a) => (a as { attention: unknown }).attention))).toEqual(
        new Set([attention("p3", "Bash", { command: "ls" })]),
      );
    } finally {
      await d.close();
    }
  });

  it("names the prompt as the adapter names it on attention.needed, whatever the payload carries", async () => {
    // The page's Allow / Deny names the attention by the adapter's id, and the daemon
    // finds the held hook by the hook's: two spellings of one rule, in two files.
    const d = await daemon(sock, () => ({ op: "none" }));
    try {
      const payloads: Record<string, unknown>[] = [
        { tool_name: "Bash", tool_input: { command: "ls" }, prompt_id: "p1" },
        { tool_name: "Bash", tool_input: { command: "ls" } },
        { tool_name: "Bash; rm -rf /", tool_input: null, prompt_id: 7 },
        // No Claude Code names the tool call on a PermissionRequest to date; one that does is named by it.
        {
          tool_name: "Bash",
          tool_input: { command: "ls" },
          prompt_id: "p1",
          tool_use_id: "toolu_01GoQcMkV7mkYk6sk1DE",
        },
        { tool_name: "Bash", tool_input: { command: "ls" }, prompt_id: "p1", tool_use_id: 7 },
        { tool_name: "Read", tool_input: { file_path: "a" }, prompt_id: "p4", agent_id: "a42867b781ec114cb" },
      ];
      for (const extra of payloads) await perm(extra);
      const theirs = payloads.map((extra) => {
        const r = claudeCode.fromHook({
          argv: ["claude-code", "PermissionRequest"],
          stdin: claude(extra),
          cwd: "/",
          env: {},
        });
        return r?.events[0]?.data.attention_id;
      });
      expect(d.asked.map((a) => (a as { attention: string }).attention)).toEqual(theirs);
      expect(theirs[3]).toBe("toolu_01GoQcMkV7mkYk6sk1DE");
      expect(theirs[0]).toMatch(/^perm-[0-9a-f]{16}$/);
    } finally {
      await d.close();
    }
  });

  it("a deny carries the owner's message, or the default one", async () => {
    let reply: unknown = { op: "decision", behavior: "deny", message: "Not that.", id: "d1" };
    const d = await daemon(sock, () => reply);
    try {
      await perm({ tool_name: "Bash", tool_input: {} });
      reply = { op: "decision", behavior: "deny", id: "d2" };
      await perm({ tool_name: "Bash", tool_input: {} });
      const decisions = out.map(
        (o) => (JSON.parse(o) as { hookSpecificOutput: { decision: unknown } }).hookSpecificOutput.decision,
      );
      expect(decisions).toEqual([
        { behavior: "deny", message: "Not that." },
        { behavior: "deny", message: "Denied by the owner (sessionpipe control)." },
      ]);
    } finally {
      await d.close();
    }
  });

  it("a tool name that is not a name is left out of the ask; a missing prompt id or input is empty", async () => {
    const d = await daemon(sock, () => ({ op: "none" }));
    try {
      await perm({ tool_name: "Bash; rm -rf /" });
      await perm({ tool_name: 5, tool_input: null });
      const at = jobs().map((j) => j.at);
      expect(d.asked).toEqual([
        { op: "permission", session: `claude-code:${SID}`, attention: attention("", "", null), agent: "", at: at[0] },
        { op: "permission", session: `claude-code:${SID}`, attention: attention("", "", null), agent: "", at: at[1] },
      ]);
      expect(out).toEqual([]);
    } finally {
      await d.close();
    }
  });

  it("a closed stdout swallows the answer", async () => {
    const d = await daemon(sock, () => ({ op: "decision", behavior: "allow", id: "a1" }));
    try {
      await perm({ tool_name: "Bash", tool_input: {} }, {}, () => {
        throw new Error("EPIPE");
      });
      expect(timing()[0]).toMatchObject({ spawned: true });
    } finally {
      await d.close();
    }
  });
});

describe("where the state and config live without SESSIONPIPE_STATE / SESSIONPIPE_CONFIG", () => {
  let home: string;
  beforeEach(() => {
    home = path.join(state, "home");
    mkdirSync(home);
    vi.spyOn(os, "homedir").mockReturnValue(home);
  });
  const bare = (env: NodeJS.ProcessEnv) => hookMain(["claude-code", "PostToolUse"], env, io(claude()));

  it("XDG_STATE_HOME / XDG_CONFIG_HOME, else ~/.local/state and ~/.config", () =>
    onPlatform("linux", async () => {
      await bare({});
      expect(existsSync(path.join(home, ".local", "state", "sessionpipe", "jobs"))).toBe(true);
      const xdg = path.join(state, "xdg");
      mkdirSync(path.join(xdg, "cfg", "sessionpipe"), { recursive: true });
      writeFileSync(
        path.join(xdg, "cfg", "sessionpipe", "config.json"),
        JSON.stringify({ sinks: [{ name: "a", url: "stdout", tier: 1 }] }),
      );
      await bare({ XDG_STATE_HOME: path.join(xdg, "st"), XDG_CONFIG_HOME: path.join(xdg, "cfg") });
      await bare({ XDG_STATE_HOME: path.join(xdg, "st"), XDG_CONFIG_HOME: path.join(xdg, "cfg") });
      // The tier-1 sink in that config was read: both tool events went, no throttle.
      expect(readdirSync(path.join(xdg, "st", "sessionpipe", "jobs"))).toHaveLength(2);
    }));

  it("on Windows: LOCALAPPDATA / APPDATA, else under the home folder", () =>
    onPlatform("win32", async () => {
      await bare({});
      expect(existsSync(path.join(home, "AppData", "Local", "sessionpipe", "jobs"))).toBe(true);
      const w = path.join(state, "win");
      mkdirSync(path.join(w, "roaming", "sessionpipe"), { recursive: true });
      writeFileSync(
        path.join(w, "roaming", "sessionpipe", "config.json"),
        JSON.stringify({ sinks: [{ name: "a", url: "stdout", tier: 1 }] }),
      );
      await bare({ LOCALAPPDATA: path.join(w, "local"), APPDATA: path.join(w, "roaming") });
      await bare({ LOCALAPPDATA: path.join(w, "local"), APPDATA: path.join(w, "roaming") });
      expect(readdirSync(path.join(w, "local", "sessionpipe", "jobs"))).toHaveLength(2);
    }));

  // Faked win32 on a POSIX host: the fake daemon is still a Unix socket.
  it.runIf(process.platform !== "win32")("on Windows the daemon is there when control.json is, beside the config", () =>
    onPlatform("win32", async () => {
      const sock = path.join(state, "control.sock");
      const d = await daemon(sock, () => ({ op: "block", reason: "go", id: "1" }));
      try {
        const env = { ...base, SESSIONPIPE_SOCKET: sock };
        await hookMain(["claude-code", "Stop"], env, io(claude()));
        expect(d.asked).toEqual([]);
        writeFileSync(path.join(state, "control.json"), "{}");
        await hookMain(["claude-code", "Stop"], env, io(claude()));
        expect(d.asked).toHaveLength(1);
        expect(out).toEqual([`${JSON.stringify({ decision: "block", reason: "go" })}\n`]);
      } finally {
        await d.close();
      }
    }),
  );
});

describe("run as the main module", () => {
  it("`node hook.js <harness> <event>` runs the hook and exits 0", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const argv = process.argv;
    const env = { ...process.env };
    process.argv = [process.execPath, path.resolve(here, "../src/hook.ts"), "codex", "notify"];
    process.env.SESSIONPIPE_STATE = state;
    process.env.SESSIONPIPE_NO_WORKER = "1";
    try {
      vi.resetModules();
      await import("../src/hook.js");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      expect(jobs()).toEqual([expect.objectContaining({ harness: "codex", event: "notify" })]);
    } finally {
      process.argv = argv;
      process.env = env;
    }
  });
});
