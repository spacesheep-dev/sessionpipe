// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { type Adapter, type Event, Outbox, writeConfig } from "@sessionpipe/core";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import type { Status } from "../src/control/daemon.js";
import { Refusal } from "../src/refusal.js";
import { makeUi, PLAIN } from "../src/style.js";
import {
  ENTER_ALT,
  EXIT_ALT,
  formatFrame,
  LEAVE_ALT,
  parseTopArgs,
  processTopRuntime,
  SHOW_CURSOR,
  type TopRuntime,
  topMain,
} from "../src/top/run.js";
import {
  alignToNextLine,
  detectHarnesses,
  INITIAL_TAIL_BYTES,
  MAX_REGISTRY_BYTES,
  mapDaemonStatus,
  normalizeEvent,
  queryDaemonStatus,
  readClaudeLiveRegistry,
  type TopPollResult,
  TopSource,
} from "../src/top/source.js";

const dirs: string[] = [];
const servers: net.Server[] = [];

function tmpDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "sp-top-test-"));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((r) => s.close(() => r()));
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeEvent(
  id: string,
  harness: string,
  seq: number,
  type: string,
  time: string,
  data: Record<string, unknown> = {},
): Event {
  return {
    protocol: 1,
    id: `01TOP${String(seq).padStart(21, "0")}`,
    type,
    time,
    tier: 1,
    harness: { name: harness },
    session: { id, seq, cwd: "~/work/demo" },
    privacy: { rulesets: ["secrets@1"], pii: false },
    data,
  };
}

