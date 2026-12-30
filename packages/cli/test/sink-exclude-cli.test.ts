// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  ADAPTERS,
  type Config,
  Cursors,
  claudeCode,
  claudeControl,
  MAX_EXCLUDE_FOLDERS,
  makeEvent,
  Outbox,
  readConfig,
  takeLock,
  takeNamedLock,
  writeConfig,
} from "@sessionpipe/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatReplayLine, type Io, main } from "../src/cli.js";
import { aliasFile, writeAliases } from "../src/control/aliases.js";
import { adoptSinkToken } from "../src/control/cli.js";
import { writeControl } from "../src/control/store.js";
import { ToolClock } from "../src/fold.js";
import { factsState, flush, runJob } from "../src/run.js";
import { moveSinkSecrets, type Runner } from "../src/secrets.js";
import { plain } from "../src/style.js";

const linkType = process.platform === "win32" ? "junction" : "dir";
const servers: Server[] = [];

async function startReceiver(opts: { wellKnown?: Record<string, unknown>; onWellKnown?: () => void } = {}) {
  const requests: { method: string; url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "/";
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "GET", url, body });
      if (url === "/.well-known/sessionpipe") {
        opts.onWellKnown?.();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(opts.wellKnown ?? { protocol_version: 1, max_tier: 3 }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: 2 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests };
}

function makeSessionEvent(sessionId: string, cwd?: string, parentId?: string) {
  return makeEvent(
    { type: "session.started", harnessEvent: "SessionStart", data: { source: "startup" } },
    {
      harness: { name: "claude-code" },
      session: {
        id: sessionId,
        seq: 0,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(parentId !== undefined ? { parent_id: parentId } : {}),
      },
      now: 1700000000000,
    },
  );
}

