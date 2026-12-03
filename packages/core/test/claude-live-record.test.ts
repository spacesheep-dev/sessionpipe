// SPDX-License-Identifier: Apache-2.0
// Which one process holds a Claude Code session, and which account it belongs to when
// more than one has its transcript (spec/CONTROL.md §6, Homes; §6.3 `inbox`). Registry
// rows are files in a temp dir; the live pid is this test process's own.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { findTranscripts, liveRecord, liveRecords, resolveHome } from "../src/adapters/claude-code-control.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const unix = process.platform !== "win32";
/** Directory symlinks use NTFS junctions on Windows so tests need no elevation. */
const dirLink: "junction" | "dir" = unix ? "dir" : "junction";

const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-live-record-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const SESSION = "ed6c7665-589f-40c7-b7b4-e38ee662b7bc";
const PROJECT = "-Users-dev-app";

/** A config dir with a transcript for `session`, and the rows asked for. */
function home(name: string, o: { session?: string; rows?: Record<string, unknown>[]; keyFor?: number } = {}): string {
  const dir = path.join(tmp, name);
  if (o.session) {
    mkdirSync(path.join(dir, "projects", PROJECT), { recursive: true });
    writeFileSync(path.join(dir, "projects", PROJECT, `${o.session}.jsonl`), "");
  }
  if (o.rows) {
    mkdirSync(path.join(dir, "sessions"), { recursive: true });
    for (const r of o.rows) writeFileSync(path.join(dir, "sessions", `${r.pid}.json`), JSON.stringify(r));
  }
  if (o.keyFor !== undefined)
    writeFileSync(path.join(dir, "sessions", `${o.keyFor}.${"a".repeat(64)}.key`), JSON.stringify({ peerToken: "x" }));
  return dir;
}