describe("source helpers", () => {
  it("alignToNextLine handles 0, missing file, normal seek, EOF without newline, and >64KB line", () => {
    const d = tmpDir();
    const f = path.join(d, "a.jsonl");
    expect(alignToNextLine(f, 0)).toBe(0);
    expect(alignToNextLine(f, 10)).toBe(10);

    writeFileSync(f, "line1\nline2\nline3");
    expect(alignToNextLine(f, 2)).toBe(6); // skips rest of line1
    expect(alignToNextLine(f, 13)).toBe(17); // reaches EOF when no trailing newline

    const big = path.join(d, "big.jsonl");
    writeFileSync(big, `${"a".repeat(70_000)}\nnext\n`);
    expect(alignToNextLine(big, 10)).toBe(70_001);
  });

  it("readClaudeLiveRegistry reads live pids and skips dead, invalid, or missing entries", () => {
    const d = tmpDir();
    const cfg1 = path.join(d, "c1");
    const cfg2 = path.join(d, "c2");
    mkdirSync(path.join(cfg1, "sessions"), { recursive: true });
    // Live with numeric startedAt
    writeFileSync(
      path.join(cfg1, "sessions", "101.json"),
      JSON.stringify({
        sessionId: "s-num",
        pid: 101,
        cwd: "/tmp/p1",
        name: "Task 1",
        status: "running",
        startedAt: 1000,
      }),
    );
    // Live with ISO startedAt, pid inferred from filename
    writeFileSync(
      path.join(cfg1, "sessions", "102.json"),
      JSON.stringify({ sessionId: "s-iso", startedAt: "2026-12-01T10:00:00.000Z" }),
    );
    // Live with no startedAt -> falls back to mtime
    writeFileSync(path.join(cfg1, "sessions", "103.json"), JSON.stringify({ sessionId: "s-mtime" }));
    // Dead pid
    writeFileSync(path.join(cfg1, "sessions", "999.json"), JSON.stringify({ sessionId: "s-dead", pid: 999 }));
    // Missing sessionId
    writeFileSync(path.join(cfg1, "sessions", "104.json"), JSON.stringify({ pid: 104 }));
    // Invalid pid
    writeFileSync(path.join(cfg1, "sessions", "105.json"), JSON.stringify({ sessionId: "s-badpid", pid: -1 }));
    // Corrupt JSON
    writeFileSync(path.join(cfg1, "sessions", "106.json"), "{bad");
    // Non-pid json ignored
    writeFileSync(path.join(cfg1, "sessions", "other.json"), JSON.stringify({ sessionId: "ignored" }));

    const rows = readClaudeLiveRegistry([cfg1, cfg2], (pid) => pid < 500);
    expect(rows.map((r) => r.id).sort()).toEqual(["s-iso", "s-mtime", "s-num"]);
    const sNum = rows.find((r) => r.id === "s-num")!;
    expect(sNum.pid).toBe(101);
    expect(sNum.title).toBe("Task 1");
    expect(sNum.status).toBe("running");
    expect(sNum.startedAt).toBe(1000);
    expect(rows.find((r) => r.id === "s-iso")?.startedAt).toBe(Date.parse("2026-12-01T10:00:00.000Z"));
  });

  it("queryDaemonStatus returns null when absent or non-status reply, and Status when listening", async () => {
    const d = tmpDir();
    expect(await queryDaemonStatus(d, {})).toBeNull();

    const sock =
      process.platform === "win32" ? `\\\\.\\pipe\\sp-top-test-${randomUUID()}` : path.join(d, "control.sock");
    let reply: unknown = {
      op: "status",
      status: {
        version: "0.19.1",
        pid: 123,
        name: "mbp",
        receivers: [],
        waiting: [],
        mid_turn: ["claude-code:s1"],
        attentions: [],
        sdk: [],
        nonces: 0,
        acks_pending: 0,
        delivered: {},
        start: {},
        ask: { on: false, harnesses: [] },
        busy: null,
      } satisfies Status,
    };
    const srv = net.createServer((c) => {
      c.once("data", () => c.end(`${JSON.stringify(reply)}\n`));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(sock, r));

    const st = await queryDaemonStatus(d, { SESSIONPIPE_SOCKET: sock });
    expect(st?.pid).toBe(123);
    expect(st?.mid_turn).toEqual(["claude-code:s1"]);

    reply = { op: "none" };
    expect(await queryDaemonStatus(d, { SESSIONPIPE_SOCKET: sock })).toBeNull();
  });

  it("detectHarnesses reads detected adapters and configured hooks", () => {
    writeConfig({
      machine: "m",
      sinks: [],
      harnesses: { "claude-code": { enabled: true }, codex: { enabled: false } },
    });
    const fakeAdapters = [
      { name: "claude-code", detect: () => true },
      { name: "codex", detect: () => false },
    ] as unknown as Adapter[];
    expect(detectHarnesses(fakeAdapters, {})).toEqual({
      detected: ["claude-code"],
      hooked: ["claude-code"],
    });
  });

  it("TopSource reads outbox deltas, tails huge files, merges adapters + Claude registry + daemon", async () => {
    const d = tmpDir();
    const state = path.join(d, "state");
    const claudeDir = path.join(d, ".claude");
    mkdirSync(path.join(claudeDir, "sessions"), { recursive: true });
    writeFileSync(
      path.join(claudeDir, "sessions", "200.json"),
      JSON.stringify({ sessionId: "c-live", pid: 200, cwd: "/tmp/proj", name: "Live Title", startedAt: 5000 }),
    );
    writeFileSync(path.join(claudeDir, "sessions", "201.json"), JSON.stringify({ sessionId: "c-only", pid: 201 }));

    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "s1" }, [
      makeEvent("s1", "claude-code", 1, "turn.started", "2026-12-01T12:00:01.000Z"),
    ]);
    // Write a >500-event compact outbox file (under 256KB) to exercise multi-page read loop,
    // plus a >256KB file to exercise initial tail alignment.
    const paged: Event[] = [];
    for (let i = 1; i <= 520; i++) {
      paged.push(
        makeEvent("paged", "codex", i, "session.heartbeat", `2026-12-01T12:00:${String(i % 60).padStart(2, "0")}.000Z`),
      );
    }
    outbox.append({ harness: "codex", session: "paged" }, paged);
    const huge: Event[] = [];
    for (let i = 1; i <= 400; i++) {
      huge.push(
        makeEvent("big", "codex", i, "session.heartbeat", `2026-12-01T12:00:${String(i % 60).padStart(2, "0")}.000Z`, {
          pad: "x".repeat(700),
        }),
      );
    }
    outbox.append({ harness: "codex", session: "big" }, huge);

    // Also simulate a vanished file during initial scan by overriding statSync? Simpler: we test normal + subsequent new file.
    let backfillCalls = 0;
    const fakeAdapters = [
      {
        name: "claude-code",
        detect: () => true,
        backfill: () => {
          backfillCalls++;
          return [
            {
              session: {
                id: "c-live",
                cwd: "/tmp/proj",
                repo: "https://github.com/a/b",
                branch: "main",
                model: "claude-sonnet-4-6",
                title: "Old",
              },
              started_at: 4000,
              last_at: 6000,
              turns: 4,
            },
          ];
        },
      },
      {
        name: "codex",
        detect: () => true,
        backfill: () => [{ session: { id: "cx-1" }, started_at: 3000, last_at: 7000 }],
      },
      {
        name: "devin",
        detect: () => false,
        backfill: () => [],
      },
      {
        name: "gemini-cli",
        detect: () => true,
        backfill: () => {
          throw new Error("boom");
        },
      },
    ] as unknown as Adapter[];

    const src = new TopSource({
      state,
      env: {},
      adapters: fakeAdapters,
      claudeDirs: () => [claudeDir],
      pidAlive: () => true,
      threadLocked: (id) => id === "cx-1",
      daemonStatus: async () => ({
        version: "0.19.1",
        pid: 42,
        name: "m",
        receivers: [],
        waiting: [],
        mid_turn: ["codex:cx-1"],
        attentions: [],
        sdk: [],
        nonces: 0,
        acks_pending: 0,
        delivered: {},
        start: {},
        ask: { on: false, harnesses: [] },
        busy: null,
      }),
      backfillEveryMs: 5000,
    });

    const p1 = await src.poll(10_000);
    expect(p1.events.some((e) => e.session.id === "s1")).toBe(true);
    expect(p1.events.some((e) => e.session.id === "big")).toBe(true);
    expect(p1.daemon?.pid).toBe(42);
    const mergedLive = p1.registry.find((r) => r.id === "c-live")!;
    expect(mergedLive.live).toBe(true);
    expect(mergedLive.title).toBe("Live Title");
    expect(mergedLive.model).toBe("claude-sonnet-4-6");
    expect(mergedLive.startedAt).toBe(4000);
    expect(p1.registry.find((r) => r.id === "cx-1")?.live).toBe(true);
    expect(backfillCalls).toBe(1);

    // Second poll within backfillEveryMs uses cached backfill and reads only newly added files/events.
    outbox.append({ harness: "claude-code", session: "s1" }, [
      makeEvent("s1", "claude-code", 2, "turn.ended", "2026-12-01T12:00:05.000Z", { reason: "stop" }),
    ]);
    outbox.append({ harness: "gemini-cli", session: "new-s" }, [
      makeEvent("new-s", "gemini-cli", 1, "session.started", "2026-12-01T12:00:06.000Z", { source: "startup" }),
    ]);
    const p2 = await src.poll(11_000);
    expect(p2.events.map((e) => e.type)).toEqual(["turn.ended", "session.started"]);
    expect(backfillCalls).toBe(1);

    // Poll after backfillEveryMs refreshes adapter backfill.
    await src.poll(16_000);
    expect(backfillCalls).toBe(2);

    // Also cover default TopSource poll with default now & absent daemon.
    const defaultSrc = new TopSource({ state, adapters: [], claudeDirs: () => [], env: {} });
    const p3 = await defaultSrc.poll();
    expect(p3.daemon).toBeNull();
  });

  it("TopSource skips an outbox file that disappears between listing and statSync", async () => {
    const d = tmpDir();
    const state = path.join(d, "state");
    const outbox = new Outbox(state);
    outbox.append({ harness: "codex", session: "vanish" }, [
      makeEvent("vanish", "codex", 1, "session.heartbeat", "2026-12-01T12:00:01.000Z"),
    ]);
    const src = new TopSource({
      state,
      env: {},
      adapters: [],
      claudeDirs: () => [],
      daemonStatus: async () => null,
    });
    // Monkey-patch sessions() on the internal outbox so the file is deleted right before statSync.
    const inner = (src as unknown as { outbox: Outbox }).outbox;
    const orig = inner.sessions.bind(inner);
    inner.sessions = () => {
      const refs = orig();
      for (const r of refs) rmSync(inner.file(r), { force: true });
      return refs;
    };
    const res = await src.poll(1000);
    expect(res.events).toEqual([]);
  });
});

