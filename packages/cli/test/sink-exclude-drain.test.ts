// SPDX-License-Identifier: Apache-2.0
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  Cursors,
  DEFAULT_CONFIG,
  type Event,
  makeEvent,
  Outbox,
  readConfig,
  type SinkConfig,
  takeNamedLock,
  writeConfig,
} from "@sessionpipe/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aliasFile, writeAliases } from "../src/control/aliases.js";
import { ControlDaemon } from "../src/control/daemon.js";
import { ToolClock } from "../src/fold.js";
import {
  acquireSessionLock,
  compileSinkPolicies,
  drain,
  factsState,
  flush,
  runJob,
  trySessionLock,
  waitRelaxBarrier,
} from "../src/run.js";
import { refreshSinks, WELL_KNOWN_MAX_AGE_MS } from "../src/wellknown.js";

const linkType = process.platform === "win32" ? "junction" : "dir";

function mkEvent(
  harness: string,
  session: string,
  seq: number,
  type: string,
  extra: { cwd?: string; parent_id?: string; data?: Record<string, unknown> } = {},
): Event {
  return makeEvent(
    { type, harnessEvent: type, data: extra.data ?? (type === "session.started" ? { source: "startup" } : {}) },
    {
      harness: { name: harness },
      session: {
        id: session,
        seq,
        machine: "test-host",
        ...(extra.cwd !== undefined ? { cwd: extra.cwd } : {}),
        ...(extra.parent_id !== undefined ? { parent_id: extra.parent_id } : {}),
      },
      now: Date.parse("2026-11-15T12:00:00.000Z") + seq * 1000,
    },
  );
}

function readJsonl(file: string): Event[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Event);
}

