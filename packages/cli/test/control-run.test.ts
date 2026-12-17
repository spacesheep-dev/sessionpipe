// SPDX-License-Identifier: Apache-2.0
// `sessionpipe control run`: how the daemon is wired at the terminal. The daemon, the
// updater and the SDK loader are stand-ins that keep what they were handed, so each
// hook the daemon is given (which claude, its login, a token read again, the updater's
// answers, a lost socket) and each way the process ends (a signal, a second daemon, a
// restart onto a new copy) can be driven in-process.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeConfig } from "@sessionpipe/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restartVia, supervise, UPDATE_EXIT } from "../src/control/autoupdate.js";
import { controlMain, testUpstream } from "../src/control/cli.js";
import { type DaemonDeps, DaemonRunning } from "../src/control/daemon.js";
import { loadSdk } from "../src/control/sdk.js";
import { controlFile, writeControl } from "../src/control/store.js";
import type { PoolDeps } from "../src/pool/index.js";
import { appendObserved, drain } from "../src/run.js";
import { secretGet } from "../src/secrets.js";

const seen = vi.hoisted(() => ({
  daemons: [] as { cfg: unknown; deps: DaemonDeps; stopped: number; reloaded: unknown[]; hellos: number }[],
  updaters: [] as { deps: { restart: (from: string, to: string) => Promise<void> }; stopped: number }[],
  startFails: null as Error | null,
  onStart: null as null | ((deps: DaemonDeps) => void),
  watchers: [] as (() => void)[],
  pool: { on: false, deps: null as PoolDeps | null, started: 0, other: false },
}));
vi.mock("../src/pool/index.js", async (original) => ({
  ...(await original<typeof import("../src/pool/index.js")>()),
  openPool: vi.fn((deps: PoolDeps) => {
    seen.pool.deps = deps;
    return {
      config: { on: seen.pool.on, port: 0, accounts: [] },
      status: () => ({
        on: seen.pool.on,
        port: 0,
        listening: false,
        in_flight: 0,
        settings: [],
        accounts: [],
        ...(seen.pool.other ? { another_daemon: true } : {}),
      }),
      async start() {
        seen.pool.started++;
      },
      async stop() {},
    };
  }),
}));