describe("parseTopArgs and formatFrame", () => {
  it("parses valid options and rejects bad flags cleanly", () => {
    expect(parseTopArgs(["top"])).toEqual({
      once: false,
      json: false,
      activeOnly: false,
      harness: null,
      intervalMs: 500,
    });
    expect(parseTopArgs(["top", "--once", "--json", "--active", "-H", "codex", "--interval", "250"])).toEqual({
      once: true,
      json: true,
      activeOnly: true,
      harness: "codex",
      intervalMs: 250,
    });
    expect(parseTopArgs(["top", "--harness", "claude-code"]).harness).toBe("claude-code");
    expect(() => parseTopArgs(["top", "--harness"])).toThrow(Refusal);
    expect(() => parseTopArgs(["top", "--harness", "--once"])).toThrow(Refusal);
    expect(() => parseTopArgs(["top", "--interval", "50"])).toThrow(Refusal);
    expect(() => parseTopArgs(["top", "--interval", "abc"])).toThrow(Refusal);
    expect(() => parseTopArgs(["top", "--unknown"])).toThrow(Refusal);
  });

  it("wraps frames with cursor-home and line clears", () => {
    expect(formatFrame("a\nb")).toBe("\x1b[Ha\x1b[K\nb\x1b[K\x1b[J");
  });
});

