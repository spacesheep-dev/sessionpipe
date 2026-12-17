// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { type Config, Cursors, makeEvent, Outbox, readConfig, takeNamedLock, writeConfig } from "@sessionpipe/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatReplayLine, type Io, main } from "../src/cli.js";
import { aliasFile, writeAliases } from "../src/control/aliases.js";
import { plain } from "../src/style.js";

const servers: Server[] = [];

async function startReceiver(opts: { wellKnown?: Record<string, unknown> } = {}) {
  const requests: { method: string; url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "/";
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "GET", url, body });
      if (url === "/.well-known/sessionpipe") {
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

    const rBroad = await run([
      "sink",
      "add",
      "stdout",
      "--name",
      "broad",
      "--exclude-folder",
      "~",
      "--exclude-folder",
      "/",
    ]);
    expect(rBroad.code).toBe(0);
    expect(rBroad.text).toContain("! warning: ~ excludes a very broad subtree");
    expect(rBroad.text).toContain("! warning: / excludes a very broad subtree");
  });

  it("sink add rejects invalid or dangling --exclude-folder with exit 2 before network calls or config writes", async () => {
    const rx = await startReceiver();
    const regularFile = path.join(home, "notes.txt");
    writeFileSync(regularFile, "secret");

    for (const badArgs of [
      ["sink", "add", rx.url, "--exclude-folder"],
      ["sink", "add", rx.url, "--exclude-folder", "--tier", "1"],
      ["sink", "add", rx.url, "--exclude-folder", ""],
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

  it("install accepts --exclude-folder and aborts cleanly when it is invalid", async () => {
    const privDir = path.join(home, "priv-install");
    mkdirSync(privDir, { recursive: true });
    const bad = await run(["install", "--sink", "stdout", "--exclude-folder"]);
    expect(bad.code).toBe(2);
    expect(bad.text).toContain("! --exclude-folder needs a folder path: nothing was changed");
    expect(existsSync(cfgFile)).toBe(false);

    const ok = await run(["install", "--sink", "stdout", "--exclude-folder", privDir, "--backfill", "0"]);
    expect(ok.code).toBe(0);
    expect(ok.text).not.toContain("takes options only");
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "stdout")?.exclude_folders).toEqual(["~/priv-install"]);
  });

  it("sink exclude inspects, validates usage, adds, deduplicates via symlink, and rejects bad inputs", async () => {
    const privDir = path.join(home, "private");
    const linkDir = path.join(home, "priv-link");
    const regularFile = path.join(home, "plain.txt");
    mkdirSync(privDir, { recursive: true });
    symlinkSync(privDir, linkDir);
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
    symlinkSync(privDir, linkDir);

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
    const orphanChildRef = { harness: "claude-code", session: "sess-orphan-child" };

    outbox.append(excludedRef, [makeSessionEvent("sess-excluded", privDir)]);
    outbox.append(alreadyDoneRef, [makeSessionEvent("sess-already-done", privDir)]);
    outbox.append(publicRef, [makeSessionEvent("sess-public", publicDir)]);
    outbox.append(unknownCwdRef, [makeSessionEvent("sess-unknown")]);
    outbox.append(orphanChildRef, [makeSessionEvent("sess-orphan-child", privDir, "missing-parent")]);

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
    expect(sweptCursors[cursors.key(orphanChildRef)]).toBeUndefined();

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

    const rClearAgain = await run(["sink", "exclude", "rx", "clear"]);
    expect(rClearAgain.code).toBe(0);
    expect(rClearAgain.text).toContain("· no excluded folders for rx");

    const rRemoveWhenEmpty = await run(["sink", "exclude", "rx", "remove", publicDir]);
    expect(rRemoveWhenEmpty.code).toBe(0);
    expect(rRemoveWhenEmpty.text).toContain("· ~/public wasn't excluded");

    writeConfig(
      {
        sinks: [{ name: "broken", url: "stdout", tier: 0, exclude_folders: ["~baduser/x"] }],
        harnesses: {},
      },
      cfgFile,
    );
    const rClearInvalid = await run(["sink", "exclude", "broken", "clear"]);
    expect(rClearInvalid.code).toBe(0);
    expect(readConfig(cfgFile).sinks.find((s) => s.name === "broken")?.exclude_folders).toBeUndefined();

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
    outbox.append({ harness: "claude-code", session: "rx-aliased" }, [makeSessionEvent("rx-aliased", privDir)]);
    const rAliased = await run(["forget", "claude-code", "harness-raw"]);
    expect(rAliased.code).toBe(0);
    expect(rAliased.text).toContain("· restricted: skipped (folder excluded; pass --all to send delete anyway)");
    expect(restricted.requests).toHaveLength(2);
    expect(unrestricted.requests).toHaveLength(5);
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
});