vi.mock("../src/control/daemon.js", async (original) => {
  const real = await original<typeof import("../src/control/daemon.js")>();
  class ControlDaemon {
    stopped = 0;
    reloaded: unknown[] = [];
    constructor(
      readonly cfg: unknown,
      _dir: string,
      _sock: string,
      readonly deps: DaemonDeps,
    ) {
      seen.daemons.push(this);
    }
    async start() {
      seen.onStart?.(this.deps);
      if (seen.startFails) throw seen.startFails;
    }
    async stop() {
      this.stopped++;
    }
    reload(c: unknown) {
      this.reloaded.push(c);
    }
    hellos = 0;
    poolChanged() {
      this.hellos++;
    }
    /** What the daemon has in hand, as busy() says it; null when idle. */
    inHand: string | null = null;
    busy() {
      return this.inHand;
    }
    /** Intake paused by an update being installed. */
    paused = false;
    intakePaused() {
      return this.paused;
    }
  }
  return { ...real, ControlDaemon };
});
vi.mock("../src/control/autoupdate.js", async (original) => {
  const real = await original<typeof import("../src/control/autoupdate.js")>();
  class AutoUpdater {
    stopped = 0;
    constructor(readonly deps: { restart: (from: string, to: string) => Promise<void> }) {
      seen.updaters.push(this);
    }
    start() {}
    stop() {
      this.stopped++;
    }
    restartWhenIdle() {
      return true;
    }
    record() {
      return { latest: "9.9.9" };
    }
  }
  return { ...real, AutoUpdater, supervise: vi.fn(() => ({ stop: vi.fn() })), restartVia: vi.fn(real.restartVia) };
});
vi.mock("../src/control/sdk.js", () => ({ loadSdk: vi.fn(async () => null) }));
vi.mock("../src/run.js", async (original) => ({
  ...(await original<typeof import("../src/run.js")>()),
  drain: vi.fn(async () => ({})),
  appendObserved: vi.fn(async () => null),
}));
const updates = vi.hoisted(() => ({
  latestVersion: vi.fn(async () => "9.9.9"),
  installedVersion: vi.fn(async () => "1.0.0"),
  installEverywhere: vi.fn(async () => ({ ok: true as const, ms: 1, hooks: "", rearmed: true })),
  copyOnPath: vi.fn((): string | null => null),
}));
vi.mock("../src/update.js", async (original) => ({
  ...(await original<typeof import("../src/update.js")>()),
  ...updates,
}));
vi.mock("../src/secrets.js", async (original) => ({
  ...(await original<typeof import("../src/secrets.js")>()),
  secretGet: vi.fn(() => "from-the-keychain"),
}));
const core = vi.hoisted(() => ({
  findClaude: vi.fn((): string | null => null),
  detectCaps: vi.fn(() => ({ hasMode: true, modes: ["dontAsk"], promptsNone: false, fork: true })),
  claudeLogin: vi.fn(async () => ({ loggedIn: true as boolean | null })),
}));
vi.mock("@sessionpipe/core", async (original) => {
  const real = await original<typeof import("@sessionpipe/core")>();
  return {
    ...real,
    claudeControl: { ...real.claudeControl, ...core },
    codexControl: {
      ...real.codexControl,
      findCodex: () => null,
      codexLogin: async (bin: string) => ({ loggedIn: bin === "/codex" }),
    },
    antigravityControl: { ...real.antigravityControl, findAgy: () => null },
    acpControl: { ...real.acpControl, findAcpAgent: () => null },
    drivableHarnesses: () => [],
  };
});
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    watchFile: (_f: string, _o: unknown, cb: () => void) => seen.watchers.push(cb),
    unwatchFile: vi.fn(),
  };
});