describe("topMain and processTopRuntime", () => {
  function makeRuntime(overrides: Partial<TopRuntime> = {}) {
    const writes: string[] = [];
    const says: string[] = [];
    const outs: string[] = [];
    const rawModes: boolean[] = [];
    let dataCb: ((chunk: Buffer | string) => void) | null = null;
    let resizeCb: (() => void) | null = null;
    let signalCb: (() => void) | null = null;
    let intervalCb: (() => void) | null = null;
    let cleaned = 0;
    let clock = Date.parse("2026-12-01T12:00:00.000Z");

    const rt: TopRuntime = {
      write: (s) => writes.push(s),
      say: (s) => says.push(s),
      out: (s) => outs.push(s),
      isTTY: true,
      stdinTTY: true,
      columns: () => 100,
      rows: () => 24,
      setRawMode: (raw) => rawModes.push(raw),
      onData: (fn) => {
        dataCb = fn;
        return () => {
          cleaned++;
          dataCb = null;
        };
      },
      onResize: (fn) => {
        resizeCb = fn;
        return () => {
          cleaned++;
          resizeCb = null;
        };
      },
      onSignal: (fn) => {
        signalCb = fn;
        return () => {
          cleaned++;
          signalCb = null;
        };
      },
      onInterval: (fn) => {
        intervalCb = fn;
        return () => {
          cleaned++;
          intervalCb = null;
        };
      },
      now: () => clock,
      poll: async () => ({
        events: [makeEvent("s1", "claude-code", 1, "turn.started", new Date(clock).toISOString())],
        registry: [],
        daemon: null,
      }),
      machine: "mbp",
      version: "0.19.1",
      harnessesDetected: ["claude-code"],
      harnessesHooked: ["claude-code"],
      ...overrides,
    };
    return {
      rt,
      writes,
      says,
      outs,
      rawModes,
      sendKey: (k: string) => dataCb?.(k),
      triggerResize: () => resizeCb?.(),
      triggerSignal: () => signalCb?.(),
      triggerInterval: () => intervalCb?.(),
      advance: (ms: number) => {
        clock += ms;
      },
      cleanedCount: () => cleaned,
    };
  }

  it("handles --json, --once (TTY and non-TTY) snapshots", async () => {
    const h1 = makeRuntime();
    await topMain(["top", "--json"], PLAIN, h1.rt);
    const parsed = JSON.parse(h1.outs[0]!) as { machine: string; sessions: unknown[] };
    expect(parsed.machine).toBe("mbp");
    expect(parsed.sessions).toHaveLength(1);

    const h2 = makeRuntime();
    await topMain(["top", "--once"], makeUi({ isTTY: true, columns: 100 }), h2.rt);
    expect(h2.says[0]).toContain("sessionpipe top");

    const h3 = makeRuntime({ isTTY: false, stdinTTY: false });
    await topMain(["top"], PLAIN, h3.rt);
    expect(h3.says[0]).toContain("sessionpipe top");
  });

  it("runs interactive TTY loop with keys, resize, polling (including overlap & post-close guard), and clean teardown", async () => {
    let resolvePending!: (r: TopPollResult) => void;
    let pollNum = 0;
    const h = makeRuntime({
      poll: async (now) => {
        pollNum++;
        if (pollNum === 1) {
          return {
            events: [makeEvent("s1", "claude-code", 1, "turn.started", new Date(now).toISOString())],
            registry: [],
            daemon: null,
          };
        }
        if (pollNum === 2) {
          return new Promise<TopPollResult>((r) => {
            resolvePending = r;
          });
        }
        return {
          events: [makeEvent("s1", "claude-code", 2, "turn.ended", new Date(now).toISOString(), { reason: "stop" })],
          registry: [],
          daemon: null,
        };
      },
    });

    const running = topMain(["top"], makeUi({ isTTY: true, columns: 100 }), h.rt);
    await new Promise((r) => setTimeout(r, 5));
    expect(h.writes[0]).toBe(ENTER_ALT);
    expect(h.rawModes).toEqual([true]);

    // Trigger keys & resize
    h.sendKey("\r");
    h.sendKey("?");
    h.triggerResize();

    // Start poll #2 (stays pending), trigger interval again (ignored while polling!)
    h.advance(500);
    h.triggerInterval();
    h.triggerInterval();
    expect(pollNum).toBe(2);

    // Resolve poll #2 -> draws updated frame
    resolvePending({ events: [], registry: [], daemon: null });
    await new Promise((r) => setTimeout(r, 5));

    // Trigger poll #3 -> completes normally
    h.advance(500);
    h.triggerInterval();
    await new Promise((r) => setTimeout(r, 5));
    expect(pollNum).toBe(3);

    // Quit with `q`
    h.sendKey("q");
    await running;
    expect(h.rawModes).toEqual([true, false]);
    expect(h.writes.slice(-2).join("")).toBe(LEAVE_ALT);
    expect(h.cleanedCount()).toBe(4);
  });

  it("ignores late poll completion and duplicate finish after SIGINT", async () => {
    let resolveLate!: (r: TopPollResult) => void;
    let pollNum = 0;
    const h = makeRuntime({
      poll: async () => {
        pollNum++;
        if (pollNum === 1) return { events: [], registry: [], daemon: null };
        return new Promise<TopPollResult>((r) => {
          resolveLate = r;
        });
      },
    });
    const savedSignal: (() => void)[] = [];
    const origOnSignal = h.rt.onSignal;
    h.rt.onSignal = (fn) => {
      savedSignal.push(fn);
      return origOnSignal(fn);
    };
    const savedInterval: (() => void)[] = [];
    const origInterval = h.rt.onInterval;
    h.rt.onInterval = (fn, ms) => {
      savedInterval.push(fn);
      return origInterval(fn, ms);
    };

    const running = topMain(["top"], PLAIN, h.rt);
    await new Promise((r) => setTimeout(r, 5));

    // Kick off slow poll, then exit via signal before it resolves.
    savedInterval[0]!();
    savedSignal[0]!();
    // Second call to finish is a no-op; interval after close is a no-op.
    savedSignal[0]!();
    savedInterval[0]!();
    await running;

    const writeCountAfterExit = h.writes.length;
    resolveLate({ events: [], registry: [], daemon: null });
    await new Promise((r) => setTimeout(r, 5));
    expect(h.writes.length).toBe(writeCountAfterExit);
  });

  it("processTopRuntime wires streams, signals, timers, and win32/posix resize listeners", async () => {
    const d = tmpDir();
    const events: string[] = [];
    const dataHandlers: ((c: string) => void)[] = [];
    const resizeHandlers: (() => void)[] = [];
    const procHandlers: Record<string, (() => void)[]> = {};
    const rawCalls: boolean[] = [];
    const written: string[] = [];
    const said: string[] = [];
    const outed: string[] = [];

    const makeStreams = (platform: NodeJS.Platform, withRaw: boolean) => ({
      stdin: {
        isTTY: true,
        ...(withRaw ? { setRawMode: (r: boolean) => rawCalls.push(r) } : {}),
        resume: () => events.push("resume"),
        pause: () => events.push("pause"),
        on: (_: string, fn: (c: string | Buffer) => void) => dataHandlers.push(fn as (c: string) => void),
        off: (_: string, fn: (c: string | Buffer) => void) => {
          const i = dataHandlers.indexOf(fn as (c: string) => void);
          if (i >= 0) dataHandlers.splice(i, 1);
        },
      },
      stdout: {
        columns: withRaw ? 120 : undefined,
        rows: withRaw ? 40 : undefined,
        write: (s: string) => written.push(s),
        on: (_: "resize", fn: () => void) => resizeHandlers.push(fn),
        off: (_: "resize", fn: () => void) => {
          const i = resizeHandlers.indexOf(fn);
          if (i >= 0) resizeHandlers.splice(i, 1);
        },
      },
      proc: {
        on: (ev: string, fn: () => void) => {
          if (!procHandlers[ev]) procHandlers[ev] = [];
          procHandlers[ev].push(fn);
        },
        off: (ev: string, fn: () => void) => {
          const list = procHandlers[ev] ?? [];
          const i = list.indexOf(fn);
          if (i >= 0) list.splice(i, 1);
        },
      },
      platform,
      source: new TopSource({ state: d, adapters: [], claudeDirs: () => [], daemonStatus: async () => null }),
    });

    // POSIX with setRawMode
    const rt = processTopRuntime({
      state: d,
      version: "0.19.1",
      say: (s) => said.push(s ?? ""),
      out: (s) => outed.push(s ?? ""),
      tty: true,
      columns: 90,
      streams: makeStreams("darwin", true),
    });
    rt.write("hi");
    rt.say("s");
    rt.out("o");
    rt.setRawMode?.(true);
    expect(written).toEqual(["hi"]);
    expect(said).toEqual(["s"]);
    expect(outed).toEqual(["o"]);
    expect(rawCalls).toEqual([true]);
    expect(rt.columns()).toBe(119);
    expect(rt.rows()).toBe(40);
    expect(rt.now()).toBeGreaterThan(0);
    expect((await rt.poll(rt.now())).events).toEqual([]);

    const unData = rt.onData(() => {});
    const unResize = rt.onResize(() => {});
    const unSig = rt.onSignal(() => {});
    const unInterval = rt.onInterval(() => {}, 10_000);
    expect(procHandlers.SIGWINCH).toHaveLength(1);
    expect(procHandlers.SIGINT).toHaveLength(1);
    expect(procHandlers.SIGTERM).toHaveLength(1);
    unData();
    unResize();
    unSig();
    unInterval();
    expect(procHandlers.SIGWINCH).toHaveLength(0);
    expect(events).toEqual(["resume", "pause"]);

    // win32 without setRawMode and without stdout.columns/rows
    const rtWin = processTopRuntime({
      state: d,
      version: "0.19.1",
      say: () => {},
      out: () => {},
      tty: false,
      streams: makeStreams("win32", false),
    });
    expect(rtWin.setRawMode).toBeUndefined();
    expect(rtWin.columns()).toBe(79);
    expect(rtWin.rows()).toBe(28);
    const unWinResize = rtWin.onResize(() => {});
    expect(procHandlers.SIGWINCH).toHaveLength(0);
    unWinResize();
  });

  it("integrates with cli main() for top --once, top --json, top --help, and bad flags", async () => {
    const out: string[] = [];
    const err: string[] = [];
    let code = 0;
    const io = {
      out: (s = "") => out.push(s),
      err: (s: string) => err.push(s),
      exit: (c: number) => {
        code = c;
      },
      tty: false,
    };

    await main(["top", "--once"], io);
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("sessionpipe top");

    out.length = 0;
    await main(["top", "--json"], io);
    expect(code).toBe(0);
    expect(() => JSON.parse(out.join("\n"))).not.toThrow();

    out.length = 0;
    await main(["top", "--help"], io);
    expect(out.join("\n")).toContain("Usage: sessionpipe top");

    err.length = 0;
    await main(["top", "--nope"], io);
    expect(code).toBe(1);
    expect(err.join("")).toContain('unknown option "--nope"');
  });

  it("enforces security, secret redaction, DoS bounds, truncation reset, and defensive parsing in source.ts", async () => {
    const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
    // normalizeEvent rejects null/primitives/incomplete shapes and defaults missing data/time
    expect(normalizeEvent(null)).toBeNull();
    expect(normalizeEvent("bad")).toBeNull();
    expect(normalizeEvent({ type: "" })).toBeNull();
    expect(normalizeEvent({ type: "a", harness: {} })).toBeNull();
    expect(normalizeEvent({ type: "a", harness: { name: "codex" }, session: {} })).toBeNull();
    const ok = normalizeEvent({ type: "a", harness: { name: "codex" }, session: { id: "s1" } });
    expect(ok).toEqual({ id: "", type: "a", harness: { name: "codex" }, session: { id: "s1" }, time: "", data: {} });
    const okWithId = normalizeEvent({ id: "ev-1", type: "a", harness: { name: "codex" }, session: { id: "s1" } });
    expect(okWithId?.id).toBe("ev-1");

    // mapDaemonStatus defensively validates non-objects and partial/malformed fields
    expect(mapDaemonStatus(null)).toBeNull();
    expect(mapDaemonStatus({})).toEqual({
      running: true,
      midTurn: [],
      waiting: [],
      attentions: [],
      sdk: [],
    });
    expect(mapDaemonStatus({ attentions: ["bad", { session: "codex:1", id: "a1" }], mid_turn: [1, "x"] })).toEqual({
      running: true,
      midTurn: ["x"],
      waiting: [],
      attentions: [{ session: "codex:1", id: "a1" }],
      sdk: [],
    });

    // readClaudeLiveRegistry skips symlinks, directories, >64KB files, null JSON, out-of-range startedAt, and redacts secrets
    const d = tmpDir();
    const sessionsDir = path.join(d, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const target = path.join(d, "secret.txt");
    writeFileSync(target, JSON.stringify({ sessionId: "sym", pid: 10 }));
    if (process.platform !== "win32") symlinkSync(target, path.join(sessionsDir, "10.json"));
    mkdirSync(path.join(sessionsDir, "14.json"), { recursive: true });
    writeFileSync(path.join(sessionsDir, "11.json"), " ".repeat(MAX_REGISTRY_BYTES + 10));
    writeFileSync(path.join(sessionsDir, "12.json"), "null");
    writeFileSync(
      path.join(sessionsDir, "13.json"),
      JSON.stringify({
        sessionId: "redacted",
        pid: 13,
        cwd: `/tmp/${secret}`,
        name: `Fix ${secret}`,
        status: "   ",
        startedAt: 1e20,
      }),
    );
    const reg = readClaudeLiveRegistry([d], () => true);
    expect(reg).toHaveLength(1);
    expect(reg[0]?.id).toBe("redacted");
    expect(reg[0]?.startedAt).toBeLessThan(8.64e15);
    expect(reg[0]?.title).toContain("[redacted]");
    expect(reg[0]?.title).not.toContain(secret);
    expect(reg[0]?.cwd).not.toContain(secret);

    // TopSource: backfill redacts secrets, handles newly-seen huge file after init, truncated file reset,
    // non-file outbox entry, null JSONL lines, outbox.sessions()/read() throws, and daemonStatus() reject.
    const state = path.join(d, "state");
    const outbox = new Outbox(state);
    const ref = { harness: "codex", session: "rot" };
    outbox.append(ref, [
      makeEvent("rot", "codex", 1, "session.heartbeat", "2026-12-01T12:00:01.000Z"),
      makeEvent("rot", "codex", 2, "session.heartbeat", "2026-12-01T12:00:02.000Z"),
    ]);
    // Inject a JSON `null` line into the outbox file
    writeFileSync(outbox.file(ref), `${JSON.stringify(null)}\n`, { flag: "a" });

    const src = new TopSource({
      state,
      env: {},
      adapters: [
        {
          name: "codex",
          detect: () => true,
          backfill: () => [
            {
              session: {
                id: "bf1",
                cwd: `/tmp/${secret}`,
                title: `Token ${secret}`,
                repo: `https://${secret}@example.com/a`,
              },
              started_at: 1000,
              last_at: 2000,
            },
          ],
        },
        {
          name: "devin",
          detect: () => true,
          backfill: () => [],
        },
      ] as unknown as Adapter[],
      claudeDirs: () => [],
      daemonStatus: async () => {
        throw new Error("socket gone");
      },
    });
    const r1 = await src.poll(5000);
    expect(r1.daemon).toBeNull();
    expect(r1.events).toHaveLength(2);
    expect(r1.registry[0]?.title).not.toContain(secret);
    expect(r1.registry[0]?.cwd).not.toContain(secret);

    // Truncate file to smaller size -> offset resets to 0 and reads fresh event
    writeFileSync(
      outbox.file(ref),
      `${JSON.stringify(makeEvent("rot", "codex", 3, "turn.started", "2026-12-01T12:00:03.000Z"))}\n`,
    );
    // Add a brand-new >256KB file AFTER initialization -> still applies INITIAL_TAIL_BYTES
    const lateRef = { harness: "codex", session: "late-huge" };
    const lateEvents = Array.from({ length: 400 }, (_, i) =>
      makeEvent("late-huge", "codex", i + 1, "session.heartbeat", "2026-12-01T12:00:04.000Z", { pad: "x".repeat(700) }),
    );
    outbox.append(lateRef, lateEvents);
    expect(outbox.file(lateRef)).toBeTruthy();

    const r2 = await src.poll(6000);
    expect(r2.events.some((e) => e.type === "turn.started")).toBe(true);
    const lateCount = r2.events.filter((e) => e.session.id === "late-huge").length;
    expect(lateCount).toBeGreaterThan(0);
    expect(lateCount).toBeLessThan(400);
    expect(INITIAL_TAIL_BYTES).toBe(256 * 1024);

    // Non-file outbox entry (directory named *.jsonl) skipped; read() throw caught; sessions() throw caught
    mkdirSync(path.join(state, "outbox", "codex", "dir.jsonl"), { recursive: true });
    const inner = (src as unknown as { outbox: Outbox }).outbox;
    const origRead = inner.read.bind(inner);
    inner.read = () => {
      throw new Error("EIO");
    };
    expect((await src.poll(7000)).events).toEqual([]);
    inner.read = origRead;
    inner.sessions = () => {
      throw new Error("EACCES");
    };
    expect((await src.poll(8000)).events).toEqual([]);
  });

  it("sanitizes interactive frames, handles split Esc timeouts, catches poll/draw errors, and isolates teardown failures", async () => {
    // 1. Adversarial OSC 52 / bidi stripped in interactive mode + split arrow & bare Esc timeout + poll rejection + safeDraw error
    let pollCount = 0;
    let timeoutCb: (() => void) | null = null;
    let endCb: (() => void) | null = null;
    let throwDraw = false;
    const h = makeRuntime({
      machine: "box\x1b]52;c;cHduZWQ=\x07\u202e",
      onEnd: (fn) => {
        endCb = fn;
        return () => {
          endCb = null;
        };
      },
      onTimeout: (fn) => {
        timeoutCb = fn;
        return () => {
          timeoutCb = null;
        };
      },
      write: (s) => {
        if (throwDraw && s.startsWith("\x1b[H")) throw new Error("write fail");
        h.writes.push(s);
      },
      poll: async (now) => {
        pollCount++;
        if (pollCount === 2) throw new Error("transient poll fail");
        return {
          events: [
            makeEvent(
              "s1\x1b]52;c;AA==\x07",
              "claude-code\u202e",
              pollCount,
              "turn.started",
              `bad\x1b]52;c;BB==\x07${now}`,
            ),
          ],
          registry: [],
          daemon: null,
        };
      },
    });
    const run1 = topMain(["top"], makeUi({ isTTY: true, columns: 80 }), h.rt);
    await new Promise((r) => setTimeout(r, 5));
    // Verify no OSC 52 or bidi leaked into interactive stdout
    expect(h.writes.join("")).not.toContain("\x1b]52");
    expect(h.writes.join("")).not.toContain("\u202e");

    // Split escape: ESC then [A cancels pending Esc timer and moves selection
    h.sendKey("?"); // open help
    h.sendKey("\x1b"); // buffers pending Esc, starts timeout
    expect(timeoutCb).not.toBeNull();
    h.sendKey("[A"); // cancels timer, parses Up Arrow
    expect(timeoutCb).toBeNull();

    // Bare Esc fires timeout and closes help overlay; incomplete CSI timeout flushes empty
    h.sendKey("\x1b");
    expect(timeoutCb).not.toBeNull();
    timeoutCb!();
    h.sendKey("\x1b[");
    expect(timeoutCb).not.toBeNull();
    timeoutCb!();

    // Unrecognized Alt+a chord emits 0 commands (no draw)
    const writesBeforeAlt = h.writes.length;
    h.sendKey("\x1ba");
    expect(h.writes.length).toBe(writesBeforeAlt);

    // Transient poll rejection is swallowed cleanly
    h.triggerInterval();
    await new Promise((r) => setTimeout(r, 5));
    expect(pollCount).toBe(2);

    // Transient draw throw on resize is swallowed by safeDraw
    throwDraw = true;
    h.triggerResize();
    throwDraw = false;

    // Pending Esc timeout fired after close is ignored; stdin end triggers teardown
    h.sendKey("\x1b");
    const staleTimeout = timeoutCb!;
    endCb!();
    await run1;
    staleTimeout();
    expect(h.writes.slice(-2)).toEqual([SHOW_CURSOR, EXIT_ALT]);

    // 2. Startup throw inside interactive try block still runs isolated teardown even when every restore step throws
    let restoreAttempts = 0;
    let drawFailed = false;
    const broken = makeRuntime({
      setRawMode: (raw) => {
        if (!raw) {
          restoreAttempts++;
          throw new Error("rawMode fail");
        }
      },
      write: (s) => {
        if (s.startsWith("\x1b[H")) {
          drawFailed = true;
          throw new Error("initial draw boom");
        }
        if (s === SHOW_CURSOR || s === EXIT_ALT) {
          restoreAttempts++;
          throw new Error("stdout closed");
        }
      },
      onSignal: () => () => {
        throw new Error("cleanup fail");
      },
    });
    await expect(topMain(["top"], PLAIN, broken.rt)).rejects.toThrow("initial draw boom");
    expect(drawFailed).toBe(true);
    expect(restoreAttempts).toBe(3); // setRawMode(false), SHOW_CURSOR, EXIT_ALT all attempted independently!

    // 3. Default onTimeout fallback (when rt.onTimeout is omitted) + cancelEsc throwing during teardown
    let cancelThrows = false;
    const hDefaultTimer = makeRuntime();
    const runDefault = topMain(["top"], PLAIN, hDefaultTimer.rt);
    await new Promise((r) => setTimeout(r, 5));
    hDefaultTimer.sendKey("\x1b");
    await new Promise((r) => setTimeout(r, 70)); // lets real default setTimeout flush Esc
    hDefaultTimer.sendKey("\x1b"); // starts a second default timeout, cancelled on quit via signal
    hDefaultTimer.triggerSignal();
    await runDefault;

    const hBadCancel = makeRuntime({
      onTimeout: () => () => {
        if (cancelThrows) throw new Error("cancel fail");
      },
    });
    const runBadCancel = topMain(["top"], PLAIN, hBadCancel.rt);
    await new Promise((r) => setTimeout(r, 5));
    hBadCancel.sendKey("\x1b");
    cancelThrows = true;
    hBadCancel.triggerSignal();
    await runBadCancel;
  });

  it("processTopRuntime wires SIGHUP, stdin end/close, and onTimeout cleanly", () => {
    const d = tmpDir();
    const stdinHandlers: Record<string, ((c: Buffer | string) => void)[]> = {};
    const procHandlers: Record<string, (() => void)[]> = {};
    const rt = processTopRuntime({
      state: d,
      version: "0.19.1",
      say: () => {},
      out: () => {},
      tty: true,
      streams: {
        stdin: {
          isTTY: true,
          resume: () => {},
          pause: () => {},
          on: (ev, fn) => {
            if (!stdinHandlers[ev]) stdinHandlers[ev] = [];
            stdinHandlers[ev].push(fn);
          },
          off: (ev, fn) => {
            const list = stdinHandlers[ev] ?? [];
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
          },
        },
        stdout: {
          columns: 80,
          rows: 24,
          write: () => {},
          on: () => {},
          off: () => {},
        },
        proc: {
          on: (ev, fn) => {
            if (!procHandlers[ev]) procHandlers[ev] = [];
            procHandlers[ev].push(fn);
          },
          off: (ev, fn) => {
            const list = procHandlers[ev] ?? [];
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
          },
        },
        platform: "darwin",
        source: new TopSource({ state: d, adapters: [], claudeDirs: () => [], daemonStatus: async () => null }),
      },
    });
    let ended = 0;
    const unEnd = rt.onEnd!(() => ended++);
    const unSig = rt.onSignal(() => {});
    const unTimeout = rt.onTimeout!(() => {}, 10_000);
    expect(procHandlers.SIGHUP).toHaveLength(1);
    stdinHandlers.end?.[0]?.("");
    expect(ended).toBe(1);
    unEnd();
    unSig();
    unTimeout();
    expect(procHandlers.SIGHUP).toHaveLength(0);
    expect(stdinHandlers.end).toHaveLength(0);
    expect(stdinHandlers.close).toHaveLength(0);

    // win32 omits SIGHUP
    const rtWin = processTopRuntime({
      state: d,
      version: "0.19.1",
      say: () => {},
      out: () => {},
      tty: false,
      streams: {
        stdin: { isTTY: false, resume: () => {}, pause: () => {}, on: () => {}, off: () => {} },
        stdout: { write: () => {}, on: () => {}, off: () => {} },
        proc: {
          on: (ev, fn) => {
            if (!procHandlers[ev]) procHandlers[ev] = [];
            procHandlers[ev].push(fn);
          },
          off: (ev, fn) => {
            const list = procHandlers[ev] ?? [];
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
          },
        },
        platform: "win32",
        source: new TopSource({ state: d, adapters: [], claudeDirs: () => [], daemonStatus: async () => null }),
      },
    });
    const unWinSig = rtWin.onSignal(() => {});
    expect(procHandlers.SIGHUP).toHaveLength(0);
    unWinSig();
  });
});