describe("sink exclude CLI", () => {
  let root: string;
  let home: string;
  let state: string;
  let cfgFile: string;
  let prevEnv: NodeJS.ProcessEnv;
  let prevCwd: string;

  beforeEach(() => {
    prevEnv = { ...process.env };
    prevCwd = process.cwd();
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sp-ex-cli-")));
    home = path.join(root, "home");
    state = path.join(root, "state");
    cfgFile = path.join(root, "config", "config.json");
    mkdirSync(home, { recursive: true });
    mkdirSync(state, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.SESSIONPIPE_CONFIG = cfgFile;
    process.env.SESSIONPIPE_STATE = state;
    process.env.SESSIONPIPE_DATA = path.join(root, "data");
    process.env.XDG_CONFIG_HOME = path.join(root, "xdg-config");
    process.env.XDG_STATE_HOME = path.join(root, "xdg-state");
    process.env.XDG_DATA_HOME = path.join(root, "xdg-data");
    process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
    process.env.CODEX_HOME = path.join(home, ".codex");
    process.env.GEMINI_CLI_HOME = path.join(home, ".gemini");
    process.env.GROK_HOME = path.join(home, ".grok");
    process.env.CURSOR_CONFIG_DIR = path.join(home, ".cursor");
    process.env.COPILOT_HOME = path.join(home, ".copilot");
    process.env.OPENCODE_CONFIG_DIR = path.join(home, ".config", "opencode");
    process.env.SESSIONPIPE_SECRETS = "file";
    process.exitCode = undefined;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(prevCwd);
    process.exitCode = undefined;
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    Object.assign(process.env, prevEnv);
    while (servers.length) {
      const s = servers.pop();
      await new Promise<void>((resolve) => s?.close(() => resolve()));
    }
    rmSync(root, { recursive: true, force: true });
  });

  async function run(argv: string[], ioOver: Partial<Io> = {}) {
    const lines: string[] = [];
    const errors: string[] = [];
    let exited: number | undefined;
    process.exitCode = undefined;
    await main(argv, {
      out: (s = "") => lines.push(s),
      err: (s) => errors.push(s),
      exit: (c) => {
        exited = c;
      },
      ...ioOver,
    });
    const code = exited ?? (typeof process.exitCode === "number" ? process.exitCode : 0);
    process.exitCode = undefined;
    return { lines, text: lines.join("\n"), errors, code };
  }

  it("sink add --exclude-folder handles valid, relative, missing, broad, and preserves across re-adds", async () => {
    const rx1 = await startReceiver();
    const rx2 = await startReceiver();
    const privDir = path.join(home, "private");
    const workDir = path.join(home, "work");
    const secretDir = path.join(workDir, "secret");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(secretDir, { recursive: true });

    process.chdir(workDir);
    const r1 = await run([
      "sink",
      "add",
      rx1.url,
      "--name",
      "rx",
      "--tier",
      "1",
      "--exclude-folder",
      privDir,
      "--exclude-folder",
      "./secret",
    ]);
    expect(r1.code).toBe(0);
    expect(r1.text).toContain("excluded folders: ~/private, ~/work/secret (requires sessionpipe >= 0.23.0)");
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "rx")?.exclude_folders).toEqual([
      "~/private",
      "~/work/secret",
    ]);

    const r2 = await run(["sink", "add", rx1.url, "--name", "rx", "--tier", "2"]);
    expect(r2.code).toBe(0);
    expect(r2.text).toContain("excluded folders: ~/private, ~/work/secret (requires sessionpipe >= 0.23.0)");
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "rx")?.exclude_folders).toEqual([
      "~/private",
      "~/work/secret",
    ]);

    const extraDir = path.join(home, "future-dir");
    const r3 = await run([
      "sink",
      "add",
      rx1.url,
      "--name",
      "rx",
      "--tier",
      "2",
      "--exclude-folder",
      extraDir,
      "--exclude-folder",
      privDir,
    ]);
    expect(r3.code).toBe(0);
    expect(r3.text).toContain("! note: ~/future-dir does not exist yet; excluded anyway");
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "rx")?.exclude_folders).toEqual([
      "~/private",
      "~/work/secret",
      "~/future-dir",
    ]);

    const r4 = await run(["sink", "add", rx2.url, "--name", "rx", "--tier", "1"]);
    expect(r4.code).toBe(0);
    const updated = readConfig(cfgFile).sinks.find((s) => s.name === "rx");
    expect(updated?.url).toBe(rx2.url);
    expect(updated?.exclude_folders).toEqual(["~/private", "~/work/secret", "~/future-dir"]);

    const fsRoot = path.parse(home).root;
    const rBroad = await run([
      "sink",
      "add",
      "stdout",
      "--name",
      "broad",
      "--exclude-folder",
      "~",
      `--exclude-folder=${fsRoot}`,
    ]);
    expect(rBroad.code).toBe(0);
    expect(rBroad.text).toContain("! warning: ~ excludes a very broad subtree");
    expect(rBroad.text).toContain(`! warning: ${fsRoot} excludes a very broad subtree`);
  });

  it("sink add rejects invalid or dangling --exclude-folder with exit 2 before network calls or config writes", async () => {
    const rx = await startReceiver();
    const regularFile = path.join(home, "notes.txt");
    writeFileSync(regularFile, "secret");

    for (const badArgs of [
      ["sink", "add", rx.url, "--exclude-folder"],
      ["sink", "add", rx.url, "--exclude-folder", "--tier", "1"],
      ["sink", "add", rx.url, "--exclude-folder", ""],
      ["sink", "add", rx.url, "--exclude-folder="],
    ]) {
      const r = await run(badArgs);
      expect(r.code).toBe(2);
      expect(r.text).toContain("! --exclude-folder needs a folder path: nothing was changed");
    }

    const rFile = await run(["sink", "add", rx.url, "--exclude-folder", regularFile]);
    expect(rFile.code).toBe(2);
    expect(rFile.text).toContain("is a file, not a folder");
    expect(rFile.text).toContain("nothing was changed");

    const rTildeUser = await run(["sink", "add", rx.url, "--exclude-folder", "~alice/work"]);
    expect(rTildeUser.code).toBe(2);
    expect(rTildeUser.text).toContain("not ~user");

    const rHidden = await run(["sink", "add", rx.url, "--exclude-folder", `${home}/bad\u200bdir`]);
    expect(rHidden.code).toBe(2);
    expect(rHidden.text).toContain("nothing was changed");

    expect(rx.requests).toEqual([]);
    expect(existsSync(cfgFile)).toBe(false);
  });

  it("install accepts --exclude-folder and aborts cleanly when it is invalid or lacks --sink", async () => {
    const privDir = path.join(home, "priv-install");
    mkdirSync(privDir, { recursive: true });
    const noSink = await run(["install", "--exclude-folder", privDir]);
    expect(noSink.code).toBe(2);
    expect(noSink.text).toContain("! --exclude-folder requires --sink: nothing was changed");
    expect(existsSync(cfgFile)).toBe(false);

    const noSinkEq = await run(["install", `--exclude-folder=${privDir}`]);
    expect(noSinkEq.code).toBe(2);
    expect(noSinkEq.text).toContain("! --exclude-folder requires --sink: nothing was changed");
    expect(existsSync(cfgFile)).toBe(false);

    const bad = await run(["install", "--sink", "stdout", "--exclude-folder"]);
    expect(bad.code).toBe(2);
    expect(bad.text).toContain("! --exclude-folder needs a folder path: nothing was changed");
    expect(existsSync(cfgFile)).toBe(false);

    const ok = await run(["install", "--sink", "stdout", `--exclude-folder=${privDir}`, "--backfill", "0"]);
    expect(ok.code).toBe(0);
    expect(ok.text).not.toContain("takes options only");
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "stdout")?.exclude_folders).toEqual(["~/priv-install"]);
  });

  it("sink exclude inspects, validates usage, adds, deduplicates via symlink, and rejects bad inputs", async () => {
    const privDir = path.join(home, "private");
    const linkDir = path.join(home, "priv-link");
    const regularFile = path.join(home, "plain.txt");
    mkdirSync(privDir, { recursive: true });
    symlinkSync(privDir, linkDir, linkType);
    writeFileSync(regularFile, "hello");

    writeConfig(
      {
        sinks: [
          { name: "rx", url: "stdout", tier: 1 },
          { name: "other", url: "stdout", tier: 0 },
        ],
        harnesses: {},
      },
      cfgFile,
    );

    const noName = await run(["sink", "exclude"]);
    expect(noName.text).toContain("exclude <name>");

    const unknown = await run(["sink", "exclude", "ghost"]);
    expect(unknown.code).toBe(1);
    expect(unknown.text).toContain("no sink named ghost");

    const emptyList = await run(["sink", "exclude", "rx"]);
    expect(emptyList.code).toBe(0);
    expect(emptyList.text).toContain("no excluded folders for rx");

    for (const badArgs of [
      ["sink", "exclude", "rx", "bogus"],
      ["sink", "exclude", "rx", "add"],
      ["sink", "exclude", "rx", "remove"],
      ["sink", "exclude", "rx", "clear", "extra"],
    ]) {
      const r = await run(badArgs);
      expect(r.code).toBe(2);
      expect(r.text).toContain("usage: sessionpipe sink exclude <name>");
    }

    const rAdd = await run(["sink", "exclude", "rx", "add", privDir, path.join(home, "missing-sub")]);
    expect(rAdd.code).toBe(0);
    expect(rAdd.text).toContain("✓ excluded ~/private");
    expect(rAdd.text).toContain("✓ excluded ~/missing-sub");
    expect(rAdd.text).toContain("! note: ~/missing-sub does not exist yet; excluded anyway");
    expect(rAdd.text).toContain("(requires sessionpipe >= 0.23.0)");
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "other")?.exclude_folders).toBeUndefined();

    const nonEmptyList = await run(["sink", "exclude", "rx"]);
    expect(nonEmptyList.code).toBe(0);
    expect(nonEmptyList.lines).toEqual(["  ~/private", "  ~/missing-sub"]);

    const rDup = await run(["sink", "exclude", "rx", "add", linkDir]);
    expect(rDup.code).toBe(0);
    expect(rDup.text).toContain("· ~/private is already excluded");
    expect(rDup.text).not.toContain("requires sessionpipe");

    const rBadAdd = await run(["sink", "exclude", "rx", "add", regularFile]);
    expect(rBadAdd.code).toBe(2);
    expect(rBadAdd.text).toContain("is a file, not a folder");
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "rx")?.exclude_folders).toEqual([
      "~/private",
      "~/missing-sub",
    ]);
  });

  it("sink exclude remove & clear sweep paused/backed-off cursors before relaxing config and handle lock/race/errors", async () => {
    const privDir = path.join(home, "private");
    const otherPriv = path.join(home, "other-priv");
    const publicDir = path.join(home, "public");
    const linkDir = path.join(home, "priv-symlink");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(otherPriv, { recursive: true });
    mkdirSync(publicDir, { recursive: true });
    symlinkSync(privDir, linkDir, linkType);

    writeConfig(
      {
        sinks: [
          {
            name: "rx",
            url: "stdout",
            tier: 1,
            paused: "backed off",
            exclude_folders: ["~/private", "~/other-priv"],
          },
        ],
        harnesses: {},
      },
      cfgFile,
    );

    const outbox = new Outbox(state);
    const excludedRef = { harness: "claude-code", session: "sess-excluded" };
    const alreadyDoneRef = { harness: "claude-code", session: "sess-already-done" };
    const publicRef = { harness: "claude-code", session: "sess-public" };
    const unknownCwdRef = { harness: "claude-code", session: "sess-unknown" };

    outbox.append(excludedRef, [makeSessionEvent("sess-excluded", privDir)]);
    outbox.append(alreadyDoneRef, [makeSessionEvent("sess-already-done", privDir)]);
    outbox.append(publicRef, [makeSessionEvent("sess-public", publicDir)]);
    outbox.append(unknownCwdRef, [makeSessionEvent("sess-unknown")]);

    const cursors = new Cursors(state, "rx");
    const alreadyEnd = outbox.completeOffset(alreadyDoneRef, 0);
    cursors.write({ [cursors.key(alreadyDoneRef)]: alreadyEnd });

    const rBadRemove = await run(["sink", "exclude", "rx", "remove", "~nobody/dir"]);
    expect(rBadRemove.code).toBe(2);
    expect(rBadRemove.text).toContain("not ~user");
    expect(cursors.read()).toEqual({ [cursors.key(alreadyDoneRef)]: alreadyEnd });

    const rAbsent = await run(["sink", "exclude", "rx", "remove", publicDir]);
    expect(rAbsent.code).toBe(0);
    expect(rAbsent.text).toContain("· ~/public wasn't excluded");
    expect(rAbsent.text).not.toContain("replay");

    const rRemoveOne = await run(["sink", "exclude", "rx", "remove", linkDir]);
    expect(rRemoveOne.code).toBe(0);
    expect(rRemoveOne.text).toContain("✓ removed exclusion ~/private");
    expect(rRemoveOne.text).toContain("sessionpipe replay --sink rx --from-start");
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "rx")?.exclude_folders).toEqual(["~/other-priv"]);

    const sweptCursors = cursors.read();
    expect(sweptCursors[cursors.key(excludedRef)]).toBe(outbox.completeOffset(excludedRef, 0));
    expect(sweptCursors[cursors.key(excludedRef)]).toBeGreaterThan(0);
    expect(sweptCursors[cursors.key(unknownCwdRef)]).toBe(outbox.completeOffset(unknownCwdRef, 0));
    expect(sweptCursors[cursors.key(alreadyDoneRef)]).toBe(alreadyEnd);
    expect(sweptCursors[cursors.key(publicRef)]).toBeUndefined();

    const replayRx = await startReceiver();
    const afterRemove = readConfig(cfgFile);
    const rxCfg = afterRemove.sinks.find((s) => s.name === "rx")!;
    rxCfg.url = replayRx.url;
    delete rxCfg.paused;
    writeConfig(afterRemove, cfgFile);
    const rReplay = await run(["replay", "--sink", "rx"]);
    expect(rReplay.code).toBe(0);
    const deliveredIds = replayRx.requests.flatMap((req) =>
      (JSON.parse(req.body).events as { session: { id: string } }[]).map((e) => e.session.id),
    );
    expect(deliveredIds).toContain("sess-public");
    expect(deliveredIds).not.toContain("sess-excluded");
    expect(deliveredIds).not.toContain("sess-unknown");

    const rClear = await run(["sink", "exclude", "rx", "clear"]);
    expect(rClear.code).toBe(0);
    expect(rClear.text).toContain("✓ removed exclusion ~/other-priv");
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "rx")?.exclude_folders).toBeUndefined();

    const beforePostClearReqs = replayRx.requests.length;
    const rPostClearReplay = await run(["replay", "--sink", "rx"]);
    expect(rPostClearReplay.code).toBe(0);
    expect(replayRx.requests.length).toBe(beforePostClearReqs);

    const rClearAgain = await run(["sink", "exclude", "rx", "clear"]);
    expect(rClearAgain.code).toBe(0);
    expect(rClearAgain.text).toContain("· no excluded folders for rx");

    const rRemoveWhenEmpty = await run(["sink", "exclude", "rx", "remove", publicDir]);
    expect(rRemoveWhenEmpty.code).toBe(0);
    expect(rRemoveWhenEmpty.text).toContain("· ~/public wasn't excluded");

    writeConfig(
      {
        sinks: [{ name: "locked", url: "stdout", tier: 0, exclude_folders: ["~/private"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const held = takeNamedLock(state, "flush");
    expect(held).not.toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const pending = run(["sink", "exclude", "locked", "clear"]);
      await vi.advanceTimersByTimeAsync(10_500);
      const rLocked = await pending;
      expect(rLocked.code).toBe(1);
      expect(rLocked.text).toContain("flush lock is held");
      expect(readConfig(cfgFile).sinks.find((s) => s.name === "locked")?.exclude_folders).toEqual(["~/private"]);
    } finally {
      vi.useRealTimers();
    }

    setTimeout(() => {
      writeConfig({ sinks: [], harnesses: {} }, cfgFile);
      held?.();
    }, 50);
    const rGone = await run(["sink", "exclude", "locked", "clear"]);
    expect(rGone.code).toBe(1);
    expect(rGone.text).toContain("no sink named locked");
  });

  it("sink list, status, and doctor report exclude_folders in JSON and human output", async () => {
    const cfg: Config = {
      sinks: [
        { name: "open", url: "stdout", tier: 1 },
        { name: "one", url: "stdout", tier: 1, exclude_folders: ["~/private"] },
        { name: "two", url: "stdout", tier: 0, paused: "stopped", exclude_folders: ["~/a", "~/b"] },
      ],
      harnesses: {},
    };
    writeConfig(cfg, cfgFile);

    const listPipe = await run(["sink", "list"]);
    expect(listPipe.text).toContain("· excludes ~/private");
    expect(listPipe.text).toContain("· excludes ~/a, ~/b");

    const listTty = await run(["sink", "list"], { tty: true, columns: 100 });
    expect(plain(listTty.text)).toContain("excludes ~/private");

    const listJson = await run(["sink", "list", "--json"]);
    const parsedList = JSON.parse(listJson.text) as { sinks: { name: string; exclude_folders?: string[] }[] };
    expect(parsedList.sinks.find((s) => s.name === "open")?.exclude_folders).toBeUndefined();
    expect(parsedList.sinks.find((s) => s.name === "one")?.exclude_folders).toEqual(["~/private"]);
    expect(parsedList.sinks.find((s) => s.name === "two")?.exclude_folders).toEqual(["~/a", "~/b"]);

    const statusHuman = await run(["status"]);
    expect(statusHuman.text).toContain("1 folder excluded");
    expect(statusHuman.text).toContain("2 folders excluded");

    const statusJson = await run(["status", "--json"]);
    const parsedStatus = JSON.parse(statusJson.text) as { sinks: { name: string; exclude_folders?: string[] }[] };
    expect(parsedStatus.sinks.find((s) => s.name === "open")?.exclude_folders).toBeUndefined();
    expect(parsedStatus.sinks.find((s) => s.name === "one")?.exclude_folders).toEqual(["~/private"]);
    expect(parsedStatus.sinks.find((s) => s.name === "two")?.exclude_folders).toEqual(["~/a", "~/b"]);

    const doctorHuman = await run(["doctor"]);
    expect(doctorHuman.text).toContain("1 folder excluded");
    expect(doctorHuman.text).toContain("2 folders excluded");

    const doctorJson = await run(["doctor", "--json"]);
    const parsedDoctor = JSON.parse(doctorJson.text) as { sinks: { name: string; exclude_folders?: string[] }[] };
    expect(parsedDoctor.sinks.find((s) => s.name === "open")?.exclude_folders).toBeUndefined();
    expect(parsedDoctor.sinks.find((s) => s.name === "one")?.exclude_folders).toEqual(["~/private"]);
    expect(parsedDoctor.sinks.find((s) => s.name === "two")?.exclude_folders).toEqual(["~/a", "~/b"]);
  });

  it("forget suppresses tombstones for excluded and unknown-cwd sinks by default, and sends with --all", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const restricted = await startReceiver();
    const unrestricted = await startReceiver();
    writeConfig(
      {
        sinks: [
          { name: "restricted", url: restricted.url, tier: 1, exclude_folders: ["~/private"] },
          { name: "open", url: unrestricted.url, tier: 1 },
        ],
        harnesses: {},
      },
      cfgFile,
    );

    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "s-priv" }, [makeSessionEvent("s-priv", privDir)]);
    const rPriv = await run(["forget", "claude-code", "s-priv"]);
    expect(rPriv.code).toBe(0);
    expect(rPriv.text).toContain("· restricted: skipped (folder excluded; pass --all to send delete anyway)");
    expect(rPriv.text).toContain("✓ open: asked to delete claude-code:s-priv");
    expect(restricted.requests).toHaveLength(0);
    expect(unrestricted.requests).toHaveLength(1);

    outbox.append({ harness: "claude-code", session: "s-unknown" }, [makeSessionEvent("s-unknown")]);
    const rUnknown = await run(["forget", "claude-code", "s-unknown"]);
    expect(rUnknown.code).toBe(0);
    expect(rUnknown.text).toContain("· restricted: skipped (folder excluded; pass --all to send delete anyway)");
    expect(restricted.requests).toHaveLength(0);
    expect(unrestricted.requests).toHaveLength(2);

    outbox.append({ harness: "claude-code", session: "s-pub" }, [makeSessionEvent("s-pub", pubDir)]);
    const rPub = await run(["forget", "claude-code", "s-pub"]);
    expect(rPub.code).toBe(0);
    expect(rPub.text).toContain("✓ restricted: asked to delete claude-code:s-pub");
    expect(rPub.text).toContain("✓ open: asked to delete claude-code:s-pub");
    expect(restricted.requests).toHaveLength(1);
    expect(unrestricted.requests).toHaveLength(3);

    outbox.append({ harness: "claude-code", session: "s-all" }, [makeSessionEvent("s-all", privDir)]);
    const rAll = await run(["forget", "--all", "claude-code", "s-all"]);
    expect(rAll.code).toBe(0);
    expect(rAll.text).toContain("✓ restricted: asked to delete claude-code:s-all");
    expect(rAll.text).toContain("✓ open: asked to delete claude-code:s-all");
    expect(restricted.requests).toHaveLength(2);
    expect(unrestricted.requests).toHaveLength(4);

    writeAliases(aliasFile(path.join(state, "control")), {
      "claude-code:rx-aliased": { id: "harness-raw", cwd: privDir, at: "2026-01-01T00:00:00Z" },
    });
    const canonicalRef = { harness: "claude-code", session: "rx-aliased" };
    const rawAliasRef = { harness: "claude-code", session: "harness-raw" };
    outbox.append(canonicalRef, [makeSessionEvent("rx-aliased", privDir)]);
    outbox.append(rawAliasRef, [makeSessionEvent("harness-raw", privDir)]);
    const rAliased = await run(["forget", "claude-code", "harness-raw"]);
    expect(rAliased.code).toBe(0);
    expect(rAliased.text).toContain("· restricted: skipped (folder excluded; pass --all to send delete anyway)");
    expect(rAliased.text).toContain("✓ open: asked to delete claude-code:rx-aliased");
    expect(restricted.requests).toHaveLength(2);
    expect(unrestricted.requests).toHaveLength(5);
    const aliasedTombstone = JSON.parse(unrestricted.requests[4]!.body).events[0] as { session: { id: string } };
    expect(aliasedTombstone.session.id).toBe("rx-aliased");
    expect(existsSync(outbox.file(canonicalRef))).toBe(false);
    expect(existsSync(outbox.file(rawAliasRef))).toBe(false);
  });

  it("sink test works on a sink configured with exclude_folders", async () => {
    const rx = await startReceiver();
    writeConfig(
      {
        sinks: [{ name: "rx", url: rx.url, tier: 1, exclude_folders: ["~/private"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const r = await run(["sink", "test", "rx"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("✓ rx: 200 accepted 2 (a heartbeat and its forget)");
    expect(rx.requests).toHaveLength(1);
  });

  it("formatReplayLine formats delivered, thinned, and excluded counts", () => {
    expect(formatReplayLine("rx", 1)).toBe("  rx: 1 event delivered");
    expect(formatReplayLine("rx", 2, 1, 1)).toBe(
      "  rx: 2 events delivered, 1 tool event thinned (--tools all sends every one), 1 event in excluded folders skipped",
    );
    expect(formatReplayLine("rx", 0, 3, 2)).toBe(
      "  rx: 0 events delivered, 3 tool events thinned (--tools all sends every one), 2 events in excluded folders skipped",
    );
  });

  it("replay --from-start reports events skipped in excluded folders", async () => {
    const priv = path.join(home, "priv");
    const pub = path.join(home, "pub");
    const outFile = path.join(home, "out.jsonl");
    mkdirSync(priv, { recursive: true });
    mkdirSync(pub, { recursive: true });
    writeConfig(
      {
        sinks: [{ name: "file", url: `file:${outFile}`, tier: 2, pii: false, exclude_folders: ["~/priv"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "s-priv" }, [
      makeEvent(
        { type: "session.started", harnessEvent: "SessionStart", data: { source: "startup" } },
        { harness: { name: "claude-code" }, session: { id: "s-priv", seq: 0, machine: "m", cwd: "~/priv" } },
      ),
      makeEvent(
        { type: "turn.started", harnessEvent: "UserPromptSubmit", data: {} },
        { harness: { name: "claude-code" }, session: { id: "s-priv", seq: 1, machine: "m", cwd: "~/priv" } },
      ),
    ]);
    outbox.append({ harness: "claude-code", session: "s-pub" }, [
      makeEvent(
        { type: "session.started", harnessEvent: "SessionStart", data: { source: "startup" } },
        { harness: { name: "claude-code" }, session: { id: "s-pub", seq: 0, machine: "m", cwd: "~/pub" } },
      ),
    ]);

    const r = await run(["replay", "--sink", "file", "--from-start"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("file: 1 event delivered, 2 events in excluded folders skipped");
  });

  it("backfill captures pre-redaction origin for secret-pattern directories so restricted sinks keep them excluded", async () => {
    const secretFolderName = `sk-${"this-is-a-long-project-name"}`;
    const secretDir = path.join(home, secretFolderName);
    const pubDir = path.join(home, "public");
    mkdirSync(secretDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const outFile = path.join(home, "restricted.jsonl");
    writeConfig(
      {
        sinks: [
          {
            name: "work",
            url: `file:${outFile}`,
            tier: 2,
            pii: false,
            exclude_folders: [`~/${secretFolderName}`],
          },
        ],
        harnesses: {},
      },
      cfgFile,
    );

    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "bf-preexisting" }, [
      makeSessionEvent("bf-preexisting", secretDir),
    ]);

    vi.spyOn(claudeCode, "backfill").mockReturnValue([
      {
        session: { id: "bf-secret", cwd: secretDir, title: "secret project" },
        started_at: Date.now() - 60_000,
        last_at: Date.now() - 10_000,
      },
      {
        session: { id: "bf-pub", cwd: pubDir, title: "public project" },
        started_at: Date.now() - 60_000,
        last_at: Date.now() - 10_000,
      },
      {
        session: { id: "bf-child", cwd: pubDir, parent_id: "bf-secret", title: "child of secret" },
        started_at: Date.now() - 60_000,
        last_at: Date.now() - 10_000,
      },
      {
        session: { id: "bf-preexisting", cwd: pubDir, title: "had prior outbox" },
        started_at: Date.now() - 60_000,
        last_at: Date.now() - 10_000,
      },
    ]);

    const r = await run(["backfill", "--claude-code", "--days", "7"]);
    expect(r.code).toBe(0);

    const rawOutboxEvent = outbox.readHead({ harness: "claude-code", session: "bf-secret" }, 1)[0];
    expect(rawOutboxEvent?.session.cwd).toContain("[redacted]");
    expect(factsState(state).get("claude-code", "bf-secret").origin).toEqual({
      status: "resolved",
      raw_id: "bf-secret",
      cwd: secretDir,
      real_cwd: realpathSync.native(secretDir),
      confirmed_root: true,
    });
    expect(factsState(state).get("claude-code", "bf-child").origin).toMatchObject({
      status: "resolved",
      parent_id: "bf-secret",
    });

    if (existsSync(outFile)) {
      const fromBackfill = readFileSync(outFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { session: { id: string } }).session.id);
      expect(fromBackfill.every((id) => id === "bf-pub")).toBe(true);
      rmSync(outFile, { force: true });
    }

    const rReplay = await run(["replay", "--sink", "work", "--from-start"]);
    expect(rReplay.code).toBe(0);
    expect(rReplay.text).toContain("work: 1 event delivered, 4 events in excluded folders skipped");
    const delivered = readFileSync(outFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { session: { id: string } }).session.id);
    expect(delivered).toEqual(["bf-pub"]);
  });

  it("refuses policy relaxation when old policy is invalid, outbox is unreadable, orphan parent is unresolved, or session lock is busy", async () => {
    const privDir = path.join(home, "private");
    mkdirSync(privDir, { recursive: true });
    const outbox = new Outbox(state);

    for (const badVal of [["~baduser/x"], {}, false, "", null] as unknown[]) {
      writeConfig(
        {
          sinks: [{ name: "broken", url: "stdout", tier: 0, exclude_folders: badVal as string[] }],
          harnesses: {},
        },
        cfgFile,
      );
      const rClear = await run(["sink", "exclude", "broken", "clear"]);
      expect(rClear.code).toBe(1);
      expect(rClear.text).toContain("existing exclude_folders is invalid");
      expect(rClear.text).toContain("nothing was changed");
      expect(readConfig(cfgFile).sinks[0]?.exclude_folders).toEqual(badVal);
    }

    writeConfig(
      {
        sinks: [{ name: "rx", url: "stdout", tier: 1, exclude_folders: ["~/private"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const orphanRef = { harness: "claude-code", session: "orphan-child" };
    outbox.append(orphanRef, [makeSessionEvent("orphan-child", privDir, "missing-parent")]);
    const rOrphan = await run(["sink", "exclude", "rx", "clear"]);
    expect(rOrphan.code).toBe(1);
    expect(rOrphan.text).toContain("unresolved parent ancestry");
    expect(rOrphan.text).toContain("nothing was changed");
    expect(readConfig(cfgFile).sinks[0]?.exclude_folders).toEqual(["~/private"]);
    outbox.delete(orphanRef);

    const privRef = { harness: "claude-code", session: "busy-or-unreadable" };
    outbox.append(privRef, [makeSessionEvent("busy-or-unreadable", privDir)]);

    const readHeadSpy = vi.spyOn(Outbox.prototype, "readHead").mockImplementationOnce(() => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    const rUnreadHead = await run(["sink", "exclude", "rx", "clear"]);
    expect(rUnreadHead.code).toBe(1);
    expect(rUnreadHead.text).toContain("cannot read");
    expect(rUnreadHead.text).toContain("EACCES");
    expect(readConfig(cfgFile).sinks[0]?.exclude_folders).toEqual(["~/private"]);
    readHeadSpy.mockRestore();

    const completeSpy = vi.spyOn(Outbox.prototype, "completeOffset").mockImplementationOnce(() => {
      throw Object.assign(new Error("denied"), { code: "EIO" });
    });
    const rUnreadComplete = await run(["sink", "exclude", "rx", "clear"]);
    expect(rUnreadComplete.code).toBe(1);
    expect(rUnreadComplete.text).toContain("cannot read");
    expect(rUnreadComplete.text).toContain("EIO");
    expect(readConfig(cfgFile).sinks[0]?.exclude_folders).toEqual(["~/private"]);
    completeSpy.mockRestore();

    const completeNoCodeSpy = vi.spyOn(Outbox.prototype, "completeOffset").mockImplementationOnce(() => {
      throw new Error("no code");
    });
    const rUnreadNoCode = await run(["sink", "exclude", "rx", "clear"]);
    expect(rUnreadNoCode.code).toBe(1);
    expect(rUnreadNoCode.text).toContain("UNKNOWN");
    completeNoCodeSpy.mockRestore();

    const heldSession = takeLock(state, privRef);
    expect(heldSession).not.toBeNull();
    try {
      const rBusy = await run(["sink", "exclude", "rx", "clear"]);
      expect(rBusy.code).toBe(1);
      expect(rBusy.text).toContain("is busy; try again in a moment");
      expect(readConfig(cfgFile).sinks[0]?.exclude_folders).toEqual(["~/private"]);
    } finally {
      heldSession?.();
    }
  });

  it("reloads fresh config under flushLock in forget and replay, and serializes sink exclude add and sink add config writes", async () => {
    const privDir = path.join(home, "private");
    mkdirSync(privDir, { recursive: true });
    const rx = await startReceiver();
    writeConfig(
      {
        sinks: [{ name: "rx", url: rx.url, tier: 1 }],
        harnesses: {},
      },
      cfgFile,
    );
    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "s-race-forget" }, [makeSessionEvent("s-race-forget", privDir)]);

    const heldFlush = takeNamedLock(state, "flush");
    expect(heldFlush).not.toBeNull();
    const pendingForget = run(["forget", "claude-code", "s-race-forget"]);
    setTimeout(() => {
      writeConfig(
        { sinks: [{ name: "rx", url: rx.url, tier: 1, exclude_folders: ["~/private"] }], harnesses: {} },
        cfgFile,
      );
      heldFlush?.();
    }, 60);
    const rForget = await pendingForget;
    expect(rForget.code).toBe(0);
    expect(rForget.text).toContain("· rx: skipped (folder excluded; pass --all to send delete anyway)");
    expect(rx.requests).toHaveLength(0);

    writeConfig({ sinks: [{ name: "rx", url: rx.url, tier: 1 }], harnesses: {} }, cfgFile);
    outbox.append({ harness: "claude-code", session: "s-race-replay" }, [makeSessionEvent("s-race-replay", privDir)]);
    const heldFlush2 = takeNamedLock(state, "flush");
    expect(heldFlush2).not.toBeNull();
    const pendingReplay = run(["replay", "--sink", "rx"]);
    setTimeout(() => {
      writeConfig(
        { sinks: [{ name: "rx", url: rx.url, tier: 1, exclude_folders: ["~/private"] }], harnesses: {} },
        cfgFile,
      );
      heldFlush2?.();
    }, 60);
    const rReplay = await pendingReplay;
    expect(rReplay.code).toBe(0);
    expect(rReplay.text).toContain("rx: 0 events delivered, 1 event in excluded folders skipped");
    expect(rx.requests).toHaveLength(0);

    const otherDir = path.join(home, "other-secret");
    mkdirSync(otherDir, { recursive: true });
    const rxDiscovery = await startReceiver({
      onWellKnown: () => {
        const cur = readConfig(cfgFile);
        const unrelated = cur.sinks.find((s) => s.name === "unrelated");
        if (unrelated) unrelated.exclude_folders = ["~/private"];
        writeConfig(cur, cfgFile);
      },
    });
    writeConfig(
      {
        sinks: [{ name: "unrelated", url: "stdout", tier: 1 }],
        harnesses: {},
      },
      cfgFile,
    );
    const rAdd = await run([
      "sink",
      "add",
      rxDiscovery.url,
      "--name",
      "newrx",
      "--tier",
      "1",
      "--exclude-folder",
      otherDir,
    ]);
    expect(rAdd.code).toBe(0);
    const afterAdd = readConfig(cfgFile);
    expect(afterAdd.sinks.find((s) => s.name === "unrelated")?.exclude_folders).toEqual(["~/private"]);
    expect(afterAdd.sinks.find((s) => s.name === "newrx")?.exclude_folders).toEqual(["~/other-secret"]);

    writeConfig(
      {
        sinks: [{ name: "broken", url: "stdout", tier: 1, exclude_folders: ["~baduser/x"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const rAddBroken = await run(["sink", "exclude", "broken", "add", privDir]);
    expect(rAddBroken.code).toBe(1);
    expect(rAddBroken.text).toContain("existing exclude_folders is invalid");

    const heldCfg = takeNamedLock(state, "config");
    expect(heldCfg).not.toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const pAddLock = run(["sink", "exclude", "broken", "add", privDir]);
      await vi.advanceTimersByTimeAsync(10_500);
      const rAddLock = await pAddLock;
      expect(rAddLock.code).toBe(1);
      expect(rAddLock.text).toContain("config lock is held");
    } finally {
      vi.useRealTimers();
      heldCfg?.();
    }

    const heldFlush3 = takeNamedLock(state, "flush");
    expect(heldFlush3).not.toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const pAddFlush = run(["sink", "exclude", "broken", "add", privDir]);
      await vi.advanceTimersByTimeAsync(10_500);
      const rAddFlush = await pAddFlush;
      expect(rAddFlush.code).toBe(1);
      expect(rAddFlush.text).toContain("flush lock is held");
    } finally {
      vi.useRealTimers();
      heldFlush3?.();
    }

    writeConfig({ sinks: [{ name: "vanish", url: "stdout", tier: 1 }], harnesses: {} }, cfgFile);
    const heldCfg2 = takeNamedLock(state, "config");
    setTimeout(() => {
      writeConfig({ sinks: [], harnesses: {} }, cfgFile);
      heldCfg2?.();
    }, 50);
    const rAddGone = await run(["sink", "exclude", "vanish", "add", privDir]);
    expect(rAddGone.code).toBe(1);
    expect(rAddGone.text).toContain("no sink named vanish");

    const heldCfg3 = takeNamedLock(state, "config");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const pSinkAddCfg = run(["sink", "add", "stdout", "--name", "blocked-cfg"]);
      await vi.advanceTimersByTimeAsync(10_500);
      expect((await pSinkAddCfg).code).toBe(1);
    } finally {
      vi.useRealTimers();
      heldCfg3?.();
    }

    const heldFlush4 = takeNamedLock(state, "flush");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const pSinkAddFlush = run(["sink", "add", "stdout", "--name", "blocked-fl", "--exclude-folder", privDir]);
      await vi.advanceTimersByTimeAsync(10_500);
      expect((await pSinkAddFlush).code).toBe(1);
    } finally {
      vi.useRealTimers();
      heldFlush4?.();
    }

    const rxOverflow = await startReceiver({
      onWellKnown: () => {
        const cur = readConfig(cfgFile);
        const target = cur.sinks.find((s) => s.name === "overflow");
        if (target) {
          target.exclude_folders = Array.from({ length: MAX_EXCLUDE_FOLDERS }, (_, idx) => `~/d-${idx}`);
          writeConfig(cur, cfgFile);
        }
      },
    });
    writeConfig({ sinks: [{ name: "overflow", url: rxOverflow.url, tier: 1 }], harnesses: {} }, cfgFile);
    const rOverflow = await run(["sink", "add", rxOverflow.url, "--name", "overflow", "--exclude-folder", otherDir]);
    expect(rOverflow.code).toBe(2);
    expect(rOverflow.text).toContain(`at most ${MAX_EXCLUDE_FOLDERS} excluded folders`);

    const rxCorruptFresh = await startReceiver({
      onWellKnown: () => {
        const cur = readConfig(cfgFile);
        const target = cur.sinks.find((s) => s.name === "corrupt-fresh");
        if (target) {
          target.exclude_folders = [""];
          writeConfig(cur, cfgFile);
        }
      },
    });
    writeConfig({ sinks: [{ name: "corrupt-fresh", url: rxCorruptFresh.url, tier: 1 }], harnesses: {} }, cfgFile);
    const rCorruptFresh = await run(["sink", "add", rxCorruptFresh.url, "--name", "corrupt-fresh"]);
    expect(rCorruptFresh.code).toBe(2);
    expect(rCorruptFresh.text).toContain("invalid exclude_folders");

    for (const a of ADAPTERS) vi.spyOn(a, "detect").mockReturnValue(false);
    vi.spyOn(claudeControl, "findClaude").mockReturnValue(null);

    const rxConnect = await startReceiver({
      onWellKnown: () => {
        const cur = readConfig(cfgFile);
        const s = cur.sinks.find((x) => x.url === rxConnect.url);
        if (s) s.exclude_folders = ["~/private"];
        writeConfig(cur, cfgFile);
      },
    });
    const pairedReceiver = (url: string) => ({
      url,
      control: `${url}/control`,
      rpId: "127.0.0.1",
      machine: "box",
      token: "tok",
      keys: [],
      paired_at: "2026-01-01T00:00:00Z",
    });
    writeControl({
      name: "box",
      mode: "safe",
      folders: [home],
      receivers: [pairedReceiver(rxConnect.url)],
    });
    writeConfig({ sinks: [{ name: "rx-c", url: rxConnect.url, tier: 1, token: "tok" }], harnesses: {} }, cfgFile);
    const rConnectPreserve = await run(["connect", rxConnect.url, "--tier", "2"]);
    expect(rConnectPreserve.code).toBe(0);
    expect(readConfig(cfgFile).sinks[0]?.exclude_folders).toEqual(["~/private"]);

    const rxConnectGone = await startReceiver({
      onWellKnown: () => {
        writeConfig({ sinks: [], harnesses: {} }, cfgFile);
      },
    });
    writeControl({
      name: "box",
      mode: "safe",
      folders: [home],
      receivers: [pairedReceiver(rxConnectGone.url)],
    });
    writeConfig({ sinks: [{ name: "rx-g", url: rxConnectGone.url, tier: 1, token: "tok" }], harnesses: {} }, cfgFile);
    const rConnectGone = await run(["connect", rxConnectGone.url, "--tier", "2"]);
    expect(rConnectGone.code).toBe(0);
    expect(readConfig(cfgFile).sinks).toEqual([]);

    const heldCfg4: { release: (() => void) | null } = { release: null };
    const rxConnectLocked = await startReceiver({
      onWellKnown: () => {
        heldCfg4.release = takeNamedLock(state, "config");
      },
    });
    writeControl({
      name: "box",
      mode: "safe",
      folders: [home],
      receivers: [pairedReceiver(rxConnectLocked.url)],
    });
    writeConfig({ sinks: [{ name: "rx-l", url: rxConnectLocked.url, tier: 1, token: "tok" }], harnesses: {} }, cfgFile);
    let connectDone = false;
    const pConnectLock = run(["connect", rxConnectLocked.url, "--tier", "2"]).finally(() => {
      connectDone = true;
    });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      while (!connectDone) {
        await vi.advanceTimersByTimeAsync(500);
        await new Promise((r) => setImmediate(r));
      }
      expect((await pConnectLock).code).toBe(1);
    } finally {
      vi.useRealTimers();
      heldCfg4.release?.();
    }
  });

  it("handles malformed exclude_folders across forget, replay, sink exclude, sink list, status, and doctor without rewinding cursors", async () => {
    const pubDir = path.join(home, "public");
    mkdirSync(pubDir, { recursive: true });
    const rx = await startReceiver();
    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "s-pub" }, [makeSessionEvent("s-pub", pubDir)]);

    for (const badVal of [{}, false, "", null] as unknown[]) {
      writeConfig(
        {
          sinks: [{ name: "bad", url: rx.url, tier: 1, exclude_folders: badVal as string[] }],
          harnesses: {},
        },
        cfgFile,
      );
      const rForget = await run(["forget", "claude-code", "s-pub"]);
      expect(rForget.code).toBe(0);
      expect(rForget.text).toContain("· bad: skipped (invalid exclude_folders:");
      expect(rx.requests).toHaveLength(0);
      outbox.append({ harness: "claude-code", session: "s-pub" }, [makeSessionEvent("s-pub", pubDir)]);
    }

    writeConfig(
      {
        sinks: [{ name: "bad", url: rx.url, tier: 1, exclude_folders: ["relative/not-valid"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const cursors = new Cursors(state, "bad");
    const clock = new ToolClock(state, "bad");
    cursors.write({ "claude-code/s-pub": 100 });
    clock.write({ "claude-code/s-pub": 12345 });

    const rReplay = await run(["replay", "--sink", "bad", "--from-start"]);
    expect(rReplay.code).toBe(2);
    expect(rReplay.text).toContain("✗ bad: invalid exclude_folders");
    expect(rReplay.text).toContain("nothing was rewound or sent");
    expect(cursors.read()).toEqual({ "claude-code/s-pub": 100 });
    expect(clock.read()).toEqual({ "claude-code/s-pub": 12345 });
    expect(rx.requests).toHaveLength(0);

    const rInspect = await run(["sink", "exclude", "bad"]);
    expect(rInspect.code).toBe(1);
    expect(rInspect.text).toContain("✗ invalid exclude_folders for bad:");

    const rList = await run(["sink", "list"]);
    expect(rList.text).toContain("INVALID exclude_folders");
    const rListJson = JSON.parse((await run(["sink", "list", "--json"])).text) as {
      sinks: { name: string; exclude_folders_error?: string }[];
    };
    expect(rListJson.sinks[0]?.exclude_folders_error).toContain("must be an absolute path");

    const rStatus = await run(["status"]);
    expect(rStatus.text).toContain("INVALID exclude_folders");
    const rStatusJson = JSON.parse((await run(["status", "--json"])).text) as {
      sinks: { name: string; exclude_folders_error?: string }[];
    };
    expect(rStatusJson.sinks[0]?.exclude_folders_error).toContain("must be an absolute path");

    const rDoctor = await run(["doctor"]);
    expect(rDoctor.text).toContain("INVALID exclude_folders");
    const rDoctorJson = JSON.parse((await run(["doctor", "--json"])).text) as {
      sinks: { name: string; exclude_folders_error?: string }[];
      warnings: string[];
    };
    expect(rDoctorJson.sinks[0]?.exclude_folders_error).toContain("must be an absolute path");
    expect(rDoctorJson.warnings.some((w) => w.includes("invalid exclude_folders"))).toBe(true);
  });

  it("pendingFor ignores excluded sessions, unknown_cwd sessions, and incomplete trailing bytes while counting allowed sessions", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    writeConfig(
      {
        sinks: [
          { name: "work", url: "stdout", tier: 1, exclude_folders: ["~/private"] },
          { name: "all", url: "stdout", tier: 1 },
        ],
        harnesses: {},
      },
      cfgFile,
    );

    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "s-priv" }, [makeSessionEvent("s-priv", privDir)]);
    outbox.append({ harness: "claude-code", session: "s-unknown" }, [makeSessionEvent("s-unknown")]);
    outbox.append({ harness: "claude-code", session: "s-pub" }, [makeSessionEvent("s-pub", pubDir)]);
    mkdirSync(outbox.dir("claude-code"), { recursive: true });
    appendFileSync(outbox.file({ harness: "claude-code", session: "s-partial" }), '{"incomplete":true');

    const statusJson = JSON.parse((await run(["status", "--json"])).text) as {
      sinks: { name: string; pending_sessions: number }[];
    };
    expect(statusJson.sinks.find((s) => s.name === "work")?.pending_sessions).toBe(1);
    expect(statusJson.sinks.find((s) => s.name === "all")?.pending_sessions).toBe(3);
  });

  it("adoptSinkToken picks a distinct non-colliding sink name when another URL already owns the host name", () => {
    writeConfig(
      {
        sinks: [{ name: "rx.example", url: "file:/tmp/out.jsonl", tier: 1, exclude_folders: ["~/private"] }],
        harnesses: {},
      },
      cfgFile,
    );
    expect(adoptSinkToken("https://rx.example", "ss_tok", 2, cfgFile)).toBe("added");
    const sinks = readConfig(cfgFile).sinks;
    expect(sinks).toHaveLength(2);
    expect(sinks[0]?.name).toBe("rx.example");
    expect(sinks[0]?.exclude_folders).toEqual(["~/private"]);
    expect(sinks[1]?.name).toBe("rx.example-2");
    expect(sinks[1]?.url).toBe("https://rx.example");

    writeConfig(
      {
        sinks: [{ name: "rx.example", url: "https://rx.example", tier: 1, exclude_folders: ["~/private"] }],
        harnesses: {},
      },
      cfgFile,
    );
    expect(adoptSinkToken("https://rx.example", "ss_tok2", 2, cfgFile)).toBe("filled");
    const filled = readConfig(cfgFile).sinks;
    expect(filled).toHaveLength(1);
    expect(filled[0]?.token).toBe("ss_tok2");
    expect(filled[0]?.exclude_folders).toEqual(["~/private"]);

    const longHost = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(46)}.example`;
    expect(longHost.length).toBeGreaterThan(160);
    writeConfig(
      {
        sinks: [{ name: longHost, url: "file:/tmp/existing.jsonl", tier: 1 }],
        harnesses: {},
      },
      cfgFile,
    );
    expect(adoptSinkToken(`https://${longHost}`, "ss_long", 2, cfgFile)).toBe("added");
    const longSinks = readConfig(cfgFile).sinks;
    expect(longSinks).toHaveLength(2);
    expect(longSinks[1]?.name.endsWith("-2")).toBe(true);
    expect(longSinks[1]?.name.length).toBeLessThanOrEqual(160);

    const releaseCfg = takeNamedLock(state, "config");
    try {
      expect(() => adoptSinkToken("https://locked.example", "ss_tok", 2, cfgFile, state)).toThrow(
        "config lock is held",
      );
    } finally {
      releaseCfg?.();
    }
  });

  it("blocks malformed/ambiguous/case-colliding sink re-adds and preserves credentials on failed replacement", async () => {
    const privDir = path.join(home, "private");
    mkdirSync(privDir, { recursive: true });
    const rx = await startReceiver();
    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "s-priv" }, [makeSessionEvent("s-priv", privDir)]);

    writeConfig(
      {
        sinks: [{ name: "bad-sink", url: rx.url, tier: 1, exclude_folders: {} as unknown as string[] }],
        harnesses: {},
      },
      cfgFile,
    );
    const rBad = await run(["sink", "add", rx.url, "--name", "bad-sink", "--tier", "1"]);
    expect(rBad.code).toBe(2);
    expect(rBad.text).toContain("invalid exclude_folders");
    expect(readConfig(cfgFile).sinks[0]?.exclude_folders).toEqual({});
    expect((await flush(state, readConfig(cfgFile).sinks, outbox))["bad-sink"]).toBe(0);
    expect(rx.requests.filter((r) => r.method === "POST")).toHaveLength(0);

    writeConfig(
      {
        sinks: [
          { name: "dup", url: rx.url, tier: 1 },
          { name: "dup", url: rx.url, tier: 1, exclude_folders: ["~/private"] },
        ],
        harnesses: {},
      },
      cfgFile,
    );
    const rDup = await run(["sink", "add", rx.url, "--name", "dup", "--tier", "1"]);
    expect(rDup.code).toBe(2);
    expect(rDup.text).toContain("ambiguous duplicate sinks");
    expect(readConfig(cfgFile).sinks).toHaveLength(2);

    if (process.platform === "darwin" || process.platform === "win32") {
      writeConfig(
        {
          sinks: [{ name: "Work", url: rx.url, tier: 1, exclude_folders: ["~/private"] }],
          harnesses: {},
        },
        cfgFile,
      );
      const rCase = await run(["sink", "add", rx.url, "--name", "work", "--tier", "1"]);
      expect(rCase.code).toBe(2);
      expect(rCase.text).toContain("collides with existing sink");
    }

    writeConfig(
      {
        sinks: [{ name: "kc-sink", url: rx.url, tier: 1, token_in: "keychain", exclude_folders: ["~/private"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const rFailReplace = await run([
      "sink",
      "add",
      rx.url,
      "--name",
      "kc-sink",
      "--tier",
      "1",
      "--token",
      "new_tok",
      "--exclude-folder",
      "~baduser/nope",
    ]);
    expect(rFailReplace.code).toBe(2);
    expect(readConfig(cfgFile).sinks[0]?.token_in).toBe("keychain");
  });

  it("enforces global relax barrier, strict enumeration, mixed-ID abort, and drains flush.more on early failure", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const outFile = path.join(home, "delivered.jsonl");
    writeConfig(
      {
        sinks: [{ name: "work", url: `file:${outFile}`, tier: 1, exclude_folders: ["~/private"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "s-a" }, [makeSessionEvent("s-a", privDir)]);
    outbox.append({ harness: "claude-code", session: "s-b" }, [makeSessionEvent("s-b", privDir)]);

    const origComplete = Outbox.prototype.completeOffset;
    let concurrentAppends: Promise<unknown> | null = null;
    vi.spyOn(Outbox.prototype, "completeOffset").mockImplementation(function (this: Outbox, ref, from) {
      const off = origComplete.call(this, ref, from);
      if (ref.session === "s-a" && !concurrentAppends) {
        concurrentAppends = Promise.all([
          runJob(
            {
              harness: "claude-code",
              event: "UserPromptSubmit",
              argv: ["claude-code", "UserPromptSubmit"],
              stdin: JSON.stringify({ session_id: "s-a", cwd: privDir, prompt: "more" }),
              cwd: privDir,
              env: {},
              at: Date.now(),
            },
            { state, drain: false },
          ),
          runJob(
            {
              harness: "claude-code",
              event: "SessionStart",
              argv: ["claude-code", "SessionStart"],
              stdin: JSON.stringify({ session_id: "s-c", cwd: privDir, source: "startup" }),
              cwd: privDir,
              env: {},
              at: Date.now(),
            },
            { state, drain: false },
          ),
        ]);
      }
      return off;
    });

    const rClear = await run(["sink", "exclude", "work", "clear"]);
    expect(rClear.code).toBe(0);
    expect(concurrentAppends).not.toBeNull();
    await concurrentAppends;
    vi.restoreAllMocks();

    const cursorsAfter = new Cursors(state, "work").read();
    expect(cursorsAfter["claude-code/s-a"]).toBeGreaterThan(0);
    expect(cursorsAfter["claude-code/s-b"]).toBeGreaterThan(0);

    outbox.append({ harness: "claude-code", session: "mix_id" }, [
      makeSessionEvent("mix_id", pubDir),
      { ...makeSessionEvent("mix:id", privDir), session: { id: "mix:id", seq: 1, cwd: privDir } },
    ]);
    writeConfig(
      {
        sinks: [{ name: "work", url: `file:${outFile}`, tier: 1, exclude_folders: ["~/private"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const rMixed = await run(["sink", "exclude", "work", "clear"]);
    expect(rMixed.code).toBe(1);
    expect(rMixed.text).toContain("mixed session IDs");
    expect(readConfig(cfgFile).sinks[0]?.exclude_folders).toEqual(["~/private"]);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      outbox.delete({ harness: "claude-code", session: "mix_id" });
      const lockedHarnessDir = outbox.dir("codex");
      outbox.append({ harness: "codex", session: "hidden" }, [makeSessionEvent("hidden", privDir)]);
      chmodSync(lockedHarnessDir, 0o000);
      try {
        const rEacces = await run(["sink", "exclude", "work", "clear"]);
        expect(rEacces.code).toBe(1);
        expect(rEacces.text).toContain("cannot list outbox");
        expect(readConfig(cfgFile).sinks[0]?.exclude_folders).toEqual(["~/private"]);
      } finally {
        chmodSync(lockedHarnessDir, 0o700);
      }
    }

    const moreFile = path.join(state, "locks", "flush.more");
    mkdirSync(path.dirname(moreFile), { recursive: true });
    outbox.append({ harness: "claude-code", session: "s-pub-more" }, [makeSessionEvent("s-pub-more", pubDir)]);
    writeFileSync(moreFile, "");
    const rEarlyErr = await run(["sink", "exclude", "work", "add", "~baduser/x"]);
    expect(rEarlyErr.code).toBe(2);
    expect(existsSync(moreFile)).toBe(false);
    expect(existsSync(outFile)).toBe(true);
  });

  it("serializes sink remove, update, titles, and moveSinkSecrets without clobbering concurrent exclusions", async () => {
    const privDir = path.join(home, "private");
    mkdirSync(privDir, { recursive: true });
    writeConfig(
      {
        sinks: [
          { name: "keep", url: "https://keep.example/v1", tier: 1, token: "ss_keep" },
          { name: "drop", url: "stdout", tier: 0 },
        ],
        harnesses: {},
      },
      cfgFile,
    );

    const releaseCfg = takeNamedLock(state, "config");
    setTimeout(() => {
      const cur = readConfig(cfgFile);
      const keep = cur.sinks.find((s) => s.name === "keep");
      if (keep) keep.exclude_folders = ["~/private"];
      writeConfig(cur, cfgFile);
      releaseCfg?.();
    }, 80);

    const rRemove = await run(["sink", "remove", "drop"]);
    expect(rRemove.code).toBe(0);
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "keep")?.exclude_folders).toEqual(["~/private"]);

    expect((await run(["update", "off"])).code).toBe(0);
    expect(readConfig(cfgFile).update_check).toBe(false);
    expect((await run(["titles", "off"])).code).toBe(0);
    expect(readConfig(cfgFile).remote_titles).toBe(false);

    const store = new Map<string, string>();
    const runner: Runner = (_cmd, a, input) => {
      if (a[0] === "-i") {
        const m = /-a "([^"]*)" .* -w "([^"]*)"/.exec(input ?? "");
        if (m) {
          store.set(m[1] as string, m[2] as string);
          const cur = readConfig(cfgFile);
          const keep = cur.sinks.find((s) => s.name === "keep");
          if (keep) keep.exclude_folders = ["~/private", "~/extra"];
          writeConfig(cur, cfgFile);
        }
        return { status: 0, stdout: "" };
      }
      if (a[0] === "find-generic-password") {
        const acc = a[a.indexOf("-a") + 1] as string;
        return store.has(acc) ? { status: 0, stdout: `${store.get(acc)}\n` } : { status: 44, stdout: "" };
      }
      return { status: 0, stdout: "" };
    };
    const moved = moveSinkSecrets("keychain", { run: runner, file: cfgFile, state });
    expect(moved).toEqual({ moved: ["keep"], kept: [] });
    const afterMove = readConfig(cfgFile).sinks.find((s) => s.name === "keep");
    expect(afterMove?.token_in).toBe("keychain");
    expect(afterMove?.exclude_folders).toEqual(["~/private", "~/extra"]);

    const held = takeNamedLock(state, "config");
    try {
      expect(() => moveSinkSecrets("file", { run: runner, file: cfgFile, state })).toThrow("config lock is held");
    } finally {
      held?.();
    }

    writeConfig(
      { sinks: [{ name: "gone-mid-move", url: "https://gone.example/v1", tier: 1, token: "ss_g" }], harnesses: {} },
      cfgFile,
    );
    const vanishRunner: Runner = (_cmd, a, input) => {
      if (a[0] === "-i") {
        const m = /-a "([^"]*)" .* -w "([^"]*)"/.exec(input ?? "");
        if (m) {
          store.set(m[1] as string, m[2] as string);
          writeConfig({ sinks: [], harnesses: {} }, cfgFile);
        }
        return { status: 0, stdout: "" };
      }
      if (a[0] === "find-generic-password") {
        const acc = a[a.indexOf("-a") + 1] as string;
        return store.has(acc) ? { status: 0, stdout: `${store.get(acc)}\n` } : { status: 44, stdout: "" };
      }
      return { status: 0, stdout: "" };
    };
    expect(moveSinkSecrets("keychain", { run: vanishRunner, file: cfgFile, state })).toEqual({
      moved: ["gone-mid-move"],
      kept: [],
    });
    expect(readConfig(cfgFile).sinks).toEqual([]);
  });

  it("reuses replay's single compiled policy snapshot, blocks colliding forget, handles aliased backfill, rejects foreign CLI paths, and counts pending accurately", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });
    const rx = await startReceiver();

    const outbox = new Outbox(state);
    outbox.append({ harness: "opencode", session: "a_b" }, [makeSessionEvent("a_b", pubDir)]);
    writeConfig(
      {
        sinks: [
          { name: "work", url: rx.url, tier: 1, exclude_folders: ["~/private"] },
          { name: "bad", url: rx.url, tier: 1, exclude_folders: ["relative/bad"] },
        ],
        harnesses: {},
      },
      cfgFile,
    );

    const rForgetCollide = await run(["forget", "opencode", "a:b"]);
    expect(rForgetCollide.code).toBe(1);
    expect(rForgetCollide.text).toContain("belongs to a different session");
    expect(existsSync(outbox.file({ harness: "opencode", session: "a_b" }))).toBe(true);
    expect(rx.requests.filter((r) => r.method === "POST")).toHaveLength(0);

    const foreignInput = process.platform === "win32" ? "/private" : "C:\\private";
    const rForeign = await run(["sink", "exclude", "work", "add", foreignInput]);
    expect(rForeign.code).toBe(2);
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "work")?.exclude_folders).toEqual(["~/private"]);

    outbox.append({ harness: "opencode", session: "s-orphan" }, [
      makeSessionEvent("s-orphan", pubDir, "missing-parent"),
    ]);
    const statusJson = JSON.parse((await run(["status", "--json"])).text) as {
      sinks: { name: string; pending_sessions: number }[];
    };
    expect(statusJson.sinks.find((s) => s.name === "work")?.pending_sessions).toBe(1);
    expect(statusJson.sinks.find((s) => s.name === "bad")?.pending_sessions).toBe(0);

    new Cursors(state, "work").write({ "opencode/a_b": 100 });
    new ToolClock(state, "work").write({ "opencode/a_b": 77 });
    const origCursorWrite = Cursors.prototype.write;
    let brokeAfterRewind = false;
    const cursorSpy = vi.spyOn(Cursors.prototype, "write").mockImplementation(function (this: Cursors, map) {
      origCursorWrite.call(this, map);
      if (!brokeAfterRewind && Object.keys(map).length === 0 && process.platform !== "win32") {
        brokeAfterRewind = true;
        rmSync(privDir, { recursive: true, force: true });
        const loopTarget = path.join(home, "priv-loop");
        symlinkSync(privDir, loopTarget);
        symlinkSync(loopTarget, privDir);
      }
    });
    const rReplay = await run(["replay", "--sink", "work", "--from-start"]);
    cursorSpy.mockRestore();
    if (process.platform !== "win32") {
      rmSync(privDir, { force: true });
      rmSync(path.join(home, "priv-loop"), { force: true });
      mkdirSync(privDir, { recursive: true });
    }
    expect(rReplay.code).toBe(0);
    expect(rReplay.text).toContain("work: 1 event delivered");

    const rawId = "bbbbbbbb-0000-4000-8000-000000000099";
    writeAliases(aliasFile(path.join(state, "control")), {
      "claude-code:cmd-alias": { id: rawId, cwd: pubDir, at: "2026-12-18T00:00:00Z" },
    });
    vi.spyOn(claudeCode, "backfill").mockReturnValue([
      { session: { id: rawId, cwd: pubDir }, started_at: 1000, last_at: 2000, turns: 1 },
    ]);
    const rBackfill = await run(["backfill", "--claude-code"]);
    expect(rBackfill.code).toBe(0);
    expect(existsSync(outbox.file({ harness: "claude-code", session: "cmd-alias" }))).toBe(true);
    expect(existsSync(outbox.file({ harness: "claude-code", session: rawId }))).toBe(false);
    const outFile = path.join(home, "aliased-out.jsonl");
    const deliveredAliased = await flush(
      state,
      [{ name: "al", url: `file:${outFile}`, tier: 1, exclude_folders: ["~/private"] }],
      outbox,
    );
    expect(deliveredAliased.al).toBeGreaterThanOrEqual(1);
    expect(readFileSync(outFile, "utf8")).toContain("cmd-alias");

    const validator = path.resolve(process.cwd(), "scripts/conformance-fixtures.mjs");
    expect(existsSync(validator)).toBe(true);
    const scriptRes = execFileSync(process.execPath, [validator], { encoding: "utf8" });
    expect(scriptRes).toContain("0 failed");
  });

  it("handles relax/config lock timeouts, pre-existing session lock drain, read errors in sweep, and unreadable forget files", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });
    const outbox = new Outbox(state);

    writeConfig(
      { sinks: [{ name: "work", url: "stdout", tier: 1, exclude_folders: ["~/private"] }], harnesses: {} },
      cfgFile,
    );
    outbox.append({ harness: "claude-code", session: "s-pub-clean" }, [makeSessionEvent("s-pub-clean", pubDir)]);
    new Cursors(state, "work").write({
      "claude-code/s-pub-clean": outbox.read({ harness: "claude-code", session: "s-pub-clean" }, 0).offset,
    });
    appendFileSync(outbox.file({ harness: "claude-code", session: "s-pub-clean" }), "corrupt-tail\n");
    const preLock = takeLock(state, { harness: "claude-code", session: "s-inflight" });
    setTimeout(() => preLock?.(), 30);
    expect((await run(["sink", "exclude", "work", "clear"])).code).toBe(0);

    writeConfig(
      { sinks: [{ name: "work", url: "stdout", tier: 1, exclude_folders: ["~/private"] }], harnesses: {} },
      cfgFile,
    );
    new Cursors(state, "work").write({});
    const readSpy = vi.spyOn(Outbox.prototype, "read").mockImplementationOnce(() => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    const rSweepReadErr = await run(["sink", "exclude", "work", "clear"]);
    readSpy.mockRestore();
    expect(rSweepReadErr.code).toBe(1);
    expect(rSweepReadErr.text).toContain("EACCES");

    const relRelax = takeNamedLock(state, "relax");
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const pRelax = run(["sink", "exclude", "work", "clear"]);
      await vi.advanceTimersByTimeAsync(10_500);
      const rRelax = await pRelax;
      expect(rRelax.code).toBe(1);
      expect(rRelax.text).toContain("relax lock is held");

      vi.spyOn(claudeCode, "backfill").mockReturnValue([
        { session: { id: "s-bf-wait", cwd: pubDir }, started_at: 1000, last_at: 2000, turns: 1 },
      ]);
      const pBf = run(["backfill", "--claude-code"]);
      await vi.advanceTimersByTimeAsync(5_500);
      await pBf;
      expect(existsSync(outbox.file({ harness: "claude-code", session: "s-bf-wait" }))).toBe(false);
    } finally {
      vi.useRealTimers();
      relRelax?.();
    }

    const relCfg = takeNamedLock(state, "config");
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      for (const argv of [
        ["sink", "remove", "work"],
        ["update", "off"],
        ["titles", "off"],
      ]) {
        const p = run(argv);
        await vi.advanceTimersByTimeAsync(10_500);
        const r = await p;
        expect(r.code).toBe(1);
        expect(r.text).toContain("config lock is held");
      }
    } finally {
      vi.useRealTimers();
      relCfg?.();
    }

    mkdirSync(path.join(state, "facts", "opencode"), { recursive: true });
    writeFileSync(path.join(state, "facts", "opencode", "bad-facts.json"), "{broken");
    const rForgetFacts = await run(["forget", "opencode", "bad-facts"]);
    expect(rForgetFacts.code).toBe(1);
    expect(rForgetFacts.text).toContain("INVALID_JSON");

    mkdirSync(outbox.file({ harness: "opencode", session: "dir-outbox" }), { recursive: true });
    const rForgetDir = await run(["forget", "opencode", "dir-outbox"]);
    expect(rForgetDir.code).toBe(1);
    expect(rForgetDir.text).toContain("EISDIR");

    factsState(state).save("opencode", "o_c", {
      origin: { status: "resolved", raw_id: "o_c", cwd: pubDir, real_cwd: pubDir },
    });
    const rForgetOriginCollide = await run(["forget", "opencode", "o:c"]);
    expect(rForgetOriginCollide.code).toBe(1);
    expect(rForgetOriginCollide.text).toContain("o_c");

    const rx = await startReceiver();
    writeConfig({ sinks: [{ name: "w", url: rx.url, tier: 1 }], harnesses: {} }, cfgFile);
    writeAliases(aliasFile(path.join(state, "control")), {
      "claude-code:c-raw": { id: "raw-orig", cwd: pubDir, at: "2026-12-18T00:00:00Z" },
    });
    outbox.append({ harness: "claude-code", session: "raw-orig" }, [makeSessionEvent("raw-orig", pubDir)]);
    const rForgetAlias = await run(["forget", "claude-code", "raw-orig"]);
    expect(rForgetAlias.code).toBe(0);
    expect(existsSync(outbox.file({ harness: "claude-code", session: "raw-orig" }))).toBe(false);

    writeAliases(aliasFile(path.join(state, "control")), {
      "claude-code:c-raw2": { id: "raw:col", cwd: pubDir, at: "2026-12-18T00:00:00Z" },
    });
    outbox.append({ harness: "claude-code", session: "raw_col" }, [makeSessionEvent("raw_col", pubDir)]);
    const rForgetAliasCollide = await run(["forget", "claude-code", "raw:col"]);
    expect(rForgetAliasCollide.code).toBe(0);
    expect(existsSync(outbox.file({ harness: "claude-code", session: "raw_col" }))).toBe(true);
  });
});