let tmp: string;
let dist: string;
let out: string[];
type Listener = (...args: unknown[]) => void;
let signals: Map<string, Listener[]>;
const SIGS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
/** The process as a plain emitter: the signal overloads get in the way of listing listeners. */
const emitter = process as unknown as { listeners(e: string): Listener[]; off(e: string, l: Listener): void };
const added = (sig: string) => emitter.listeners(sig).filter((l) => !signals.get(sig)?.includes(l));
const daemon = () => seen.daemons.at(-1)!;
const run = () => controlMain(["control", "run"], (s) => out.push(s ?? ""), dist);

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sp-ctl-run-")));
  dist = path.join(tmp, "dist");
  vi.stubEnv("SESSIONPIPE_CONFIG", path.join(tmp, "config", "config.json"));
  vi.stubEnv("SESSIONPIPE_STATE", path.join(tmp, "state"));
  vi.stubEnv("SESSIONPIPE_SOCKET", path.join(tmp, "control.sock"));
  vi.stubEnv("SESSIONPIPE_SERVICE", "");
  out = [];
  seen.daemons.length = 0;
  seen.updaters.length = 0;
  seen.watchers.length = 0;
  seen.startFails = null;
  seen.onStart = null;
  seen.pool = { on: false, deps: null, started: 0, other: false };
  vi.mocked(appendObserved).mockClear();
  signals = new Map(SIGS.map((s) => [s, emitter.listeners(s)]));
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  core.findClaude.mockReset().mockReturnValue(null);
  core.detectCaps.mockClear();
  core.claudeLogin.mockClear();
  vi.mocked(supervise).mockClear();
  vi.mocked(loadSdk).mockClear();
});
afterEach(() => {
  for (const sig of SIGS) for (const l of added(sig)) emitter.off(sig, l);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

function paired(): void {
  writeControl({
    name: "box",
    folders: [tmp],
    mode: "safe",
    receivers: [
      {
        url: "https://rx.test",
        control: "https://rx.test/control",
        rpId: "rx.test",
        machine: "m_0123456789abcdef",
        token: "",
        token_in: "keychain",
        keys: [],
        paired_at: "x",
      },
    ],
  });
}

describe("control run", () => {
  it("with nothing paired there is nothing to do", async () => {
    await run();
    expect(out).toEqual([
      "control isn't paired on this machine; nothing to do (`sessionpipe control pair <receiver>`)",
    ]);
    expect(seen.daemons).toEqual([]);
  });

  it("the pool is on and nothing is paired: the daemon runs anyway, for the pool alone", async () => {
    seen.pool.on = true;
    await run();
    expect(out[0]).toMatch(
      /Z the pool is on; control isn't paired \(`sessionpipe control pair <receiver>` adds messages\)$/,
    );
    const { cfg, deps } = daemon();
    expect(cfg).toMatchObject({ receivers: [], folders: [], mode: "safe" });
    expect(deps.pool).toBeDefined();
    expect(seen.updaters).toHaveLength(1);
  });

  it("unpaired, and another daemon already serves the pool: this one stops and exits 0, like a taken socket", async () => {
    seen.pool.on = true;
    seen.pool.other = true;
    await run();
    expect(out.at(-1)).toMatch(/Z control isn't paired and the pool is another daemon's; this one exits$/);
    expect(daemon().stopped).toBe(1);
    expect(process.exit).toHaveBeenCalledWith(0);
    // Paired, the daemon stays for its receivers.
    paired();
    vi.mocked(process.exit).mockClear();
    await run();
    expect(process.exit).not.toHaveBeenCalled();
    expect(daemon().stopped).toBe(0);
  });

  it("the pool's hooks: a change sends a hello; numbers seen on a session's request become its limits.observed", async () => {
    paired();
    await run();
    const d = daemon();
    expect(d.deps.pool).toBeDefined();
    const hooks = seen.pool.deps!;
    expect(hooks.upstream).toBeUndefined();
    hooks.onChange!();
    expect(d.hellos).toBe(1);
    const sid = "0b4a6e3c-1d2f-4a5b-8c6d-7e8f9a0b1c2d";
    const limits = { windows: [{ id: "five_hour", used_percent: 61 }] };
    hooks.onLimits!("acc-uuid", sid, limits);
    expect(appendObserved).toHaveBeenCalledWith(expect.any(String), "claude-code", sid, {
      windows: limits.windows,
      account_id: "acc-uuid",
    });
    // No session (an idle poll), not a Claude Code session id, or no windows: nothing to append.
    hooks.onLimits!("acc-uuid", null, limits);
    hooks.onLimits!("acc-uuid", "not-a-uuid", limits);
    hooks.onLimits!("acc-uuid", sid, { windows: [] });
    expect(appendObserved).toHaveBeenCalledTimes(1);
    // A write that fails is logged, with the session, never the numbers.
    vi.mocked(appendObserved).mockRejectedValueOnce(new Error("disk full"));
    hooks.onLimits!("acc-uuid", sid, limits);
    await new Promise((r) => setTimeout(r, 10));
    expect(out.at(-1)).toMatch(/limits\.observed for 0b4a6e3c not written: disk full$/);
    vi.mocked(appendObserved).mockRejectedValueOnce("no words");
    hooks.onLimits!("acc-uuid", sid, limits);
    await new Promise((r) => setTimeout(r, 10));
    expect(out.at(-1)).toMatch(/not written: no words$/);
  });

  it("the test-only upstream: honoured under vitest for a loopback address, said in the log, and nowhere else", async () => {
    expect(testUpstream({ SESSIONPIPE_POOL_UPSTREAM: "http://127.0.0.1:9", VITEST: "true" })).toBe(
      "http://127.0.0.1:9",
    );
    expect(testUpstream({ SESSIONPIPE_POOL_UPSTREAM: "http://localhost:9", VITEST: "true" })).toBe(
      "http://localhost:9",
    );
    expect(testUpstream({ SESSIONPIPE_POOL_UPSTREAM: "http://[::1]:9", VITEST: "true" })).toBe("http://[::1]:9");
    expect(testUpstream({ SESSIONPIPE_POOL_UPSTREAM: "http://127.0.0.1:9" })).toBeNull();
    expect(testUpstream({ SESSIONPIPE_POOL_UPSTREAM: "https://evil.example", VITEST: "true" })).toBeNull();
    expect(testUpstream({ SESSIONPIPE_POOL_UPSTREAM: "not a url", VITEST: "true" })).toBeNull();
    expect(testUpstream({})).toBeNull();
    paired();
    vi.stubEnv("SESSIONPIPE_POOL_UPSTREAM", "http://127.0.0.1:9");
    await run();
    expect(seen.pool.deps?.upstream).toBe("http://127.0.0.1:9");
    expect(out[0]).toMatch(/pool requests go to http:\/\/127\.0\.0\.1:9 \(SESSIONPIPE_POOL_UPSTREAM, tests only\)$/);
  });

  it("hands the daemon this machine's claude (found once per binary), its login, and a token read again", async () => {
    paired();
    const claude = path.join(tmp, "claude");
    writeFileSync(claude, "");
    await run();
    expect(loadSdk).toHaveBeenCalledWith(expect.objectContaining({ claudeBin: null }));
    // No claude at start is said once, in words, with what to do (2026-11-05).
    expect(out.at(-1)).toMatch(/Claude Code not found on this computer: .*SESSIONPIPE_CLAUDE/);
    const { deps } = daemon();
    expect(deps.claude()).toBeNull();
    expect(await deps.login?.("/cfg")).toEqual({ loggedIn: null });
    core.findClaude.mockReturnValue(claude);
    expect(deps.claude()).toMatchObject({ bin: claude });
    expect(deps.claude()).toMatchObject({ bin: claude });
    expect(core.detectCaps).toHaveBeenCalledTimes(1);
    // A path that isn't there yet is still a claude, told apart by its path alone.
    core.findClaude.mockReturnValue(path.join(tmp, "later"));
    expect(deps.claude()?.bin).toBe(path.join(tmp, "later"));
    expect(core.detectCaps).toHaveBeenCalledTimes(2);
    expect(await deps.login?.("/cfg")).toEqual({ loggedIn: true });
    expect(core.claudeLogin).toHaveBeenCalledWith(path.join(tmp, "later"), "/cfg");
    const r = (daemon().cfg as { receivers: { token_in?: string }[] }).receivers[0]!;
    expect(deps.token?.(r as never)).toBe("from-the-keychain");
    expect(secretGet).toHaveBeenCalledWith("keychain", "control:m_0123456789abcdef");
    expect(deps.token?.({ ...r, token_in: undefined } as never)).toBeNull();
    expect(deps.harnesses?.()).toEqual([]);
    expect(deps.codex?.()).toBeNull();
    expect(deps.agy?.()).toBeNull();
    expect(deps.acp?.("goose")).toBeNull();
    expect(deps.claudeDirs()).toContain(path.join(os.homedir(), ".claude"));
    expect(await deps.codexLogin?.("/codex")).toEqual({ loggedIn: true });
    expect(deps.updateStatus?.()).toEqual({ latest: "9.9.9" });
    expect(deps.onRestart?.()).toBe(true);
    deps.onLostSocket?.();
    expect(process.exit).toHaveBeenCalledWith(0);
    expect(out.filter((l) => l.includes("Claude Code not found"))).toHaveLength(1);
  });

  it("asks a claude --help that couldn't be read again a minute later, and says so (#152)", async () => {
    paired();
    const claude = path.join(tmp, "claude");
    writeFileSync(claude, "");
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const unread = {
      hasMode: false,
      modes: [],
      promptsNone: false,
      fork: false,
      unread: "`claude --help` timed out after 30 s",
    };
    core.findClaude.mockReturnValue(claude);
    core.detectCaps.mockReturnValueOnce(unread);
    await run();
    const { deps } = daemon();
    expect(deps.claude()?.caps).toEqual(unread);
    expect(out).toEqual([expect.stringMatching(/ `claude --help` timed out after 30 s; asking again in a minute$/)]);
    now += 59_999;
    expect(deps.claude()?.caps).toEqual(unread);
    expect(core.detectCaps).toHaveBeenCalledTimes(1);
    // A minute on, it is read again; one that answered is kept, however long it stands.
    now += 1;
    expect(deps.claude()?.caps.modes).toEqual(["dontAsk"]);
    now += 3_600_000;
    expect(deps.claude()?.caps.modes).toEqual(["dontAsk"]);
    expect(core.detectCaps).toHaveBeenCalledTimes(2);
    expect(out).toHaveLength(1);
  });

  it("the updater is given this copy's opt-out, the registry, the copy on disk and the installer", async () => {
    paired();
    vi.stubEnv("SESSIONPIPE_NO_UPDATE_CHECK", "1");
    await run();
    const deps = seen.updaters[0]!.deps as unknown as {
      off: () => string | null;
      latest: () => Promise<string>;
      installed: () => Promise<string | null>;
      install: (v: string) => Promise<unknown>;
    };
    expect(deps.off()).toBe("SESSIONPIPE_NO_UPDATE_CHECK is set");
    expect(await deps.latest()).toBe("9.9.9");
    expect(await deps.installed()).toBe("1.0.0");
    expect(await deps.install("9.9.9")).toMatchObject({ ok: true, ms: 1 });
    expect(updates.installEverywhere).toHaveBeenCalledWith(
      "9.9.9",
      expect.objectContaining({ distDir: dist, harnesses: [], others: [] }),
    );
    // Which copy this daemon is, and who starts it again (nobody, under a test): for `health`.
    expect(daemon().deps.copy?.()).toEqual({ cli: path.join(dist, "cli.js"), via: null });
    // The copy a person types, where the service's PATH finds another install: brought along.
    updates.copyOnPath.mockReturnValueOnce("/home/me/.local/lib/node_modules/sessionpipe/dist");
    await deps.install("9.9.9");
    expect(updates.installEverywhere).toHaveBeenLastCalledWith(
      "9.9.9",
      expect.objectContaining({ others: ["/home/me/.local/lib/node_modules/sessionpipe/dist"] }),
    );
  });

  it("before the updater exists, a restart asked over the socket is declined and there is no update status", async () => {
    paired();
    let early: [boolean | undefined, unknown] | null = null;
    seen.onStart = (deps) => {
      early = [deps.onRestart?.(), deps.updateStatus?.()];
    };
    await run();
    expect(early).toEqual([false, null]);
  });

  it("a drain that fails once a minute is left for the next minute", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      paired();
      writeConfig({ sinks: [{ name: "s", url: "https://rx.test", tier: 0, token: "t" }], harnesses: {} });
      vi.mocked(drain).mockRejectedValueOnce(new Error("EBUSY"));
      await run();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(drain).toHaveBeenCalledTimes(1);
      const drainOpts = vi.mocked(drain).mock.calls[0]?.[4] as { reloadSinks?: () => unknown[] } | undefined;
      expect(drainOpts?.reloadSinks?.()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(drain).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("control.json edited by hand reaches the running daemon; a broken one is ignored", async () => {
    paired();
    await run();
    // control.json's, then the trigger rules file's (control-ask-run.test.ts has that one).
    expect(seen.watchers).toHaveLength(2);
    writeControl({ name: "renamed", folders: [], mode: "auto", receivers: [] });
    seen.watchers[0]!();
    expect(daemon().reloaded).toEqual([expect.objectContaining({ name: "renamed", mode: "auto" })]);
    writeFileSync(controlFile(), "{");
    seen.watchers[0]!();
    expect(daemon().reloaded).toHaveLength(1);
  });

  it("another daemon already serves this machine: this one says so and exits 0", async () => {
    paired();
    seen.startFails = new DaemonRunning({ pid: 7, version: "1.0.0" });
    await run();
    expect(out.at(-1)).toMatch(
      /another control daemon already serves this machine \(pid 7, sessionpipe 1.0.0\); this one exits$/,
    );
    expect(process.exit).toHaveBeenCalledWith(0);
    seen.startFails = new Error("EADDRINUSE");
    await expect(run()).rejects.toThrow("EADDRINUSE");
  });

  it("SIGTERM and SIGINT stop the updater and the daemon once, then exit 0", async () => {
    paired();
    await run();
    const bye = added("SIGTERM");
    expect(bye).toHaveLength(1);
    expect(added("SIGINT")).toHaveLength(1);
    await (bye[0] as () => Promise<void>)();
    await (added("SIGINT")[0] as () => Promise<void>)();
    expect(daemon().stopped).toBe(1);
    expect(seen.updaters[0]?.stopped).toBe(1);
    expect(process.exit).toHaveBeenCalledTimes(1);
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it("a restart under a service manager: stop everything and exit 75 for it to start the new copy", async () => {
    paired();
    vi.stubEnv("SESSIONPIPE_SERVICE", `supervisor:${process.ppid}`);
    await run();
    vi.mocked(process.exit).mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    await expect(seen.updaters[0]!.deps.restart("1.0.0", "1.1.0")).rejects.toThrow(`exit ${UPDATE_EXIT}`);
    expect(daemon().stopped).toBe(1);
    expect(added("SIGTERM")).toHaveLength(0);
    expect(out.at(-1)).toContain("exiting 75 so the supervising sessionpipe starts 1.1.0");
    expect(supervise).not.toHaveBeenCalled();
    // Under launchd or systemd, that manager is named.
    vi.mocked(restartVia).mockReturnValueOnce("launchd");
    await expect(seen.updaters[0]!.deps.restart("1.1.0", "1.2.0")).rejects.toThrow(`exit ${UPDATE_EXIT}`);
    expect(out.at(-1)).toContain("exiting 75 so launchd starts 1.2.0");
  });

  it("a restart with nobody to restart it: this process stays as the new daemon's parent", async () => {
    paired();
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, "cli.js"), "");
    await run();
    await seen.updaters[0]!.deps.restart("1.0.0", "1.1.0");
    expect(out.at(-1)).toContain(
      `no service manager restarts this daemon: pid ${process.pid} now runs 1.1.0 as its child`,
    );
    expect(supervise).toHaveBeenCalledWith(
      expect.objectContaining({ node: process.execPath, args: [path.join(dist, "cli.js"), "control", "run"] }),
    );
    const sup = vi.mocked(supervise).mock.results[0]!.value as { stop: ReturnType<typeof vi.fn> };
    for (const sig of SIGS) {
      expect(added(sig)).toHaveLength(1);
      (added(sig)[0] as () => void)();
      expect(sup.stop).toHaveBeenLastCalledWith(sig);
    }
    expect(process.exit).not.toHaveBeenCalled();
  });
});

describe("polls that go on never ending (the daemon's onWedged)", () => {
  const WHY = "https://rx.test: 3 polls in a row never ended";
  const mark = () => path.join(tmp, "state", "control", "wedged");
  const said = (words: string) => out.filter((l) => l.includes(words));
  const wedged = (why = WHY) => daemon().deps.onWedged?.(why);
  const inHand = (what: string | null) => {
    (daemon() as unknown as { inHand: string | null }).inHand = what;
  };
  beforeEach(() => {
    paired();
    vi.stubEnv("SESSIONPIPE_SERVICE", `supervisor:${process.ppid}`);
  });

  it("idle: marked, and restarted the way an update restarts it; asked again meanwhile, nothing more", async () => {
    await run();
    wedged();
    wedged();
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(UPDATE_EXIT));
    expect(said(`${WHY}; restarting this daemon as soon as nothing is in hand`)).toHaveLength(1);
    expect(readFileSync(mark(), "utf8")).toContain(WHY);
    expect(daemon().stopped).toBe(1);
    // Stopped now: a late call from the old loop is nobody's.
    wedged();
    expect(said("restarting this daemon")).toHaveLength(1);
  });

  it("something in hand: waits for it, like an update; a SIGTERM meanwhile ends the wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await run();
      inHand("a headless agent run");
      wedged();
      await vi.advanceTimersByTimeAsync(5000);
      expect(process.exit).not.toHaveBeenCalled();
      inHand(null);
      await vi.advanceTimersByTimeAsync(5000);
      expect(process.exit).toHaveBeenCalledWith(UPDATE_EXIT);
      // Another daemon, busy, and told to stop while it waits: stopped, never restarted.
      vi.mocked(process.exit).mockClear();
      rmSync(mark());
      await run();
      inHand("a session on this machine mid-turn");
      wedged();
      await (added("SIGTERM").at(-1) as () => Promise<void>)();
      expect(process.exit).toHaveBeenCalledWith(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(process.exit).not.toHaveBeenCalledWith(UPDATE_EXIT);
      expect(existsSync(mark())).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an update being installed (intake paused, nothing in hand): waits for it to be over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await run();
      const d = daemon() as unknown as { paused: boolean };
      d.paused = true;
      wedged();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(process.exit).not.toHaveBeenCalled();
      expect(existsSync(mark())).toBe(false);
      // The install failed and intake is back: now.
      d.paused = false;
      await vi.advanceTimersByTimeAsync(5000);
      expect(process.exit).toHaveBeenCalledWith(UPDATE_EXIT);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a restart that fails is said, and is nobody's unhandled rejection", async () => {
    await run();
    (daemon() as unknown as { stop: () => Promise<void> }).stop = async () => {
      throw new Error("the pool won't stop");
    };
    wedged();
    await vi.waitFor(() =>
      expect(said("restarting for polls that never end failed: the pool won't stop")).toHaveLength(1),
    );
  });

  it("a mark dated ahead of the clock says nothing: restarted", async () => {
    mkdirSync(path.dirname(mark()), { recursive: true });
    writeFileSync(mark(), "");
    const ahead = new Date(Date.now() + 2 * 60 * 60_000);
    utimesSync(mark(), ahead, ahead);
    await run();
    wedged();
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(UPDATE_EXIT));
    expect(said("so not again within the hour")).toEqual([]);
  });

  it("restarted for it less than an hour ago: said once, not restarted; an hour on, restarted again", async () => {
    mkdirSync(path.dirname(mark()), { recursive: true });
    writeFileSync(mark(), "");
    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    utimesSync(mark(), ago(20), ago(20));
    await run();
    wedged();
    wedged("https://rx.test: 4 polls in a row never ended");
    expect(said("this daemon was restarted for that 20 min ago, so not again within the hour")).toEqual([
      expect.stringContaining(`${WHY}; this daemon was restarted for that 20 min ago`),
    ]);
    expect(process.exit).not.toHaveBeenCalled();
    utimesSync(mark(), ago(61), ago(61));
    wedged();
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(UPDATE_EXIT));
  });

  it("a mark that can't be written: not restarted, and it says why", async () => {
    // The state dir's `control` is a file: nothing can be made under it.
    mkdirSync(path.join(tmp, "state"), { recursive: true });
    writeFileSync(path.join(tmp, "state", "control"), "");
    await run();
    wedged();
    await vi.waitFor(() => expect(said("not restarting: ")).toHaveLength(1));
    expect(said("not restarting: ")[0]).toContain(`${mark()} can't be written (`);
    expect(process.exit).not.toHaveBeenCalled();
  });
});
