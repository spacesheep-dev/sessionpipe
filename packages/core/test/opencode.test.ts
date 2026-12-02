// SPDX-License-Identifier: Apache-2.0
// The OpenCode adapter: plugin module install/uninstall/status (dual V2/V1),
// V2 + V1 event mapping, SQLite transcript/facts/backfill reading.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OPENCODE_EVENTS,
  OPENCODE_MARKER,
  opencode,
  opencodeConfigDir,
  opencodeDataDir,
  readOpenCodeSession,
  renderOpenCodePlugin,
  splitRef,
  transcriptRef,
} from "../src/adapters/opencode.js";
import type { HookCommand } from "../src/adapters/types.js";
import { sqliteInProcess } from "../src/readers/sqlite.js";

const cmd: HookCommand = (a) => ({
  argv: ["/usr/local/bin/node", "/opt/sessionpipe/dist/hook.js", ...a],
  command: `"/usr/local/bin/node" "/opt/sessionpipe/dist/hook.js" ${a.join(" ")}`,
});
const cmd2: HookCommand = (a) => ({
  argv: ["/new/node", "/new/sessionpipe/dist/hook.js", ...a],
  command: `"/new/node" "/new/sessionpipe/dist/hook.js" ${a.join(" ")}`,
});

const SID = "ses-01JK4ABCD0001";
let home: string;
let env: NodeJS.ProcessEnv;
let pluginPath: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "sp-opencode-"));
  env = {
    HOME: home,
    LOCALAPPDATA: path.join(home, ".local", "share"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
  };
  pluginPath = opencode.configFiles(env)[0] as string;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const hook = (event: string, payload: unknown, e: Record<string, string | undefined> = env, cwd = "/elsewhere") =>
  opencode.fromHook({
    argv: ["opencode", event],
    stdin: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: e,
    cwd,
  });

describe("opencode: where it lives", () => {
  it("resolves config and data directories on POSIX and Windows", () => {
    expect(opencodeConfigDir(env)).toBe(path.join(home, ".config", "opencode"));
    expect(opencodeConfigDir({ OPENCODE_CONFIG_DIR: "/opt/oc" })).toBe("/opt/oc");
    expect(opencodeConfigDir({ HOME: home })).toBe(path.join(home, ".config", "opencode"));
    expect(opencodeConfigDir({})).toBe(path.join(os.homedir(), ".config", "opencode"));
    expect(typeof opencodeConfigDir()).toBe("string");

    expect(opencodeDataDir(env)).toBe(path.join(home, ".local", "share", "opencode"));
    expect(opencodeDataDir({ OPENCODE_DATA: "/data/oc" })).toBe("/data/oc");
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(opencodeDataDir({ HOME: home })).toBe(path.join(home, ".local", "share", "opencode"));
    expect(typeof opencodeDataDir()).toBe("string");

    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(opencodeDataDir({ HOME: home, LOCALAPPDATA: "C:\\Local" })).toBe(path.join("C:\\Local", "opencode"));
    expect(opencodeDataDir({ HOME: home })).toBe(path.join(home, "AppData", "Local", "opencode"));
    vi.restoreAllMocks();

    expect(opencode.detect(env)).toBe(false);
    mkdirSync(opencodeDataDir(env), { recursive: true });
    expect(opencode.detect(env)).toBe(true);
    expect(typeof opencode.detect()).toBe("boolean");
    expect(opencode.configFiles()).toHaveLength(1);
    expect(pluginPath).toBe(path.join(home, ".config", "opencode", "plugins", "sessionpipe.js"));
    expect(opencode.events).toBe(OPENCODE_EVENTS);
  });
});

describe("opencode: plugin install / uninstall / installed", () => {
  it("writes a valid dual V2/V1 ESM plugin, updates on upgrade/lean, and removes it", async () => {
    expect(opencode.installed(cmd, env)[0]).toEqual({ file: pluginPath, state: "missing" });
    const r = opencode.install(cmd, env);
    expect(r[0]).toEqual({ file: pluginPath, changed: true, created: true });
    const src = readFileSync(pluginPath, "utf8");
    expect(src.startsWith(OPENCODE_MARKER)).toBe(true);
    expect(src).toContain("execute.before");
    expect(opencode.install(cmd, env)[0]).toEqual({ file: pluginPath, changed: false });
    expect(opencode.installed(cmd, env)[0]).toEqual({ file: pluginPath, state: "current" });
    expect(opencode.installed(cmd2, env)[0]).toEqual({ file: pluginPath, state: "stale" });

    // Dynamically import the rendered plugin to prove it is valid ESM with V2 setup() and V1 server().
    const mod = (await import(`${pathToFileURL(pluginPath).href}?t=${Date.now()}`)) as {
      default: {
        id: string;
        setup: (ctx: unknown) => Promise<() => void>;
        server: (ctx: unknown) => Promise<Record<string, unknown>>;
      };
    };
    expect(mod.default.id).toBe("sessionpipe");
    expect(typeof mod.default.setup).toBe("function");
    expect(typeof mod.default.server).toBe("function");
    const v1 = await mod.default.server({ directory: "/proj" });
    expect(typeof v1.event).toBe("function");
    expect(typeof v1["tool.execute.before"]).toBe("function");
    expect(typeof v1["tool.execute.after"]).toBe("function");
    expect(src).toContain("WANT_V1");

    // V1 event handler filters out noisy streaming events & non-user message.updated,
    // and send() drops unserializable payloads before spawning.
    const probeFlag = path.join(home, "spawned");
    const probeCmd: HookCommand = (a) => ({
      argv: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(probeFlag)}, "1")`, ...a],
      command: "probe",
    });
    const probePlugin = path.join(home, "probe-plugin.mjs");
    writeFileSync(probePlugin, renderOpenCodePlugin(probeCmd));
    const probeMod = (await import(`${pathToFileURL(probePlugin).href}?t=${Date.now()}`)) as {
      default: { server: (ctx: unknown) => Promise<{ event: (a: { event: unknown }) => Promise<void> }> };
    };
    const probeV1 = await probeMod.default.server({ directory: "/proj" });
    await probeV1.event({ event: { type: "message.part.updated", properties: { delta: "x" } } });
    await probeV1.event({ event: { type: "message.updated", properties: { info: { role: "assistant" } } } });
    const circular: Record<string, unknown> = { type: "session.idle" };
    circular.self = circular;
    await probeV1.event({ event: circular });
    expect(existsSync(probeFlag)).toBe(false);

    // Lean install removes tool.execute.before.
    expect(opencode.install(cmd, env, { lean: true })[0]).toEqual({ file: pluginPath, changed: true, created: false });
    expect(readFileSync(pluginPath, "utf8")).not.toContain("execute.before");
    expect(opencode.installed(cmd, env, { lean: true })[0]?.state).toBe("current");
    expect(opencode.installed(cmd, env)[0]?.state).toBe("stale");
    expect(renderOpenCodePlugin(cmd)).toContain("execute.before");

    // Uninstall removes our managed plugin.
    expect(opencode.uninstall(env)[0]).toEqual({ file: pluginPath, changed: true, note: "removed" });
    expect(existsSync(pluginPath)).toBe(false);
    expect(opencode.uninstall(env)[0]).toEqual({ file: pluginPath, changed: false });
  });

  it("never overwrites or deletes a user-authored plugin file without our marker", () => {
    mkdirSync(path.dirname(pluginPath), { recursive: true });
    writeFileSync(pluginPath, "// user custom plugin\nexport default {};\n");
    expect(opencode.install(cmd, env)[0]?.skipped).toBe(true);
    expect(opencode.uninstall(env)[0]?.skipped).toBe(true);
    expect(opencode.installed(cmd, env)[0]?.state).toBe("inactive");
    expect(readFileSync(pluginPath, "utf8")).toBe("// user custom plugin\nexport default {};\n");
  });

  it.skipIf(process.platform === "win32")("refuses to write or remove when the plugin path is a symlink", () => {
    mkdirSync(path.dirname(pluginPath), { recursive: true });
    const target = path.join(home, "outside.js");
    writeFileSync(target, `${OPENCODE_MARKER}\n// decoy\n`);
    symlinkSync(target, pluginPath);
    expect(opencode.install(cmd, env)[0]).toMatchObject({ file: pluginPath, changed: false, skipped: true });
    expect(opencode.uninstall(env)[0]).toMatchObject({ file: pluginPath, changed: false, skipped: true });
    expect(opencode.installed(cmd, env)[0]?.state).toBe("inactive");
    expect(readFileSync(target, "utf8")).toBe(`${OPENCODE_MARKER}\n// decoy\n`);

    // Dangling symlink is also rejected without creating the target.
    rmSync(pluginPath);
    const missing = path.join(home, "dangling-target.js");
    symlinkSync(missing, pluginPath);
    expect(opencode.install(cmd, env)[0]).toMatchObject({ file: pluginPath, changed: false, skipped: true });
    expect(existsSync(missing)).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports skipped when the plugin directory refuses delete",
    () => {
      opencode.install(cmd, env);
      const dir = path.dirname(pluginPath);
      chmodSync(dir, 0o500);
      try {
        const r = opencode.uninstall(env)[0];
        expect(r?.skipped).toBe(true);
        expect(r?.note).toMatch(/can't remove it/);
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  it("uses process.env defaults when env is omitted", () => {
    const was = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = path.join(home, "own-oc");
    try {
      expect(opencode.install(cmd)[0]?.created).toBe(true);
      expect(opencode.installed(cmd)[0]?.state).toBe("current");
      expect(opencode.uninstall()[0]?.changed).toBe(true);
    } finally {
      if (was === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = was;
    }
  });
});

describe("opencode: fromHook", () => {
  it("maps V2 durable/ephemeral events, hook callbacks, and V1 bus events", () => {
    const created = hook("session.created", {
      type: "session.created",
      directory: "/proj",
      data: {
        sessionID: SID,
        title: "Build adapters",
        model: { providerID: "anthropic", id: "claude-sonnet-5-5" },
        version: "2.0.0",
      },
    });
    expect(created?.session).toEqual({
      id: SID,
      cwd: "/proj",
      model: "claude-sonnet-5-5",
      title: "Build adapters",
      title_source: "harness",
    });
    expect(created?.events).toEqual([
      { type: "session.started", data: { source: "startup" }, harnessEvent: "session.created" },
    ]);
    expect(created?.hints?.version).toBe("2.0.0");
    expect(created?.transcript).toBe(transcriptRef(path.join(home, ".local", "share", "opencode", "opencode.db"), SID));

    // Forked session (also testing V1 properties.info fallback).
    const forked = hook("session.created", {
      type: "session.created",
      properties: { info: { id: SID, parentID: "ses-parent", title: "Fork", version: "1.18.29" } },
      directory: "/proj",
    });
    expect(forked?.session.parent_id).toBe("ses-parent");
    expect(forked?.events[0]?.data).toEqual({ source: "fork" });
    expect(forked?.hints?.version).toBe("1.18.29");

    // V2 session.prompt
    const pr = hook("session.prompt", { sessionID: SID, messageID: "m1", prompt: "Fix it", directory: "/proj" });
    expect(pr?.events[0]?.data).toEqual({ turn_id: "m1", prompt_chars: 6 });
    expect(pr?.hints?.prompt).toBe("Fix it");
    expect(hook("session.prompt", { sessionID: SID })?.events[0]?.data).toEqual({});

    // V1 message.updated (user vs assistant vs no content)
    const mu = hook("message.updated", {
      properties: { sessionID: SID, message: { id: "m2", role: "user", content: "Hello" } },
    });
    expect(mu?.events[0]?.data).toEqual({ turn_id: "m2", prompt_chars: 5 });
    expect(mu?.hints?.prompt).toBe("Hello");
    expect(
      hook("message.updated", { properties: { sessionID: SID, info: { role: "user" }, messageID: "m3" } })?.events[0]
        ?.data,
    ).toEqual({ turn_id: "m3" });
    expect(
      hook("message.updated", { properties: { sessionID: SID, message: { id: "m4", role: "assistant" } } })?.events,
    ).toEqual([]);

    // Tool hooks
    expect(
      hook("tool.execute.before", { sessionID: SID, callID: "c1", tool: "bash", args: { cmd: "ls" } })?.events[0]?.data,
    ).toEqual({ tool: "bash", call_id: "c1", input: { cmd: "ls" } });
    expect(hook("tool.execute.before", { sessionID: SID })?.events).toEqual([]);

    expect(
      hook("tool.execute.after", { sessionID: SID, callID: "c1", tool: "bash", status: "completed", output: "ok" })
        ?.events[0]?.data,
    ).toEqual({ tool: "bash", call_id: "c1", ok: true, output: "ok" });
    expect(
      hook("tool.execute.after", {
        sessionID: SID,
        callID: "c2",
        tool: "bash",
        status: "error",
        error: { message: "boom" },
      })?.events[0]?.data,
    ).toEqual({ tool: "bash", call_id: "c2", ok: false, error: "boom" });
    expect(
      hook("tool.execute.after", { sessionID: SID, tool: "bash", error: { type: "Timeout" } })?.events[0]?.data,
    ).toEqual({ tool: "bash", ok: false, error: "Timeout" });
    expect(hook("tool.execute.after", { sessionID: SID, tool: "bash", error: "exit 1" })?.events[0]?.data).toEqual({
      tool: "bash",
      ok: false,
      error: "exit 1",
    });
    expect(hook("tool.execute.after", { sessionID: SID, tool: "bash", error: {} })?.events[0]?.data).toEqual({
      tool: "bash",
      ok: true,
    });
    expect(hook("tool.execute.after", { sessionID: SID })?.events).toEqual([]);

    // Permissions (V2 + V1 shapes)
    expect(
      hook("permission.asked", { data: { id: "per_1", sessionID: SID, action: "bash", message: "Run?" } })?.events[0]
        ?.data,
    ).toEqual({ attention_id: "per_1", kind: "permission", tool: "bash", message: "Run?" });
    expect(
      hook("permission.asked", { properties: { sessionID: SID, permission: { id: "per_v1", type: "edit" } } })
        ?.events[0]?.data,
    ).toEqual({ attention_id: "per_v1", kind: "permission", tool: "edit" });
    expect(hook("permission.asked", { data: { sessionID: SID } })?.events[0]?.data).toMatchObject({
      kind: "permission",
    });

    expect(
      hook("permission.replied", { data: { sessionID: SID, requestID: "per_1", reply: "once" } })?.events[0]?.data,
    ).toEqual({ attention_id: "per_1", how: "answered" });
    expect(
      hook("permission.replied", { data: { sessionID: SID, id: "per_2", reply: "reject" } })?.events[0]?.data,
    ).toEqual({ attention_id: "per_2", how: "cancelled" });
    expect(hook("permission.replied", { data: { sessionID: SID } })?.events).toEqual([]);

    // Turn ends & compaction & delete
    expect(hook("session.execution.succeeded", { data: { sessionID: SID } })?.events[0]?.data).toEqual({
      reason: "stop",
    });
    expect(hook("session.idle", { sessionID: SID })?.events[0]?.data).toEqual({ reason: "stop" });
    expect(hook("session.execution.interrupted", { data: { sessionID: SID } })?.events[0]?.data).toEqual({
      reason: "interrupt",
    });
    expect(
      hook("session.execution.failed", { data: { sessionID: SID, error: { type: "rate_limit" } } })?.events[0]?.data,
    ).toEqual({ reason: "error", error: "rate_limit" });
    expect(hook("session.error", { data: { sessionID: SID, error: { name: "ApiError" } } })?.events[0]?.data).toEqual({
      reason: "error",
      error: "ApiError",
    });
    expect(hook("session.error", { data: { sessionID: SID, error: "bad" } })?.events[0]?.data).toEqual({
      reason: "error",
      error: "bad",
    });
    expect(hook("session.error", { data: { sessionID: SID, error: {} } })?.events[0]?.data).toEqual({
      reason: "error",
    });
    expect(hook("session.compaction.started", { data: { sessionID: SID, reason: "manual" } })?.events[0]?.data).toEqual(
      { trigger: "manual" },
    );
    expect(hook("session.compacted", { data: { sessionID: SID } })?.events[0]?.data).toEqual({ trigger: "auto" });
    expect(hook("session.deleted", { data: { sessionID: SID } })?.events[0]?.data).toEqual({ reason: "exit" });
  });

  it("handles invalid payloads, unknown events, and cwd/model fallbacks", () => {
    expect(hook("session.idle", "")).toBeNull();
    expect(hook("session.idle", "not json")).toBeNull();
    expect(hook("session.idle", "null")).toBeNull();
    expect(hook("session.idle", { sessionID: "bad id" })).toBeNull();
    expect(hook("session.idle", { sessionID: "." })).toBeNull();
    expect(hook("session.idle", { sessionID: ".." })).toBeNull();
    expect(hook("unknown.event", { sessionID: SID })).toBeNull();
    expect(
      opencode.fromHook({ argv: ["opencode"], stdin: JSON.stringify({ sessionID: SID }), env, cwd: "/" }),
    ).toBeNull();

    const r = hook("session.idle", { data: { sessionID: SID, location: { directory: "/loc" }, model: "gpt-5" } });
    expect(r?.session).toEqual({ id: SID, cwd: "/loc", model: "gpt-5" });
    const r2 = hook("session.idle", { data: { sessionID: SID } }, env, "/fallback");
    expect(r2?.session.cwd).toBe("/fallback");
  });
});

const sqlite3Cli = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
})();

function execSql(file: string, stmts: string[]): boolean {
  if (sqliteInProcess()) {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (p: string) => { exec(s: string): void; close(): void };
    };
    const db = new DatabaseSync(file);
    db.exec("BEGIN");
    for (const s of stmts) db.exec(s);
    db.exec("COMMIT");
    db.close();
    return true;
  }
  if (!sqlite3Cli) return false;
  execFileSync("sqlite3", [file], {
    input: `BEGIN;\n${stmts.map((s) => `${s};`).join("\n")}\nCOMMIT;\n`,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 30_000,
  });
  return true;
}

const canMakeDb = sqliteInProcess() || sqlite3Cli;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

describe("opencode: SQLite transcript reader, facts, and backfill", () => {
  it("splits and validates <db>#<session> refs", () => {
    expect(splitRef(undefined)).toBeNull();
    expect(splitRef("nohash")).toBeNull();
    expect(splitRef("#onlyid")).toBeNull();
    expect(splitRef("/a/b#bad id")).toBeNull();
    expect(splitRef("/a/b#.")).toBeNull();
    expect(splitRef("/a/b#..")).toBeNull();
    expect(splitRef("/a/b#ses-1")).toEqual({ db: "/a/b", session: "ses-1" });
    expect(opencode.readTranscript("nohash", 4)).toEqual({ turns: [], line: 4 });
    expect(readOpenCodeSession("/missing.db", "bad id", 2)).toEqual({ turns: [], line: 2 });
    expect(readOpenCodeSession(path.join(home, "missing.db"), SID, 2)).toEqual({ turns: [], line: 2 });
  });

  describe.runIf(canMakeDb)("against a real SQLite database", () => {
    it("reads sessions, messages, parts, facts, and backfill from opencode.db", () => {
      const dbDir = opencodeDataDir(env);
      mkdirSync(dbDir, { recursive: true });
      const dbFile = path.join(dbDir, "opencode.db");
      const now = Date.now();
      const longTitle = "word ".repeat(25).trim();
      const modelJson = JSON.stringify({ id: "claude-sonnet-5-5", providerID: "anthropic" });
      expect(
        execSql(dbFile, [
          `CREATE TABLE session_v2 (
            id TEXT PRIMARY KEY,
            parent_id TEXT,
            directory TEXT NOT NULL,
            title TEXT,
            version TEXT NOT NULL,
            model TEXT,
            time_created INTEGER NOT NULL,
            time_updated INTEGER NOT NULL,
            time_archived INTEGER
          )`,
          `CREATE TABLE session_message (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            type TEXT NOT NULL,
            seq INTEGER NOT NULL,
            time_created INTEGER NOT NULL,
            data TEXT NOT NULL
          )`,
          `CREATE TABLE session_part (
            message_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            type TEXT NOT NULL,
            data TEXT NOT NULL
          )`,
          `INSERT INTO session_v2 VALUES (${lit(SID)}, 'ses-parent', '/Users/dev/proj', ${lit(longTitle)}, '2.0.1', ${lit(modelJson)}, ${now - 5000}, ${now}, NULL)`,
          `INSERT INTO session_v2 VALUES ('ses-archived', NULL, '/p', 'Arch', '2.0.1', NULL, ${now}, ${now}, ${now})`,
          `INSERT INTO session_v2 VALUES ('bad id', NULL, '/p', 'Bad', '2.0.1', NULL, ${now}, ${now}, NULL)`,
          `INSERT INTO session_v2 VALUES ('ses-zero', NULL, 'relative/path', 'Short', 'not-a-ver', 'not-json', 0, ${now}, NULL)`,
          `INSERT INTO session_v2 VALUES ('ses-empty', NULL, 'relative', NULL, 'not-a-ver', '[]', 0, 0, NULL)`,
          `INSERT INTO session_v2 VALUES ('ses-blank-model', NULL, 'relative', '', 'not-a-ver', '', 0, 0, NULL)`,
          // Messages + parts (covering parts joining, data.text fallback, data.content fallback, system skipped, empty skipped, bad json, non-numeric seq).
          `INSERT INTO session_message VALUES ('m1', ${lit(SID)}, 'user', 0, ${now - 4000}, ${lit(JSON.stringify({ text: "First prompt" }))})`,
          `INSERT INTO session_message VALUES ('m2', ${lit(SID)}, 'assistant', 1, ${now - 3000}, '{}')`,
          `INSERT INTO session_part VALUES ('m2', ${lit(SID)}, 0, 'text', ${lit(JSON.stringify({ text: "Part one" }))})`,
          `INSERT INTO session_part VALUES ('m2', ${lit(SID)}, 1, 'text', ${lit(JSON.stringify({ text: "Part two" }))})`,
          `INSERT INTO session_part VALUES ('m2', ${lit(SID)}, 2, 'text', ${lit(JSON.stringify({ text: "   " }))})`,
          `INSERT INTO session_message VALUES ('m3', ${lit(SID)}, 'system', 2, ${now - 2500}, ${lit(JSON.stringify({ text: "skip system" }))})`,
          `INSERT INTO session_message VALUES ('m4', ${lit(SID)}, 'user', 3, 0, ${lit(JSON.stringify({ content: "Second prompt" }))})`,
          `INSERT INTO session_message VALUES ('m5', ${lit(SID)}, 'assistant', 4, ${now - 1000}, 'not-json')`,
          `INSERT INTO session_message VALUES ('m6', ${lit(SID)}, 'assistant', 5, ${now - 500}, ${lit(JSON.stringify({ text: "Second reply" }))})`,
          // Non-numeric seq must be skipped without poisoning cursor to NaN.
          `INSERT INTO session_message VALUES ('m-bad-seq', ${lit(SID)}, 'user', 'bogus', ${now}, ${lit(JSON.stringify({ text: "bad seq" }))})`,
          // Session with ONLY non-numeric seq rows returns empty without moving cursor.
          `INSERT INTO session_message VALUES ('only-bad', 'ses-bad-seq', 'user', 'nan-val', ${now}, ${lit(JSON.stringify({ text: "ignored" }))})`,
        ]),
      ).toBe(true);

      const ref = transcriptRef(dbFile, SID);
      const read = opencode.readTranscript(ref, 0);
      expect(read.turns).toHaveLength(2);
      expect(read.turns[0]).toMatchObject({ user: "First prompt", assistant: "Part one\nPart two", endLine: 1 });
      expect(read.turns[1]).toMatchObject({ user: "Second prompt", assistant: "Second reply", endLine: 5 });
      expect(read.line).toBe(6);
      expect(readOpenCodeSession(dbFile, "ses-bad-seq", 2)).toEqual({ turns: [], line: 2 });

      // Incremental read from seq 3 only sees turn 2 and bounds parts to [3, 5].
      const inc = opencode.readTranscript(ref, 3);
      expect(inc.turns).toHaveLength(1);
      expect(inc.turns[0]?.user).toBe("Second prompt");
      expect(inc.line).toBe(6);

      // Facts from SQLite + hints fallback.
      const facts = opencode.facts({ id: SID }, ref, { version: "1.9.0" }, {} as never, env);
      expect(facts.cwd).toBe("/Users/dev/proj");
      expect(facts.title_source).toBe("harness");
      expect(facts.title?.endsWith("…")).toBe(true);
      expect(facts.parent_id).toBe("ses-parent");
      expect(facts.model).toBe("claude-sonnet-5-5");
      expect(facts.harness_version).toBe("2.0.1");
      expect(facts.started_at).toBe(now - 5000);
      expect(facts.last_at).toBe(now);

      expect(opencode.facts({ id: "bad id" }, undefined, {}, {} as never, env)).toEqual({});
      expect(opencode.facts({ id: "ses-missing" }, undefined, {}, {} as never, env)).toEqual({});
      expect(opencode.facts({ id: "ses-zero" }, undefined, {}, {} as never, env)).toEqual({
        title: "Short",
        title_source: "harness",
        last_at: now,
      });
      expect(opencode.facts({ id: "ses-empty" }, undefined, {}, {} as never, env)).toEqual({});
      expect(opencode.facts({ id: "ses-blank-model" }, undefined, {}, {} as never, env)).toEqual({});

      // A DB without session_part table still reads messages via data.text fallback.
      const noPartsDb = path.join(home, "no-parts.db");
      expect(
        execSql(noPartsDb, [
          "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
          `INSERT INTO session_message VALUES ('u1', ${lit(SID)}, 'user', 0, ${now}, '{"text":"hi"}')`,
          `INSERT INTO session_message VALUES ('a1', ${lit(SID)}, 'assistant', 1, ${now}, '{"text":"yo"}')`,
        ]),
      ).toBe(true);
      expect(readOpenCodeSession(noPartsDb, SID, 0).turns[0]).toMatchObject({ user: "hi", assistant: "yo" });

      // Backfill returns SID only (archived, invalid id, and zero started_at filtered out).
      const rows = opencode.backfill(now - 60_000, env);
      expect(rows.map((r) => r.session.id)).toEqual([SID]);
      expect(rows[0]?.transcript).toBe(ref);
      expect(opencode.backfill(0, { OPENCODE_DATA: path.join(home, "no-db") })).toEqual([]);
      expect(Array.isArray(opencode.backfill(Date.now() + 60_000))).toBe(true);
    });
  });
});