describe("sink folder exclusion in runJob and flush", () => {
  let root: string;
  let home: string;
  let state: string;
  let cfgFile: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sp-ex-")));
    home = path.join(root, "home");
    state = path.join(root, "state");
    cfgFile = path.join(root, "config.json");
    mkdirSync(home, { recursive: true });
    mkdirSync(state, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SESSIONPIPE_CONFIG", cfgFile);
    vi.stubEnv("SESSIONPIPE_STATE", state);
    vi.stubEnv("OPENCODE_DATA", path.join(root, "opencode-empty"));
    writeConfig({ ...DEFAULT_CONFIG, sinks: [] }, cfgFile);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const fileSink = (name: string, extra: Partial<SinkConfig> = {}): { cfg: SinkConfig; file: string } => {
    const file = path.join(root, `${name}.jsonl`);
    return { cfg: { name, url: `file:${file}`, tier: 2, pii: false, ...extra }, file };
  };

  it("captures immutable origin once and ignores later hooks that report a different cwd", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    await runJob(
      {
        harness: "codex",
        event: "SessionStart",
        argv: ["codex", "SessionStart"],
        stdin: JSON.stringify({
          session_id: "imm-1",
          cwd: privDir,
          hook_event_name: "SessionStart",
          source: "startup",
        }),
        cwd: privDir,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );

    const firstOrigin = factsState(state).get("codex", "imm-1").origin;
    expect(firstOrigin).toEqual({
      status: "resolved",
      raw_id: "imm-1",
      cwd: privDir,
      real_cwd: realpathSync.native(privDir),
      confirmed_root: true,
    });

    await runJob(
      {
        harness: "codex",
        event: "UserPromptSubmit",
        argv: ["codex", "UserPromptSubmit"],
        stdin: JSON.stringify({ session_id: "imm-1", cwd: pubDir, hook_event_name: "UserPromptSubmit", prompt: "hi" }),
        cwd: pubDir,
        env: {},
        at: Date.now() + 1000,
      },
      { state, drain: false },
    );

    expect(factsState(state).get("codex", "imm-1").origin).toEqual(firstOrigin);

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    const delivered = await flush(state, [work.cfg], new Outbox(state));
    expect(delivered.work).toBe(0);
    expect(readJsonl(work.file)).toEqual([]);
  });

  it("freezes real_cwd at capture time so retargeting a symlink later cannot leak an excluded session", async () => {
    const privDir = path.join(home, "private", "secret");
    const pubDir = path.join(home, "public");
    const link = path.join(home, "active-link");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });
    symlinkSync(privDir, link, linkType);

    await runJob(
      {
        harness: "codex",
        event: "SessionStart",
        argv: ["codex", "SessionStart"],
        stdin: JSON.stringify({ session_id: "sym-1", cwd: link, hook_event_name: "SessionStart", source: "startup" }),
        cwd: link,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );

    unlinkSync(link);
    symlinkSync(pubDir, link, linkType);

    const all = fileSink("all");
    const work = fileSink("work", { exclude_folders: ["~/private"] });
    const delivered = await flush(state, [all.cfg, work.cfg], new Outbox(state));
    expect(delivered.all).toBe(1);
    expect(delivered.work).toBe(0);
    expect(readJsonl(work.file)).toEqual([]);
  });

  it("handles non-path cwd, missing cwd, and symlink loops during origin capture without crashing", async () => {
    await runJob(
      {
        harness: "codex",
        event: "SessionStart",
        argv: ["codex", "SessionStart"],
        stdin: JSON.stringify({ session_id: "rel-1", cwd: "relative/dir", hook_event_name: "SessionStart" }),
        cwd: "relative/dir",
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );
    expect(factsState(state).get("codex", "rel-1").origin).toEqual({
      status: "failed",
      raw_id: "rel-1",
      cwd: "relative/dir",
      reason: "invalid_cwd",
      confirmed_root: true,
    });

    await runJob(
      {
        harness: "codex",
        event: "SessionStart",
        argv: ["codex", "SessionStart"],
        stdin: JSON.stringify({ session_id: "empty-1", cwd: "", hook_event_name: "SessionStart" }),
        cwd: "",
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );
    expect(factsState(state).get("codex", "empty-1").origin).toEqual({
      status: "unknown",
      raw_id: "empty-1",
      confirmed_root: true,
    });

    const loopA = path.join(home, "loop-a");
    const loopB = path.join(home, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    await runJob(
      {
        harness: "codex",
        event: "SessionStart",
        argv: ["codex", "SessionStart"],
        stdin: JSON.stringify({ session_id: "loop-1", cwd: loopA, hook_event_name: "SessionStart" }),
        cwd: loopA,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );
    expect(factsState(state).get("codex", "loop-1").origin).toMatchObject({
      status: "failed",
      raw_id: "loop-1",
      cwd: loopA,
      confirmed_root: true,
    });

    const pubDir = path.join(home, "open");
    mkdirSync(pubDir, { recursive: true });
    for (const sid of ["rel-1", "empty-1", "loop-1"]) {
      await runJob(
        {
          harness: "codex",
          event: "UserPromptSubmit",
          argv: ["codex", "UserPromptSubmit"],
          stdin: JSON.stringify({ session_id: sid, cwd: pubDir, hook_event_name: "UserPromptSubmit", prompt: "hi" }),
          cwd: pubDir,
          env: {},
          at: Date.now() + 1000,
        },
        { state, drain: false },
      );
    }

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    const delivered = await flush(state, [work.cfg], new Outbox(state));
    expect(delivered.work).toBe(0);
    expect(readJsonl(work.file)).toEqual([]);
  });

  it("preserves OpenCode hook-only parent_id without SQLite and routes subagent with its parent", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "oc-parent", directory: privDir }),
        cwd: privDir,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );

    const childStart = await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "oc-child", parentID: "oc-parent", directory: pubDir }),
        cwd: pubDir,
        env: {},
        at: Date.now() + 100,
      },
      { state, drain: false },
    );

    expect(childStart.events[0]?.session.parent_id).toBe("oc-parent");
    expect(factsState(state).get("opencode", "oc-child").origin).toEqual({
      status: "resolved",
      raw_id: "oc-child",
      cwd: pubDir,
      real_cwd: realpathSync.native(pubDir),
      parent_id: "oc-parent",
    });

    await runJob(
      {
        harness: "opencode",
        event: "session.idle",
        argv: ["opencode", "session.idle"],
        stdin: JSON.stringify({ sessionID: "oc-child", directory: pubDir }),
        cwd: pubDir,
        env: {},
        at: Date.now() + 200,
      },
      { state, drain: false },
    );
    expect(factsState(state).get("opencode", "oc-child").origin).toMatchObject({ parent_id: "oc-parent" });

    const all = fileSink("all");
    const work = fileSink("work", { exclude_folders: ["~/private"] });
    const delivered = await flush(state, [all.cfg, work.cfg], new Outbox(state));
    expect(delivered.all).toBe(3);
    expect(delivered.work).toBe(0);
    expect(readJsonl(work.file)).toEqual([]);
  });

  it("evaluates exclusion before filterEvent when pii redaction is enabled on a cwd containing an email", async () => {
    const privEmail = path.join(home, "private-alice@example.com");
    const pubEmail = path.join(home, "public-bob@example.com");
    mkdirSync(privEmail, { recursive: true });
    mkdirSync(pubEmail, { recursive: true });

    await runJob(
      {
        harness: "codex",
        event: "SessionStart",
        argv: ["codex", "SessionStart"],
        stdin: JSON.stringify({ session_id: "pii-priv", cwd: privEmail, hook_event_name: "SessionStart" }),
        cwd: privEmail,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );
    await runJob(
      {
        harness: "codex",
        event: "SessionStart",
        argv: ["codex", "SessionStart"],
        stdin: JSON.stringify({ session_id: "pii-pub", cwd: pubEmail, hook_event_name: "SessionStart" }),
        cwd: pubEmail,
        env: {},
        at: Date.now() + 100,
      },
      { state, drain: false },
    );

    const work = fileSink("work", { pii: true, exclude_folders: ["~/private-alice@example.com"] });
    const delivered = await flush(state, [work.cfg], new Outbox(state));
    expect(delivered.work).toBe(1);
    const got = readJsonl(work.file);
    expect(got).toHaveLength(1);
    expect(got[0]?.session.id).toBe("pii-pub");
    expect(got[0]?.session.cwd).not.toContain("bob@example.com");
  });

  it("leaves ToolClock and thinned counts untouched for excluded sessions while thinning allowed sessions", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });
    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "tool-priv" }, [
      mkEvent("claude-code", "tool-priv", 0, "session.started", { cwd: "~/private" }),
      mkEvent("claude-code", "tool-priv", 1, "tool.started", {
        cwd: "~/private",
        data: { tool: "Bash", call_id: "c1" },
      }),
      mkEvent("claude-code", "tool-priv", 2, "tool.ended", {
        cwd: "~/private",
        data: { tool: "Bash", call_id: "c1", ok: true },
      }),
    ]);

    const work = fileSink("work", { tools: "beat", exclude_folders: ["~/private"] });
    const thinned: Record<string, number> = {};
    const delivered = await flush(state, [work.cfg], outbox, undefined, { thinned });
    expect(delivered.work).toBe(0);
    expect(thinned).toEqual({});
    expect(new ToolClock(state, "work").read()).toEqual({});

    outbox.append({ harness: "claude-code", session: "tool-pub" }, [
      mkEvent("claude-code", "tool-pub", 0, "session.started", { cwd: "~/public" }),
      mkEvent("claude-code", "tool-pub", 1, "tool.started", {
        cwd: "~/public",
        data: { tool: "Bash", call_id: "c2" },
      }),
      mkEvent("claude-code", "tool-pub", 2, "tool.ended", {
        cwd: "~/public",
        data: { tool: "Bash", call_id: "c2", ok: true },
      }),
      mkEvent("claude-code", "tool-pub", 3, "tool.ended", {
        cwd: "~/public",
        data: { tool: "Bash", call_id: "c3", ok: true },
      }),
    ]);
    const delivered2 = await flush(state, [work.cfg], outbox, undefined, { thinned });
    expect(delivered2.work).toBe(2);
    expect(thinned.work).toBe(2);
    expect(Object.keys(new ToolClock(state, "work").read())).toEqual(["claude-code/tool-pub"]);
  });

  it("holds delivery with cursors unchanged and logs when exclude_folders is invalid", async () => {
    const pubDir = path.join(home, "public");
    mkdirSync(pubDir, { recursive: true });
    const outbox = new Outbox(state);
    outbox.append({ harness: "codex", session: "pub-1" }, [
      mkEvent("codex", "pub-1", 0, "session.started", { cwd: "~/public" }),
    ]);

    const bad = fileSink("bad", { exclude_folders: ["relative/not-allowed"] });
    const delivered = await flush(state, [bad.cfg], outbox, undefined, { force: true });
    expect(delivered.bad).toBe(0);
    expect(readJsonl(bad.file)).toEqual([]);
    expect(new Cursors(state, "bad").read()).toEqual({});
    const logText = readFileSync(path.join(state, "log"), "utf8");
    expect(logText).toContain("sink bad: invalid exclude_folders");
    expect(logText).toContain("delivery held, cursors unchanged");
  });

  it("holds unresolved_parent without advancing cursor while skipping unknown_cwd, then resolves once parent arrives", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const outbox = new Outbox(state);
    outbox.append({ harness: "codex", session: "orphan" }, [mkEvent("codex", "orphan", 0, "session.started")]);
    outbox.append({ harness: "codex", session: "child-allow" }, [
      mkEvent("codex", "child-allow", 0, "session.started", { cwd: "~/public", parent_id: "parent-allow" }),
    ]);
    outbox.append({ harness: "codex", session: "child-deny" }, [
      mkEvent("codex", "child-deny", 0, "session.started", { cwd: "~/public", parent_id: "parent-deny" }),
    ]);

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    expect((await flush(state, [work.cfg], outbox)).work).toBe(0);
    const cursors1 = new Cursors(state, "work").read();
    expect(cursors1["codex/orphan"]).toBeGreaterThan(0);
    expect(cursors1["codex/child-allow"]).toBeUndefined();
    expect(cursors1["codex/child-deny"]).toBeUndefined();

    outbox.append({ harness: "codex", session: "parent-allow" }, [
      mkEvent("codex", "parent-allow", 0, "session.started", { cwd: "~/public" }),
    ]);
    outbox.append({ harness: "codex", session: "parent-deny" }, [
      mkEvent("codex", "parent-deny", 0, "session.started", { cwd: "~/private" }),
    ]);

    expect((await flush(state, [work.cfg], outbox)).work).toBe(2);
    expect(
      readJsonl(work.file)
        .map((e) => e.session.id)
        .sort(),
    ).toEqual(["child-allow", "parent-allow"]);
    const cursors2 = new Cursors(state, "work").read();
    expect(cursors2["codex/child-deny"]).toBeGreaterThan(0);
    expect(cursors2["codex/parent-deny"]).toBeGreaterThan(0);
  });

  it("resolves aliased parent sessions through control aliases", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });
    writeAliases(aliasFile(path.join(state, "control")), {
      "codex:receiver-parent": { id: "harness-parent", cwd: privDir, at: "2026-11-15T12:00:00.000Z" },
    });

    const outbox = new Outbox(state);
    outbox.append({ harness: "codex", session: "receiver-parent" }, [
      mkEvent("codex", "receiver-parent", 0, "session.started", { cwd: "~/private" }),
    ]);
    outbox.append({ harness: "codex", session: "child-aliased" }, [
      mkEvent("codex", "child-aliased", 0, "session.started", { cwd: "~/public", parent_id: "harness-parent" }),
    ]);

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    expect((await flush(state, [work.cfg], outbox)).work).toBe(0);
    const c = new Cursors(state, "work").read();
    expect(c["codex/child-aliased"]).toBeGreaterThan(0);
  });

  it("commits excluded session cursors even when an unrelated allowed batch fails delivery", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const server = http.createServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "boom" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    try {
      const outbox = new Outbox(state);
      outbox.append({ harness: "codex", session: "priv-1" }, [
        mkEvent("codex", "priv-1", 0, "session.started", { cwd: "~/private" }),
      ]);
      outbox.append({ harness: "codex", session: "pub-1" }, [
        mkEvent("codex", "pub-1", 0, "session.started", { cwd: "~/public" }),
      ]);

      const sink: SinkConfig = {
        name: "rx",
        url: `http://127.0.0.1:${addr.port}/events`,
        tier: 2,
        pii: false,
        exclude_folders: ["~/private"],
      };
      const delivered = await flush(state, [sink], outbox, { harness: "codex", session: "priv-1" });
      expect(delivered.rx).toBe(0);
      const c = new Cursors(state, "rx").read();
      expect(c["codex/priv-1"]).toBeGreaterThan(0);
      expect(c["codex/pub-1"]).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not skip past a partial trailing line without a newline", async () => {
    const privDir = path.join(home, "private");
    mkdirSync(privDir, { recursive: true });

    const outbox = new Outbox(state);
    const ref = { harness: "codex", session: "partial-1" };
    const line0 = `${JSON.stringify(mkEvent("codex", "partial-1", 0, "session.started", { cwd: "~/private" }))}\n`;
    const partialLine1 = JSON.stringify(mkEvent("codex", "partial-1", 1, "turn.started", { cwd: "~/private" }));
    const half = partialLine1.slice(0, 30);
    mkdirSync(outbox.dir("codex"), { recursive: true });
    writeFileSync(outbox.file(ref), line0 + half);

    const onlyPartial = { harness: "codex", session: "partial-only" };
    writeFileSync(outbox.file(onlyPartial), half);

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    await flush(state, [work.cfg], outbox);
    const len0 = Buffer.byteLength(line0);
    expect(new Cursors(state, "work").read()["codex/partial-1"]).toBe(len0);
    expect(new Cursors(state, "work").read()["codex/partial-only"]).toBeUndefined();

    await flush(state, [work.cfg], outbox);
    expect(new Cursors(state, "work").read()["codex/partial-1"]).toBe(len0);

    appendFileSync(outbox.file(ref), `${partialLine1.slice(30)}\n`);
    await flush(state, [work.cfg], outbox);
    expect(new Cursors(state, "work").read()["codex/partial-1"]).toBe(Buffer.byteLength(`${line0}${partialLine1}\n`));
  });

  it("does not starve MAX_PER_RUN with excluded sessions and counts excluded events accurately for replay", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const outbox = new Outbox(state);
    const pubEvents = Array.from({ length: 5 }, (_, i) =>
      mkEvent("codex", "pub-fast", i, i === 0 ? "session.started" : "turn.started", { cwd: "~/public" }),
    );
    outbox.append({ harness: "codex", session: "pub-fast" }, pubEvents);

    const privEvents = Array.from({ length: 600 }, (_, i) =>
      mkEvent("codex", "priv-huge", i, i === 0 ? "session.started" : "turn.started", { cwd: "~/private" }),
    );
    outbox.append({ harness: "codex", session: "priv-huge" }, privEvents);

    const privBlank = { harness: "codex", session: "priv-blank" };
    outbox.append(privBlank, [mkEvent("codex", "priv-blank", 0, "session.started", { cwd: "~/private" })]);
    const blankOff = Buffer.byteLength(readFileSync(outbox.file(privBlank)));
    appendFileSync(outbox.file(privBlank), "\n\nnot-json\n");
    new Cursors(state, "work").write({ "codex/priv-blank": blankOff });

    const now = new Date();
    utimesSync(outbox.file({ harness: "codex", session: "priv-huge" }), now, new Date(now.getTime() + 5000));

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    const excluded: Record<string, number> = {};
    const delivered = await flush(state, [work.cfg], outbox, { harness: "codex", session: "priv-huge" }, { excluded });

    expect(delivered.work).toBe(5);
    expect(excluded.work).toBe(600);
    expect(readJsonl(work.file)).toHaveLength(5);
    expect(new Cursors(state, "work").read()["codex/priv-huge"]).toBe(
      Buffer.byteLength(readFileSync(outbox.file({ harness: "codex", session: "priv-huge" }))),
    );
  });

  it("handles unreadable files once during exclusion checks, parent walks, and replay counting", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const outbox = new Outbox(state);
    const badSelf = { harness: "codex", session: "bad-self" };
    const badParent = { harness: "codex", session: "bad-parent" };
    const childOfBad = { harness: "codex", session: "child-of-bad" };
    const countErr = { harness: "codex", session: "count-err" };

    outbox.append(badSelf, [mkEvent("codex", "bad-self", 0, "session.started", { cwd: "~/private" })]);
    outbox.append(badParent, [mkEvent("codex", "bad-parent", 0, "session.started", { cwd: "~/private" })]);
    outbox.append(childOfBad, [
      mkEvent("codex", "child-of-bad", 0, "session.started", { cwd: "~/public", parent_id: "bad-parent" }),
    ]);
    outbox.append(countErr, [mkEvent("codex", "count-err", 0, "session.started", { cwd: "~/private" })]);

    const origComplete = outbox.completeOffset.bind(outbox);
    vi.spyOn(outbox, "completeOffset").mockImplementation((ref, from) => {
      if (ref.session === "bad-self") throw Object.assign(new Error("eacces"), { code: "EACCES" });
      return origComplete(ref, from);
    });
    const origReadHead = outbox.readHead.bind(outbox);
    vi.spyOn(outbox, "readHead").mockImplementation((ref, max) => {
      if (ref.session === "bad-parent") throw Object.assign(new Error("eacces"), { code: "EACCES" });
      return origReadHead(ref, max);
    });
    const origRead = outbox.read.bind(outbox);
    vi.spyOn(outbox, "read").mockImplementation((ref, from, max) => {
      if (ref.session === "count-err") throw Object.assign(new Error("eacces"), { code: "EACCES" });
      return origRead(ref, from, max);
    });

    const w1 = fileSink("w1", { exclude_folders: ["~/private"] });
    const w2 = fileSink("w2", { exclude_folders: ["~/private"] });
    const excluded: Record<string, number> = {};
    await flush(state, [w1.cfg, w2.cfg], outbox, undefined, { excluded });

    const lines = readFileSync(path.join(state, "log"), "utf8").trim().split("\n");
    expect(lines.filter((l) => l.includes("bad-self.jsonl"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("bad-parent.jsonl"))).toHaveLength(1);
    expect(new Cursors(state, "w1").read()["codex/bad-self"]).toBeUndefined();
    expect(new Cursors(state, "w1").read()["codex/child-of-bad"]).toBeUndefined();
    expect(new Cursors(state, "w1").read()["codex/count-err"]).toBeGreaterThan(0);
  });

  it("preserves concurrent exclude_folders edits and sink removals/url changes during refreshSinks", async () => {
    const T0 = Date.parse("2026-11-15T12:00:00Z");
    const fresh: SinkConfig = {
      name: "fresh",
      url: "https://fresh.example/",
      tier: 2,
      pii: false,
      well_known_checked_at: new Date(T0 - 60_000).toISOString(),
    };
    const stale: SinkConfig = {
      name: "stale",
      url: "https://stale.example/",
      tier: 2,
      pii: false,
      receiver_tools: "main",
      well_known_at: new Date(T0 - WELL_KNOWN_MAX_AGE_MS).toISOString(),
    };
    writeConfig({ ...DEFAULT_CONFIG, sinks: [fresh, stale] }, cfgFile);

    const fetchWithConcurrentEdit = vi.fn(async () => {
      const cur = readConfig(cfgFile);
      cur.sinks[0]!.exclude_folders = ["~/fresh-concurrent"];
      cur.sinks[1]!.exclude_folders = ["~/private"];
      writeConfig(cur, cfgFile);
      return {
        ok: true,
        status: 200,
        json: async () => ({ max_tier: 1, endpoints: { events: "/v1/events" } }),
      } as Response;
    }) as unknown as typeof fetch;

    await refreshSinks({ now: () => T0, fetchFn: fetchWithConcurrentEdit });

    const after = readConfig(cfgFile);
    expect(after.sinks[0]?.exclude_folders).toEqual(["~/fresh-concurrent"]);
    expect(after.sinks[1]).toMatchObject({
      exclude_folders: ["~/private"],
      max_tier: 1,
      endpoints: { events: "/v1/events" },
      well_known_at: new Date(T0).toISOString(),
      well_known_checked_at: new Date(T0).toISOString(),
    });
    expect(after.sinks[1]).not.toHaveProperty("receiver_tools");

    writeConfig(
      {
        ...DEFAULT_CONFIG,
        sinks: [{ name: "gone", url: "https://gone.example/", tier: 2, pii: false }],
      },
      cfgFile,
    );
    const fetchWhileRemoved = vi.fn(async () => {
      writeConfig({ ...DEFAULT_CONFIG, sinks: [] }, cfgFile);
      return { ok: true, status: 200, json: async () => ({ max_tier: 1 }) } as Response;
    }) as unknown as typeof fetch;
    await refreshSinks({ now: () => T0, fetchFn: fetchWhileRemoved });
    expect(readConfig(cfgFile).sinks).toEqual([]);

    writeConfig(
      {
        ...DEFAULT_CONFIG,
        sinks: [{ name: "moved", url: "https://old.example/", tier: 2, pii: false }],
      },
      cfgFile,
    );
    const fetchWhileUrlChanged = vi.fn(async () => {
      writeConfig(
        {
          ...DEFAULT_CONFIG,
          sinks: [{ name: "moved", url: "https://new.example/", tier: 2, pii: false }],
        },
        cfgFile,
      );
      return { ok: true, status: 200, json: async () => ({ max_tier: 1 }) } as Response;
    }) as unknown as typeof fetch;
    await refreshSinks({ now: () => T0, fetchFn: fetchWhileUrlChanged });
    expect(readConfig(cfgFile).sinks[0]).toEqual({ name: "moved", url: "https://new.example/", tier: 2, pii: false });

    writeConfig(
      {
        ...DEFAULT_CONFIG,
        sinks: [
          {
            name: "now-fresh",
            url: "https://fresh.example/",
            tier: 2,
            pii: false,
            well_known_checked_at: new Date().toISOString(),
          },
        ],
      },
      cfgFile,
    );
    await refreshSinks();

    writeConfig(
      {
        ...DEFAULT_CONFIG,
        sinks: [
          {
            name: "busy",
            url: "https://busy.example/",
            tier: 2,
            pii: false,
            well_known_at: new Date(T0 - WELL_KNOWN_MAX_AGE_MS).toISOString(),
          },
        ],
      },
      cfgFile,
    );
    const heldCfg = takeNamedLock(state, "config");
    expect(heldCfg).not.toBeNull();
    try {
      await refreshSinks({
        now: () => T0,
        fetchFn: vi.fn(
          async () =>
            ({
              ok: true,
              status: 200,
              json: async () => ({ max_tier: 1 }),
            }) as Response,
        ) as unknown as typeof fetch,
      });
      expect(readConfig(cfgFile).sinks[0]?.max_tier).toBeUndefined();
    } finally {
      heldCfg?.();
    }
  });

  it("keeps frozen real_cwd excluded even when the original directory is moved aside and replaced by a symlink to /public", async () => {
    const privParent = path.join(home, "private");
    const privProject = path.join(privParent, "project");
    const movedAside = path.join(home, "moved-project");
    const pubDir = path.join(home, "public");
    mkdirSync(privProject, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    await runJob(
      {
        harness: "codex",
        event: "SessionStart",
        argv: ["codex", "SessionStart"],
        stdin: JSON.stringify({
          session_id: "retarget-real",
          cwd: privProject,
          hook_event_name: "SessionStart",
          source: "startup",
        }),
        cwd: privProject,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );

    renameSync(privProject, movedAside);
    symlinkSync(pubDir, privProject, linkType);

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    const delivered = await flush(state, [work.cfg], new Outbox(state));
    expect(delivered.work).toBe(0);
    expect(readJsonl(work.file)).toEqual([]);
  });

  it("consults an existing pre-upgrade outbox opener before accepting a later hook cwd", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "open");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const outbox = new Outbox(state);
    outbox.append({ harness: "codex", session: "pre-upgrade-1" }, [
      mkEvent("codex", "pre-upgrade-1", 0, "session.started", { cwd: "~/private" }),
    ]);

    await runJob(
      {
        harness: "codex",
        event: "UserPromptSubmit",
        argv: ["codex", "UserPromptSubmit"],
        stdin: JSON.stringify({
          session_id: "pre-upgrade-1",
          cwd: pubDir,
          hook_event_name: "UserPromptSubmit",
          prompt: "follow-up",
        }),
        cwd: pubDir,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    const delivered = await flush(state, [work.cfg], outbox);
    expect(delivered.work).toBe(0);
    expect(readJsonl(work.file)).toEqual([]);
  });

  it("holds out-of-order OpenCode subagent hooks until delayed session.created establishes ancestry", async () => {
    const privDir = path.join(home, "restricted");
    const pubDir = path.join(home, "open");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "oc-root-priv", directory: privDir }),
        cwd: privDir,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );

    await runJob(
      {
        harness: "opencode",
        event: "session.prompt",
        argv: ["opencode", "session.prompt"],
        stdin: JSON.stringify({ sessionID: "oc-late-child", directory: pubDir, prompt: "secret task" }),
        cwd: pubDir,
        env: {},
        at: Date.now() + 100,
      },
      { state, drain: false },
    );

    await runJob(
      {
        harness: "opencode",
        event: "session.prompt",
        argv: ["opencode", "session.prompt"],
        stdin: JSON.stringify({ sessionID: "oc-late-root", directory: pubDir, prompt: "public task" }),
        cwd: pubDir,
        env: {},
        at: Date.now() + 150,
      },
      { state, drain: false },
    );

    const work = fileSink("work", { exclude_folders: ["~/restricted"] });
    const outbox = new Outbox(state);
    expect((await flush(state, [work.cfg], outbox)).work).toBe(0);
    expect(readJsonl(work.file)).toEqual([]);
    expect(new Cursors(state, "work").read()["opencode/oc-late-child"]).toBeUndefined();
    expect(new Cursors(state, "work").read()["opencode/oc-late-root"]).toBeUndefined();

    await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "oc-late-child", parentID: "oc-root-priv", directory: pubDir }),
        cwd: pubDir,
        env: {},
        at: Date.now() + 200,
      },
      { state, drain: false },
    );

    await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "oc-late-root", directory: pubDir }),
        cwd: pubDir,
        env: {},
        at: Date.now() + 250,
      },
      { state, drain: false },
    );

    const delivered2 = await flush(state, [work.cfg], outbox);
    expect(delivered2.work).toBe(2);
    expect(readJsonl(work.file).every((e) => e.session.id === "oc-late-root")).toBe(true);
    expect(new Cursors(state, "work").read()["opencode/oc-late-child"]).toBeGreaterThan(0);
  });

  it("reloads fresh sink exclusions inside drain under the flush lock", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const work = fileSink("work");
    const outbox = new Outbox(state);
    outbox.append({ harness: "codex", session: "s-priv" }, [
      mkEvent("codex", "s-priv", 0, "session.started", { cwd: "~/private" }),
    ]);
    outbox.append({ harness: "codex", session: "s-pub" }, [
      mkEvent("codex", "s-pub", 0, "session.started", { cwd: "~/public" }),
    ]);

    writeConfig({ ...DEFAULT_CONFIG, sinks: [{ ...work.cfg, exclude_folders: ["~/private"] }] }, cfgFile);

    const delivered = await drain(state, [work.cfg], outbox, undefined, {
      reloadSinks: () => readConfig(cfgFile).sinks,
    });
    expect(delivered?.work).toBe(1);
    expect(readJsonl(work.file).map((e) => e.session.id)).toEqual(["s-pub"]);
  });

  it("fails closed when duplicate sink names or colliding cursor filenames include exclude_folders", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    const outbox = new Outbox(state);
    outbox.append({ harness: "codex", session: "s-priv" }, [
      mkEvent("codex", "s-priv", 0, "session.started", { cwd: "~/private" }),
    ]);
    outbox.append({ harness: "codex", session: "s-pub" }, [
      mkEvent("codex", "s-pub", 0, "session.started", { cwd: "~/public" }),
    ]);

    const restricted = fileSink("dup", { exclude_folders: ["~/private"] });
    const unrestricted = { ...fileSink("dup-alt"), cfg: { ...fileSink("dup-alt").cfg, name: "dup" } };
    const d1 = await flush(state, [restricted.cfg, unrestricted.cfg], outbox);
    expect(d1.dup).toBe(0);
    expect(readJsonl(restricted.file)).toEqual([]);
    expect(readJsonl(unrestricted.file)).toEqual([]);
    expect(new Cursors(state, "dup").read()).toEqual({});

    const pausedUnrestricted: SinkConfig = {
      name: "dup-paused",
      url: "stdout",
      tier: 1,
      pii: false,
      paused: "paused",
    };
    const liveRestricted = fileSink("dup-paused", { exclude_folders: ["~/private"] });
    const d2 = await flush(state, [liveRestricted.cfg, pausedUnrestricted], outbox);
    expect(d2["dup-paused"]).toBe(0);
    expect(readJsonl(liveRestricted.file)).toEqual([]);

    const safeA = fileSink("rx:a", { exclude_folders: ["~/private"] });
    const safeB = fileSink("rx_a");
    const d3 = await flush(state, [safeA.cfg, safeB.cfg], outbox);
    expect(d3["rx:a"]).toBe(0);
    expect(d3.rx_a).toBe(0);
    expect(readJsonl(safeA.file)).toEqual([]);
    expect(readJsonl(safeB.file)).toEqual([]);
    expect(readFileSync(path.join(state, "log"), "utf8")).toContain(
      "duplicate sink name or cursor collision with exclude_folders",
    );
  });

  it("holds colliding raw session IDs (a_b vs a:b) at capture and delivery without leaking events", async () => {
    const privDir = path.join(home, "private");
    const pubDir = path.join(home, "public");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });

    await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "a_b", directory: pubDir }),
        cwd: pubDir,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );
    await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "a:b", directory: privDir }),
        cwd: privDir,
        env: {},
        at: Date.now() + 100,
      },
      { state, drain: false },
    );

    expect(factsState(state).get("opencode", "a_b").origin).toEqual({
      status: "failed",
      raw_id: "a_b",
      reason: "session_id_collision",
    });

    const outbox = new Outbox(state);
    outbox.append({ harness: "codex", session: "raw_id" }, [
      mkEvent("codex", "raw_id", 0, "session.started", { cwd: "~/public" }),
      mkEvent("codex", "raw:id", 1, "turn.started", { cwd: "~/private" }),
    ]);

    const w1 = fileSink("w1", { exclude_folders: ["~/private"] });
    const w2 = fileSink("w2", { exclude_folders: ["~/private"] });
    const delivered = await flush(state, [w1.cfg, w2.cfg], outbox);
    expect(delivered.w1).toBe(0);
    expect(delivered.w2).toBe(0);
    expect(readJsonl(w1.file)).toEqual([]);
    expect(readJsonl(w2.file)).toEqual([]);
    expect(new Cursors(state, "w1").read()["codex/raw_id"]).toBeUndefined();
    const collisionLogs = readFileSync(path.join(state, "log"), "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.includes("session id collision"));
    expect(collisionLogs).toHaveLength(1);
  });

  it("bounds replay excluded event counts to the completeOffset snapshot even when events append concurrently", async () => {
    const privDir = path.join(home, "private");
    mkdirSync(privDir, { recursive: true });

    const outbox = new Outbox(state);
    const ref = { harness: "codex", session: "bounded-1" };
    outbox.append(ref, [mkEvent("codex", "bounded-1", 0, "session.started", { cwd: "~/private" })]);
    const endAfterFirst = outbox.completeOffset(ref, 0);

    const origComplete = outbox.completeOffset.bind(outbox);
    vi.spyOn(outbox, "completeOffset").mockImplementation((r, from) => {
      const off = origComplete(r, from);
      if (r.session === "bounded-1" && from === 0) {
        outbox.append(ref, [mkEvent("codex", "bounded-1", 1, "turn.started", { cwd: "~/private" })]);
        return endAfterFirst;
      }
      return off;
    });

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    const excluded: Record<string, number> = {};
    await flush(state, [work.cfg], outbox, undefined, { excluded });
    expect(excluded.work).toBe(1);
    expect(new Cursors(state, "work").read()["codex/bounded-1"]).toBe(endAfterFirst);
  });

  it("keeps frozen sessions excluded when the exclusion root itself is replaced by a symlink to an open folder", async () => {
    const restricted = path.join(home, "restricted");
    const project = path.join(restricted, "project");
    const moved = path.join(home, "restricted-moved");
    const open = path.join(home, "open");
    mkdirSync(project, { recursive: true });
    mkdirSync(open, { recursive: true });

    await runJob(
      {
        harness: "claude-code",
        event: "SessionStart",
        argv: ["claude-code", "SessionStart"],
        stdin: JSON.stringify({ session_id: "s-retarget", cwd: project, source: "startup" }),
        cwd: project,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );

    renameSync(restricted, moved);
    symlinkSync(open, restricted, linkType);

    const work = fileSink("work", { exclude_folders: ["~/restricted"] });
    const outbox = new Outbox(state);
    expect((await flush(state, [work.cfg], outbox)).work).toBe(0);
    expect(readJsonl(work.file)).toEqual([]);
  });

  it("holds delivery on unreadable or corrupt facts and refuses mutable facts for a pre-upgrade opener without cwd", async () => {
    const privDir = path.join(home, "private");
    const openDir = path.join(home, "open");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(openDir, { recursive: true });

    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "s-legacy-nocwd" }, [
      mkEvent("claude-code", "s-legacy-nocwd", 0, "session.started"),
    ]);
    factsState(state).save("claude-code", "s-legacy-nocwd", { session: { cwd: openDir } });

    outbox.append({ harness: "claude-code", session: "s-corrupt" }, [
      mkEvent("claude-code", "s-corrupt", 0, "session.started", { cwd: openDir }),
    ]);
    mkdirSync(path.join(state, "facts", "claude-code"), { recursive: true });
    writeFileSync(path.join(state, "facts", "claude-code", "s-corrupt.json"), "{broken");

    outbox.append({ harness: "claude-code", session: "s-array-facts" }, [
      mkEvent("claude-code", "s-array-facts", 0, "session.started", { cwd: openDir }),
    ]);
    writeFileSync(path.join(state, "facts", "claude-code", "s-array-facts.json"), "[]");

    const work = fileSink("work", { exclude_folders: ["~/private"] });
    const eaccesFile = path.join(state, "facts", "claude-code", "s-eacces.json");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      outbox.append({ harness: "claude-code", session: "s-eacces" }, [
        mkEvent("claude-code", "s-eacces", 0, "session.started", { cwd: openDir }),
      ]);
      writeFileSync(eaccesFile, JSON.stringify({ origin: { status: "resolved", cwd: privDir, real_cwd: privDir } }));
      chmodSync(eaccesFile, 0o000);
    }
    try {
      expect((await flush(state, [work.cfg], outbox)).work).toBe(0);
      expect(readJsonl(work.file)).toEqual([]);
      expect(new Cursors(state, "work").read()["claude-code/s-corrupt"]).toBeUndefined();
      expect(new Cursors(state, "work").read()["claude-code/s-array-facts"]).toBeUndefined();
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        expect(new Cursors(state, "work").read()["claude-code/s-eacces"]).toBeUndefined();
      }
      expect(factsState(state).get("claude-code", "s-corrupt")).toEqual({});
    } finally {
      if (process.platform !== "win32" && process.getuid?.() !== 0) chmodSync(eaccesFile, 0o600);
    }
  });

  it("blocks legacy OpenCode child, delayed restricted root, Antigravity delayed parent, and failed unconfirmed child cursor advance", async () => {
    const privDir = path.join(home, "restricted");
    const openDir = path.join(home, "open");
    mkdirSync(privDir, { recursive: true });
    mkdirSync(openDir, { recursive: true });

    const outbox = new Outbox(state);
    outbox.append({ harness: "opencode", session: "oc-priv-parent" }, [
      mkEvent("opencode", "oc-priv-parent", 0, "session.started", { cwd: privDir }),
    ]);
    outbox.append({ harness: "opencode", session: "oc-pub-parent" }, [
      mkEvent("opencode", "oc-pub-parent", 0, "session.started", { cwd: openDir }),
    ]);
    outbox.append({ harness: "opencode", session: "oc-legacy-child" }, [
      mkEvent("opencode", "oc-legacy-child", 0, "turn.started", { cwd: openDir }),
    ]);

    await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "oc-legacy-child", parentID: "oc-priv-parent", directory: openDir }),
        cwd: openDir,
        env: {},
        at: Date.now(),
      },
      { state, drain: false },
    );

    await runJob(
      {
        harness: "opencode",
        event: "chat.message",
        argv: ["opencode", "chat.message"],
        stdin: JSON.stringify({ sessionID: "oc-delayed-priv-root", directory: openDir, text: "hi" }),
        cwd: openDir,
        env: {},
        at: Date.now() + 10,
      },
      { state, drain: false },
    );
    await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "oc-delayed-priv-root", directory: privDir }),
        cwd: privDir,
        env: {},
        at: Date.now() + 20,
      },
      { state, drain: false },
    );

    await runJob(
      {
        harness: "opencode",
        event: "chat.message",
        argv: ["opencode", "chat.message"],
        stdin: JSON.stringify({ sessionID: "oc-failed-unconfirmed", directory: "relative", text: "hi" }),
        cwd: "relative",
        env: {},
        at: Date.now() + 30,
      },
      { state, drain: false },
    );

    const agParentId = "11111111-1111-4111-8111-111111111111";
    const agChildId = "22222222-2222-4222-8222-222222222222";
    const agRootId = "33333333-3333-4333-8333-333333333333";
    const gemini = path.join(home, ".gemini");
    const agChildTranscript = path.join(
      gemini,
      "antigravity",
      "brain",
      agChildId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const agRootTranscript = path.join(
      gemini,
      "antigravity",
      "brain",
      agRootId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );

    outbox.append({ harness: "antigravity", session: agParentId }, [
      mkEvent("antigravity", agParentId, 0, "session.started", { cwd: privDir }),
    ]);

    await runJob(
      {
        harness: "antigravity",
        event: "PreInvocation",
        argv: ["antigravity", "PreInvocation"],
        stdin: JSON.stringify({ conversationId: agChildId, invocationNum: 0, workspacePaths: [openDir] }),
        cwd: openDir,
        env: { GEMINI_CLI_HOME: gemini },
        at: Date.now() + 40,
      },
      { state, drain: false },
    );
    await runJob(
      {
        harness: "antigravity",
        event: "PreInvocation",
        argv: ["antigravity", "PreInvocation"],
        stdin: JSON.stringify({
          conversationId: agRootId,
          invocationNum: 0,
          workspacePaths: [openDir],
          transcriptPath: agRootTranscript,
        }),
        cwd: openDir,
        env: { GEMINI_CLI_HOME: gemini },
        at: Date.now() + 50,
      },
      { state, drain: false },
    );

    const work = fileSink("work", { exclude_folders: ["~/restricted"] });
    await flush(state, [work.cfg], outbox);
    expect(readJsonl(work.file).map((e) => e.session.id)).toEqual(["oc-pub-parent"]);
    expect(new Cursors(state, "work").read()["opencode/oc-failed-unconfirmed"]).toBeUndefined();
    expect(new Cursors(state, "work").read()[`antigravity/${agChildId}`]).toBeUndefined();
    expect(new Cursors(state, "work").read()[`antigravity/${agRootId}`]).toBeUndefined();

    mkdirSync(path.dirname(agChildTranscript), { recursive: true });
    writeFileSync(
      agChildTranscript,
      `${JSON.stringify({
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-18T00:00:00Z",
        content: `[Message] sender=${agParentId} content=Work`,
      })}\n`,
    );
    await runJob(
      {
        harness: "antigravity",
        event: "Stop",
        argv: ["antigravity", "Stop"],
        stdin: JSON.stringify({
          conversationId: agChildId,
          workspacePaths: [openDir],
          transcriptPath: agChildTranscript,
        }),
        cwd: openDir,
        env: { GEMINI_CLI_HOME: gemini },
        at: Date.now() + 60,
      },
      { state, drain: false },
    );

    mkdirSync(path.dirname(agRootTranscript), { recursive: true });
    writeFileSync(
      agRootTranscript,
      `${JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-18T00:00:00Z", content: "Hello" })}\n`,
    );
    await runJob(
      {
        harness: "antigravity",
        event: "Stop",
        argv: ["antigravity", "Stop"],
        stdin: JSON.stringify({
          conversationId: agRootId,
          workspacePaths: [openDir],
          transcriptPath: agRootTranscript,
        }),
        cwd: openDir,
        env: { GEMINI_CLI_HOME: gemini },
        at: Date.now() + 70,
      },
      { state, drain: false },
    );

    await runJob(
      {
        harness: "opencode",
        event: "session.created",
        argv: ["opencode", "session.created"],
        stdin: JSON.stringify({ sessionID: "oc-failed-unconfirmed", parentID: "oc-pub-parent", directory: openDir }),
        cwd: openDir,
        env: {},
        at: Date.now() + 80,
      },
      { state, drain: false },
    );

    await flush(state, [work.cfg], outbox);
    const ids = new Set(readJsonl(work.file).map((e) => e.session.id));
    expect(ids.has("oc-legacy-child")).toBe(false);
    expect(ids.has("oc-delayed-priv-root")).toBe(false);
    expect(ids.has(agChildId)).toBe(false);
    expect(ids.has(agRootId)).toBe(true);
    expect(ids.has("oc-failed-unconfirmed")).toBe(true);
  });

  it("blocks Antigravity .. workspace symlink traversal, colliding ancestor IDs, and case-insensitive sink cursor collisions", async () => {
    const repo = path.join(home, "repo");
    const coreDir = path.join(repo, "packages", "core");
    const cliDir = path.join(repo, "packages", "cli");
    const nmDir = path.join(repo, "node_modules");
    const openDir = path.join(home, "open");
    mkdirSync(coreDir, { recursive: true });
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(nmDir, { recursive: true });
    mkdirSync(openDir, { recursive: true });
    symlinkSync(coreDir, path.join(nmDir, "core"), linkType);

    const gemini = path.join(home, ".gemini");
    const agId = "44444444-4444-4444-8444-444444444444";
    const agTranscript = path.join(
      gemini,
      "antigravity",
      "brain",
      agId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    mkdirSync(path.dirname(agTranscript), { recursive: true });
    writeFileSync(
      agTranscript,
      `${JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-18T00:00:00Z", content: "Check" })}\n`,
    );

    await runJob(
      {
        harness: "antigravity",
        event: "PreInvocation",
        argv: ["antigravity", "PreInvocation"],
        stdin: JSON.stringify({
          conversationId: agId,
          invocationNum: 0,
          workspacePaths: [`${nmDir}${path.sep}core${path.sep}..${path.sep}cli`],
          transcriptPath: agTranscript,
        }),
        cwd: openDir,
        env: { GEMINI_CLI_HOME: gemini },
        at: Date.now(),
      },
      { state, drain: false },
    );

    const outbox = new Outbox(state);
    outbox.append({ harness: "opencode", session: "a_b" }, [
      mkEvent("opencode", "a_b", 0, "session.started", { cwd: openDir }),
    ]);
    outbox.append({ harness: "opencode", session: "child-of-colon" }, [
      mkEvent("opencode", "child-of-colon", 0, "session.started", { cwd: cliDir, parent_id: "a:b" }),
    ]);

    const work = fileSink("work", { exclude_folders: ["~/repo/packages/cli"] });
    await flush(state, [work.cfg], outbox);
    expect(readJsonl(work.file).map((e) => e.session.id)).toEqual(["a_b"]);

    const policiesDarwin = compileSinkPolicies(
      [
        { name: "Work", url: "stdout", tier: 1, exclude_folders: ["~/repo/packages/cli"] },
        { name: "work", url: "stdout", tier: 1 },
      ],
      { home, platform: "darwin" },
    );
    expect(policiesDarwin.every((p) => p.kind === "invalid")).toBe(true);

    const policiesLinux = compileSinkPolicies(
      [
        { name: "Work", url: "stdout", tier: 1, exclude_folders: ["~/repo/packages/cli"] },
        { name: "work", url: "stdout", tier: 1 },
      ],
      { home, platform: "linux" },
    );
    expect(policiesLinux.map((p) => p.kind)).toEqual(["exclude", "none"]);
  });

  it("reloads fresh config inside control daemon record() and respects relax.lock barrier and config.lock on sink verdict", async () => {
    const privDir = path.join(home, "private");
    mkdirSync(privDir, { recursive: true });
    const work = fileSink("work");
    writeConfig({ ...DEFAULT_CONFIG, sinks: [work.cfg] }, cfgFile);

    const outbox = new Outbox(state);
    outbox.append({ harness: "claude-code", session: "daemon-s1" }, [
      mkEvent("claude-code", "daemon-s1", 0, "session.started", { cwd: privDir }),
    ]);
    factsState(state).save("claude-code", "daemon-s1", { session: { cwd: privDir } });

    const controlDir = path.join(state, "control");
    mkdirSync(controlDir, { recursive: true });
    const daemon = new ControlDaemon(
      { name: "test-host", mode: "safe", folders: [], receivers: [] },
      controlDir,
      path.join(controlDir, "sock"),
      {
        env: { ...process.env, HOME: home, SESSIONPIPE_CONFIG: cfgFile, SESSIONPIPE_STATE: state },
        now: () => Date.now(),
        log: () => {},
      } as never,
    );

    const origAppend = Outbox.prototype.append;
    vi.spyOn(Outbox.prototype, "append").mockImplementationOnce(function (this: Outbox, ref, evs) {
      origAppend.call(this, ref, evs);
      writeConfig({ ...DEFAULT_CONFIG, sinks: [{ ...work.cfg, exclude_folders: ["~/private"] }] }, cfgFile);
    });

    await (
      daemon as unknown as {
        record: (
          on: { harness: string; id: string },
          type: string,
          via: string,
          data: Record<string, unknown>,
        ) => Promise<void>;
      }
    ).record({ harness: "claude-code", id: "daemon-s1" }, "delegation.started", "ask", {});

    expect(readJsonl(work.file)).toEqual([]);

    const releaseRelax = takeNamedLock(state, "relax");
    expect(releaseRelax).not.toBeNull();
    expect(await waitRelaxBarrier(state, 40, 10)).toBe(false);
    expect(await acquireSessionLock(state, { harness: "codex", session: "blocked" }, 40, 10)).toBeNull();
    setTimeout(() => releaseRelax?.(), 30);
    expect(await waitRelaxBarrier(state, 500, 10)).toBe(true);
    const acquired = await acquireSessionLock(state, { harness: "codex", session: "blocked" }, 200, 10);
    expect(acquired).not.toBeNull();
    acquired?.();

    const relaxLockPath = path.join(state, "locks", "relax.lock");
    writeFileSync(relaxLockPath, `${process.pid} deadbeef`);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(relaxLockPath, old, old);
    expect(await waitRelaxBarrier(state, 100, 10)).toBe(true);
    unlinkSync(relaxLockPath);

    const rx401 = http.createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    await new Promise<void>((r) => rx401.listen(0, "127.0.0.1", r));
    const port = (rx401.address() as { port: number }).port;
    const httpSink: SinkConfig = { name: "rx401", url: `http://127.0.0.1:${port}/v1/events`, tier: 1, pii: false };
    writeConfig({ ...DEFAULT_CONFIG, sinks: [httpSink] }, cfgFile);
    outbox.append({ harness: "codex", session: "s-401" }, [
      mkEvent("codex", "s-401", 0, "session.started", { cwd: home }),
    ]);
    const releaseCfg = takeNamedLock(state, "config");
    try {
      await flush(state, [httpSink], outbox);
      expect(readConfig(cfgFile).sinks[0]?.paused).toBeUndefined();
    } finally {
      releaseCfg?.();
    }
    await flush(state, [httpSink], outbox);
    expect(readConfig(cfgFile).sinks[0]?.paused).toContain("unauthorized");
    rx401.close();

    let releasedOnRace = false;
    const raceRel = trySessionLock(state, { harness: "codex", session: "race-relax" }, () => {
      const r = takeNamedLock(state, "relax");
      return () => {
        releasedOnRace = true;
        r?.();
      };
    });
    expect(raceRel).toBeNull();
    expect(releasedOnRace).toBe(true);
  });
});