describe("liveRecords", () => {
  it("reads one row per live process, with every field the inbox lane checks", () => {
    const dir = home("records", {
      session: SESSION,
      rows: [
        {
          pid: process.pid,
          sessionId: SESSION,
          messagingSocketPath: "/tmp/sp.sock",
          peerProtocol: 1,
          procStart: "Mon Oct 26 19:53:13 2026",
          status: "idle",
          kind: "interactive",
          entrypoint: "cli",
        },
      ],
      keyFor: process.pid,
    });
    const [rec, ...rest] = liveRecords(SESSION, dir);
    expect(rest).toEqual([]);
    expect(rec).toMatchObject({
      configDir: dir,
      pid: process.pid,
      socket: "/tmp/sp.sock",
      peerProtocol: 1,
      procStart: "Mon Oct 26 19:53:13 2026",
      status: "idle",
      kind: "interactive",
      entrypoint: "cli",
    });
    expect(rec?.keyFile).toBe(path.join(dir, "sessions", `${process.pid}.${"a".repeat(64)}.key`));
    expect(liveRecord(SESSION, dir)).toEqual(rec);
    expect(liveRecord(SESSION, [dir])).toEqual(rec);
  });

  it("a row with nothing but a session id reads as a process with no inbox", () => {
    const dir = home("bare", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    expect(liveRecord(SESSION, dir)).toMatchObject({
      socket: null,
      peerProtocol: null,
      procStart: null,
      status: null,
      kind: null,
      entrypoint: null,
      keyFile: null,
    });
  });

  it("skips a dead pid, another session, a file that isn't a row and one that isn't JSON", () => {
    const dir = home("skips", {
      session: SESSION,
      rows: [
        { pid: 2_147_483_000, sessionId: SESSION },
        { pid: 7, sessionId: "another-session" },
      ],
    });
    writeFileSync(path.join(dir, "sessions", "notes.json"), "{}");
    writeFileSync(path.join(dir, "sessions", "9.json"), "{ broken");
    expect(liveRecords(SESSION, dir)).toEqual([]);
    expect(liveRecord(SESSION, dir)).toBeNull();
    expect(liveRecords(SESSION, path.join(tmp, "no-such-home"))).toEqual([]);
  });

  it("the pid comes from the file name when the row doesn't say", () => {
    const dir = home("byname", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    rmSync(path.join(dir, "sessions", `${process.pid}.json`));
    writeFileSync(path.join(dir, "sessions", `${process.pid}.json`), JSON.stringify({ sessionId: SESSION }));
    expect(liveRecord(SESSION, dir)?.pid).toBe(process.pid);
  });

  it("two live processes for one session is null, not a guess", () => {
    const a = home("two-a", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const b = home("two-b", { session: SESSION, rows: [{ pid: process.ppid, sessionId: SESSION }] });
    expect(liveRecords(SESSION, [a, b])).toHaveLength(2);
    expect(liveRecord(SESSION, [a, b])).toBeNull();
  });
});

describe("resolveHome", () => {
  it("one account with the transcript needs no live process", () => {
    const dir = home("one", { session: SESSION });
    expect(findTranscripts(SESSION, [dir])).toHaveLength(1);
    expect(findTranscripts("short", [dir])).toEqual([]);
    expect(resolveHome(SESSION, [dir])).toEqual({
      transcript: { file: path.join(dir, "projects", PROJECT, `${SESSION}.jsonl`), configDir: dir, project: PROJECT },
    });
  });

  it("no account has it at all", () => {
    expect(resolveHome(SESSION, [path.join(tmp, "nowhere")])).toBeNull();
  });

  it("two accounts, one holding it open: that one", () => {
    const live = home("pick-live", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const cold = home("pick-cold", { session: SESSION });
    const got = resolveHome(SESSION, [cold, live]);
    expect(got).toEqual({
      transcript: {
        file: path.join(live, "projects", PROJECT, `${SESSION}.jsonl`),
        configDir: live,
        project: PROJECT,
      },
    });
  });

  it("two accounts and none of them live: ambiguous, named by directory and nothing else", () => {
    const a = home("amb-a", { session: SESSION });
    const b = home("amb-b", { session: SESSION });
    expect(resolveHome(SESSION, [b, a])).toEqual({ ambiguous: ["amb-a", "amb-b"], live: [] });
  });

  it("two accounts and both live: ambiguous too, and it says which two hold it open", () => {
    const a = home("both-a", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const b = home("both-b", { session: SESSION, rows: [{ pid: process.ppid, sessionId: SESSION }] });
    const cold = home("both-c", { session: SESSION });
    expect(resolveHome(SESSION, [a, b, cold])).toEqual({
      ambiguous: ["both-a", "both-b", "both-c"],
      live: ["both-a", "both-b"],
    });
    expect([a, b].every((d) => path.isAbsolute(d))).toBe(true);
  });

  /** A second login that links its `projects/` (and `sessions/`) to `owner`'s. */
  const linkedTo = (name: string, owner: string, folders = ["projects", "sessions"]) => {
    const dir = path.join(tmp, name);
    mkdirSync(dir, { recursive: true });
    for (const f of folders) symlinkSync(path.join(owner, f), path.join(dir, f), dirLink);
    return dir;
  };

  it("accounts sharing their folders by symlink, one process live: that session, in the account owning the folders", () => {
    const owner = home("link-own", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const a = linkedTo("link-a", owner);
    const b = linkedTo("link-b", owner);
    expect(findTranscripts(SESSION, [a, owner, b])).toHaveLength(3);
    expect(resolveHome(SESSION, [a, owner, b])).toEqual({
      transcript: {
        file: path.join(owner, "projects", PROJECT, `${SESSION}.jsonl`),
        configDir: owner,
        project: PROJECT,
      },
    });
  });

  it("one registry file seen through linked accounts is one live row, named for the account preferred", () => {
    const owner = home("row-own", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const a = linkedTo("row-a", owner);
    expect(liveRecords(SESSION, [a, owner]).map((r) => r.configDir)).toEqual([a]);
    expect(liveRecords(SESSION, [a, owner], owner).map((r) => r.configDir)).toEqual([owner]);
    expect(liveRecords(SESSION, [a, owner], `${owner}${path.sep}`).map((r) => r.configDir)).toEqual([owner]);
    expect(liveRecord(SESSION, [a, owner], owner)?.configDir).toBe(owner);
    // A second process in an account of its own is still a second row.
    const other = home("row-other", { session: SESSION, rows: [{ pid: process.ppid, sessionId: SESSION }] });
    expect(liveRecord(SESSION, [a, owner, other], owner)).toBeNull();
  });

  it("shared folders and nothing live: still ambiguous, since a copy would need an account", () => {
    const owner = home("cold-own", { session: SESSION });
    mkdirSync(path.join(owner, "sessions"), { recursive: true });
    const a = linkedTo("cold-a", owner);
    expect(resolveHome(SESSION, [owner, a])).toEqual({ ambiguous: ["cold-a", "cold-own"], live: [] });
  });

  it("one transcript by symlink but two processes, each in its own registry: still ambiguous", () => {
    const owner = home("pair-own", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const other = linkedTo("pair-b", owner, ["projects"]);
    mkdirSync(path.join(other, "sessions"), { recursive: true });
    writeFileSync(
      path.join(other, "sessions", `${process.ppid}.json`),
      JSON.stringify({ pid: process.ppid, sessionId: SESSION }),
    );
    expect(resolveHome(SESSION, [owner, other])).toEqual({
      ambiguous: ["pair-b", "pair-own"],
      live: ["pair-b", "pair-own"],
    });
  });

  it("two distinct real transcripts with a shared sessions/ symlink: still ambiguous", () => {
    const owner = home("split-t-own", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const other = home("split-t-other", { session: SESSION });
    symlinkSync(path.join(owner, "sessions"), path.join(other, "sessions"), dirLink);
    expect(resolveHome(SESSION, [owner, other])).toEqual({
      ambiguous: ["split-t-other", "split-t-own"],
      live: ["split-t-other", "split-t-own"],
    });
  });

  it("shared projects/ and sessions/ with two live processes: still ambiguous", () => {
    const owner = home("two-live-own", {
      session: SESSION,
      rows: [
        { pid: process.pid, sessionId: SESSION },
        { pid: process.ppid, sessionId: SESSION },
      ],
    });
    const a = linkedTo("two-live-a", owner);
    expect(resolveHome(SESSION, [owner, a])).toEqual({
      ambiguous: ["two-live-a", "two-live-own"],
      live: ["two-live-a", "two-live-own"],
    });
  });

  it("all accounts linked to a shared store outside dirs: picks the first account in dirs", () => {
    const shared = home("ext-shared", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const first = linkedTo("ext-first", shared);
    const second = linkedTo("ext-second", shared);
    expect(resolveHome(SESSION, [first, second])).toEqual({
      transcript: {
        file: path.join(first, "projects", PROJECT, `${SESSION}.jsonl`),
        configDir: first,
        project: PROJECT,
      },
    });
  });

  it("whole config dir symlinked to owner: prefers the real config dir", () => {
    const owner = home("dirlink-own", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const alias = path.join(tmp, "dirlink-alias");
    symlinkSync(owner, alias, dirLink);
    expect(resolveHome(SESSION, [alias, owner])).toEqual({
      transcript: {
        file: path.join(owner, "projects", PROJECT, `${SESSION}.jsonl`),
        configDir: owner,
        project: PROJECT,
      },
    });
  });

  it("split ownership (one owns projects/, the other owns sessions/): falls back to first account in dirs", () => {
    const a = home("split-a", { session: SESSION });
    const b = home("split-b", { rows: [{ pid: process.pid, sessionId: SESSION }] });
    symlinkSync(path.join(b, "sessions"), path.join(a, "sessions"), dirLink);
    symlinkSync(path.join(a, "projects"), path.join(b, "projects"), dirLink);
    expect(resolveHome(SESSION, [a, b])).toEqual({
      transcript: {
        file: path.join(a, "projects", PROJECT, `${SESSION}.jsonl`),
        configDir: a,
        project: PROJECT,
      },
    });
  });

  it("broken/dangling projects/ or sessions/ symlinks are ignored without throwing", () => {
    const owner = home("dangling-own", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
    const brokenProj = path.join(tmp, "dangling-proj");
    mkdirSync(brokenProj, { recursive: true });
    symlinkSync(path.join(tmp, "no-such-projects"), path.join(brokenProj, "projects"), dirLink);
    symlinkSync(path.join(tmp, "no-such-sessions"), path.join(brokenProj, "sessions"), dirLink);
    const brokenSess = linkedTo("dangling-sess", owner, ["projects"]);
    symlinkSync(path.join(tmp, "no-such-sessions-2"), path.join(brokenSess, "sessions"), dirLink);
    expect(liveRecords(SESSION, [brokenProj, brokenSess])).toEqual([]);
    expect(resolveHome(SESSION, [brokenProj, brokenSess, owner])).toEqual({
      transcript: {
        file: path.join(owner, "projects", PROJECT, `${SESSION}.jsonl`),
        configDir: owner,
        project: PROJECT,
      },
    });
  });

  it.runIf(unix)(
    "symlink cycles (ELOOP) and dangling file symlinks in projects/ or sessions/ are ignored cleanly",
    () => {
      const owner = home("loop-own", { session: SESSION, rows: [{ pid: process.pid, sessionId: SESSION }] });
      const loopDir = path.join(tmp, "loop-dir");
      mkdirSync(loopDir, { recursive: true });
      // Self-referential folder symlinks → ELOOP on readdirSync / realpathSync.
      symlinkSync(path.join(loopDir, "projects"), path.join(loopDir, "projects"));
      symlinkSync(path.join(loopDir, "sessions"), path.join(loopDir, "sessions"));
      // Account with dangling and cyclic file symlinks inside real folders.
      const badFiles = path.join(tmp, "bad-files");
      mkdirSync(path.join(badFiles, "projects", PROJECT), { recursive: true });
      mkdirSync(path.join(badFiles, "sessions"), { recursive: true });
      symlinkSync(path.join(tmp, "gone.jsonl"), path.join(badFiles, "projects", PROJECT, `${SESSION}.jsonl`));
      symlinkSync(path.join(tmp, "gone.json"), path.join(badFiles, "sessions", `${process.pid}.json`));
      symlinkSync(
        path.join(badFiles, "sessions", `${process.ppid}.json`),
        path.join(badFiles, "sessions", `${process.ppid}.json`),
      );
      expect(liveRecords(SESSION, [loopDir, badFiles])).toEqual([]);
      expect(resolveHome(SESSION, [loopDir, badFiles, owner])).toEqual({
        transcript: {
          file: path.join(owner, "projects", PROJECT, `${SESSION}.jsonl`),
          configDir: owner,
          project: PROJECT,
        },
      });
    },
  );
});

describe("homes (conformance/control-homes.json)", () => {
  type SpecDir = {
    name: string;
    transcript?: boolean;
    live?: ("self" | "parent")[];
    link_projects?: string;
    link_sessions?: string;
  };
  type HomesVector = {
    cases: {
      name: string;
      stores?: SpecDir[];
      accounts: SpecDir[];
      expect: { home: string } | { ambiguous: string[]; live: string[] } | null;
    }[];
  };
  const vectors = JSON.parse(
    readFileSync(path.resolve(here, "../../../conformance/control-homes.json"), "utf8"),
  ) as HomesVector;
  const pidOf = (k: "self" | "parent") => (k === "self" ? process.pid : process.ppid);

  for (const [i, c] of vectors.cases.entries()) {
    it(c.name, () => {
      const root = path.join(tmp, `vec-${i}`);
      mkdirSync(root, { recursive: true });
      const all = [...(c.stores ?? []), ...c.accounts];
      const byName = new Map<string, string>();
      for (const a of all) {
        const dir = path.join(root, a.name);
        mkdirSync(dir, { recursive: true });
        byName.set(a.name, dir);
        if (a.transcript) {
          mkdirSync(path.join(dir, "projects", PROJECT), { recursive: true });
          writeFileSync(path.join(dir, "projects", PROJECT, `${SESSION}.jsonl`), "");
        }
        if (a.live !== undefined) {
          mkdirSync(path.join(dir, "sessions"), { recursive: true });
          for (const k of a.live) {
            const pid = pidOf(k);
            writeFileSync(path.join(dir, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: SESSION }));
          }
        }
      }
      for (const a of all) {
        const dir = byName.get(a.name) as string;
        if (a.link_projects)
          symlinkSync(
            path.join(byName.get(a.link_projects) as string, "projects"),
            path.join(dir, "projects"),
            dirLink,
          );
        if (a.link_sessions)
          symlinkSync(
            path.join(byName.get(a.link_sessions) as string, "sessions"),
            path.join(dir, "sessions"),
            dirLink,
          );
      }
      const dirs = c.accounts.map((a) => byName.get(a.name) as string);
      const got = resolveHome(SESSION, dirs);
      if (c.expect === null) expect(got).toBeNull();
      else if ("home" in c.expect) {
        const expectedDir = byName.get(c.expect.home) as string;
        expect(got).toEqual({
          transcript: {
            file: path.join(expectedDir, "projects", PROJECT, `${SESSION}.jsonl`),
            configDir: expectedDir,
            project: PROJECT,
          },
        });
      } else expect(got).toEqual(c.expect);
    });
  }
});
