// SPDX-License-Identifier: Apache-2.0
// The read-only SQLite reader with each of its three ways in faked, so every branch runs
// on every Node: a `node:sqlite` that is missing, that has no DatabaseSync, that throws
// on open, on exec, on the query or on close; a child or a CLI that prints nothing, or
// something that is not an array; a file that cannot even be stat'ed; and, for a WAL
// database, the name each is given, which way goes first, and a read the file changed
// under. The real engines are run against a real store in devin.test.ts, and against WAL
// stores in sqlite-wal.test.ts.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Mod = typeof import("../src/readers/sqlite.js");
type Plan = {
  ctor?: Error;
  exec?: Error;
  all?: Error;
  close?: Error;
  rows?: unknown;
  /** A node:sqlite before 22.15: it takes a URI for the name of a file that is not there. */
  noUri?: boolean;
  /** What happens to the file while a query runs (an app opens it, writes, checkpoints). */
  during?: () => void;
};
const opened: { file: string; options: Record<string, unknown> }[] = [];
let plan: Plan = {};
class FakeDb {
  constructor(file: string, options: Record<string, unknown>) {
    opened.push({ file, options });
    if (plan.ctor) throw plan.ctor;
    if (plan.noUri && file.startsWith("file:")) throw new Error("unable to open database file");
  }
  exec(_sql: string): void {
    if (plan.exec) throw plan.exec;
  }
  prepare(_sql: string): { all(...p: unknown[]): unknown } {
    return {
      all: () => {
        if (plan.all) throw plan.all;
        plan.during?.();
        return plan.rows;
      },
    };
  }
  close(): void {
    if (plan.close) throw plan.close;
  }
}

const calls: { file: string; args: string[] }[] = [];
/** The reader with its builtins replaced: `sqlite` is what `require("node:sqlite")`
 *  gives (or throws), `exec` what execFileSync prints, `exists` what existsSync says. */
async function load(o: {
  sqlite?: () => unknown;
  exec?: (file: string, args: string[]) => string;
  exists?: (file: string) => boolean;
}): Promise<Mod> {
  vi.resetModules();
  vi.doMock("node:module", async (original) => {
    const m = await original<typeof import("node:module")>();
    const sqlite = o.sqlite ?? (() => m.createRequire(import.meta.url)("node:sqlite"));
    return {
      ...m,
      createRequire: () => (id: string) => (id === "node:sqlite" ? sqlite() : m.createRequire(import.meta.url)(id)),
    };
  });
  vi.doMock("node:child_process", async (original) => {
    const m = await original<typeof import("node:child_process")>();
    return {
      ...m,
      execFileSync: (file: string, args: string[]) => {
        calls.push({ file, args });
        if (!o.exec) throw new Error("no child here");
        return o.exec(file, args);
      },
    };
  });
  vi.doMock("node:fs", async (original) => {
    const m = await original<typeof import("node:fs")>();
    return { ...m, existsSync: o.exists ?? (() => true) };
  });
  return import("../src/readers/sqlite.js");
}
afterEach(() => {
  vi.doUnmock("node:module");
  vi.doUnmock("node:child_process");
  vi.doUnmock("node:fs");
  vi.restoreAllMocks();
  opened.length = 0;
  calls.length = 0;
  plan = {};
});

const DB = "/some/sessions.db";
const sq = (m: Mod, engine: "node" | "child" | "cli" | "auto", sql = "SELECT 1", params: (string | number)[] = []) =>
  m.querySqlite(DB, sql, params, { engine });

describe("sqlite: the warning the reader keeps off the terminal", () => {
  it("swallows Node's experimental-SQLite warning in either spelling, passes every other on, and puts the emitter back", async () => {
    const { quiet } = await import("../src/readers/sqlite.js");
    const original = process.emitWarning;
    const passed = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const r = quiet(() => {
      process.emitWarning("SQLite is an experimental feature", "ExperimentalWarning");
      process.emitWarning("SQLite is an experimental feature", { type: "ExperimentalWarning" });
      process.emitWarning("something else", "DeprecationWarning");
      process.emitWarning("no type at all");
      return 42;
    });
    expect(r).toBe(42);
    expect(passed.mock.calls.map((c) => c[0])).toEqual(["something else", "no type at all"]);
    expect(process.emitWarning).toBe(passed);
    passed.mockRestore();
    expect(process.emitWarning).toBe(original);
  });
});

describe("sqlite: the in-process way in", () => {
  it("a Node without node:sqlite, or with one that has no DatabaseSync, has no in-process engine", async () => {
    const gone = await load({
      sqlite: () => {
        throw new Error("Cannot find module 'node:sqlite'");
      },
    });
    expect(gone.sqliteInProcess()).toBe(false);
    expect(sq(gone, "node")).toBeNull();
    const bare = await load({ sqlite: () => ({}) });
    expect(bare.sqliteInProcess()).toBe(false);
    expect(sq(bare, "node")).toBeNull();
  });

  it("opens the file read-only with the busy timeout, and turns BigInt and blobs into JSON", async () => {
    const m = await load({ sqlite: () => ({ DatabaseSync: FakeDb }) });
    expect(m.sqliteInProcess()).toBe(true);
    plan = { rows: [{ n: 12n, blob: new Uint8Array([1, 2]), s: "x", z: null }, 7, null, "row"] };
    expect(sq(m, "node", "SELECT ?", ["a"])).toEqual([{ n: 12, blob: null, s: "x", z: null }]);
    expect(opened).toEqual([{ file: DB, options: { readOnly: true, timeout: 2000 } }]);
  });

  it("a store that will not open, a PRAGMA that fails, a query that throws, a close that throws: rows or null, never an exception", async () => {
    const m = await load({ sqlite: () => ({ DatabaseSync: FakeDb }) });
    plan = { ctor: new Error("SQLITE_CANTOPEN") };
    expect(sq(m, "node")).toBeNull();
    // The PRAGMA is best effort; the close is too.
    plan = { exec: new Error("readonly"), close: new Error("already closed"), rows: [{ a: 1 }] };
    expect(sq(m, "node")).toEqual([{ a: 1 }]);
    plan = { all: new Error("SQLITE_BUSY") };
    expect(sq(m, "node")).toBeNull();
    // What is not an array is not a result.
    plan = { rows: { a: 1 } };
    expect(sq(m, "node")).toBeNull();
  });
});

describe("sqlite: the child and the CLI", () => {
  it("the child runs this node with --experimental-sqlite, read-only, and prints JSON; silence is no result", async () => {
    const m = await load({ sqlite: () => ({}), exec: () => "" });
    expect(sq(m, "child")).toBeNull();
    const [c] = calls;
    expect(c?.file).toBe(process.execPath);
    expect(c?.args.slice(0, 3)).toEqual(["--experimental-sqlite", "--no-warnings", "-e"]);
    expect(c?.args[3]).toContain("readOnly: true");
    expect(c?.args.slice(4)).toEqual([DB, "SELECT 1", "[]", "2000"]);
    const rows = await load({ sqlite: () => ({}), exec: () => '[{"x":1},5]' });
    expect(sq(rows, "child")).toEqual([{ x: 1 }]);
  });

  it("the CLI is asked read-only, gets no parameter it cannot write as a literal, and an empty print is an empty result", async () => {
    const m = await load({ sqlite: () => ({}), exec: () => "" });
    expect(sq(m, "cli", "SELECT ?", ["it's"])).toBeNull();
    expect(calls).toEqual([]);
    expect(sq(m, "cli", "SELECT ?", ["plain"])).toEqual([]);
    expect(calls[0]?.file).toBe("sqlite3");
    expect(calls[0]?.args).toEqual(["-readonly", "-json", DB, "SELECT 'plain'"]);
    const notRows = await load({ sqlite: () => ({}), exec: () => '{"x":1}' });
    expect(sq(notRows, "cli")).toBeNull();
  });

  it("a child or a CLI that cannot be run is no result either", async () => {
    const dead = await load({ sqlite: () => ({}) });
    expect(sq(dead, "child")).toBeNull();
    expect(sq(dead, "cli")).toBeNull();
    expect(calls.map((c) => c.file)).toEqual([process.execPath, "sqlite3"]);
    expect(dead.inlineParams("SELECT ?, ?", [1.5, "a b"])).toBe("SELECT 1.5, 'a b'");
  });

  it("auto tries each way in turn, and a file it cannot name or stat is read by none", async () => {
    const m = await load({ sqlite: () => ({}), exec: (file) => (file === "sqlite3" ? '[{"from":"cli"}]' : "") });
    expect(sq(m, "auto")).toEqual([{ from: "cli" }]);
    expect(calls.map((c) => c.file)).toEqual([process.execPath, "sqlite3"]);
    expect(m.querySqlite("", "SELECT 1")).toBeNull();
    const unstat = await load({
      exists: () => {
        throw new Error("EACCES");
      },
    });
    expect(sq(unstat, "auto")).toBeNull();
  });
});

/** A file that begins as a database does: SQLite's magic, a page size, and bytes 18 and 19,
 *  which say which journal it keeps (2 and 2 for WAL, 1 and 1 for a rollback journal). */
function header(dir: string, name: string, write: number, read: number): string {
  const b = Buffer.alloc(100);
  b.write("SQLite format 3\0", 0, "latin1");
  b.writeUInt16BE(4096, 16);
  b[18] = write;
  b[19] = read;
  const file = path.join(dir, name);
  writeFileSync(file, b);
  return file;
}
const uriOf = (file: string) => `${pathToFileURL(file).href}?immutable=1`;
/** What the in-process way opened, less its one probe of whether this Node takes a URI. */
const files = () => opened.map((o) => o.file).filter((f) => f !== "file::memory:");
const WAL_FRAMES = Buffer.alloc(4128); // a -wal header and one frame: a commit not yet in the file
const SHM = Buffer.alloc(32768);

describe("sqlite: the name each way in opens, and which goes first", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "sp-sqlite-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  /** The fakes, on the real file system: what lies beside a file is what is there. */
  const fake = (exec: (file: string, args: string[]) => string = () => "[]") =>
    load({ sqlite: () => ({ DatabaseSync: FakeDb }), exec, exists: existsSync });

  it("a WAL database with no -wal beside it is an immutable URI to all three, escaped; so is one with a leftover -shm or an empty -wal", async () => {
    const file = header(dir, "at rest #1.db", 2, 2);
    const uri = uriOf(file);
    expect(uri).toMatch(/^file:\/\/\/.*at%20rest%20%231\.db\?immutable=1$/);
    const m = await fake();
    plan = { rows: [{ n: 1 }] };
    expect(m.querySqlite(file, "SELECT 1", [], { engine: "node" })).toEqual([{ n: 1 }]);
    // Asked once whether this node:sqlite takes a URI, then opened by one.
    expect(opened).toEqual([
      { file: "file::memory:", options: { readOnly: true } },
      { file: uri, options: { readOnly: true, timeout: 2000 } },
    ]);
    expect(m.querySqlite(file, "SELECT 1", [], { engine: "child" })).toEqual([]);
    expect(calls[0]?.args.slice(4)).toEqual([uri, "SELECT 1", "[]", "2000"]);
    expect(m.querySqlite(file, "SELECT 1", [], { engine: "cli" })).toEqual([]);
    expect(calls[1]?.args).toEqual(["-readonly", "-json", uri, "SELECT 1"]);
    // The last connection to close deletes the -shm before the -wal: a -shm alone holds nothing.
    writeFileSync(`${file}-shm`, SHM);
    expect(m.querySqlite(file, "SELECT 1", [], { engine: "node" })).toEqual([{ n: 1 }]);
    rmSync(`${file}-shm`);
    writeFileSync(`${file}-wal`, "");
    expect(m.querySqlite(file, "SELECT 1", [], { engine: "node" })).toEqual([{ n: 1 }]);
    expect(files()).toEqual([uri, uri, uri]);
  });

  it("one whose -wal holds a commit, or whose empty -wal has its -shm, a rollback-journal one, one with a single byte at 2 and a short file are opened by their path", async () => {
    // A -wal with no -shm: a writer in exclusive locking mode, or a copy made with its -wal.
    const held = header(dir, "held.db", 2, 2);
    writeFileSync(`${held}-wal`, WAL_FRAMES);
    const open = header(dir, "open.db", 2, 2);
    writeFileSync(`${open}-wal`, "");
    writeFileSync(`${open}-shm`, SHM);
    const rollback = header(dir, "rollback.db", 1, 1);
    const half = header(dir, "half.db", 2, 1);
    const short = path.join(dir, "short.db");
    writeFileSync(short, "SQLite format 3\0");
    const m = await fake();
    plan = { rows: [] };
    for (const f of [held, open, rollback, half, short])
      expect(m.querySqlite(f, "SELECT 1", [], { engine: "node" }), f).toEqual([]);
    expect(opened.map((o) => o.file)).toEqual([held, open, rollback, half, short]);
  });

  it.runIf(process.platform !== "win32")(
    "a link to a WAL database is judged by what lies beside the file it points to, and beside the link",
    async () => {
      const real = path.join(dir, "real");
      const links = path.join(dir, "links");
      mkdirSync(real);
      mkdirSync(links);
      // Its app has the file open: SQLite keeps the -wal and -shm beside the file a link points to.
      const held = header(real, "held.db", 2, 2);
      writeFileSync(`${held}-wal`, WAL_FRAMES);
      writeFileSync(`${held}-shm`, SHM);
      // A build of SQLite that does not follow the link keeps them beside the link instead.
      header(real, "beside.db", 2, 2);
      writeFileSync(path.join(links, "beside.db-wal"), WAL_FRAMES);
      header(real, "idle.db", 2, 2);
      for (const f of ["held.db", "beside.db", "idle.db"]) symlinkSync(path.join(real, f), path.join(links, f));
      const m = await fake();
      plan = { rows: [] };
      for (const f of ["held.db", "beside.db", "idle.db"])
        expect(m.querySqlite(path.join(links, f), "SELECT 1", [], { engine: "node" }), f).toEqual([]);
      expect(files()).toEqual([
        path.join(links, "held.db"),
        path.join(links, "beside.db"),
        uriOf(path.join(links, "idle.db")),
      ]);
    },
  );

  it("on a Node whose node:sqlite takes no URI, the CLI reads it immutable first, and the others by its path after", async () => {
    const file = header(dir, "at-rest.db", 2, 2);
    const m = await fake((f) => (f === "sqlite3" ? '[{"from":"cli"}]' : ""));
    plan = { noUri: true, rows: [{ from: "node" }] };
    expect(m.querySqlite(file, "SELECT 1")).toEqual([{ from: "cli" }]);
    expect(calls).toEqual([{ file: "sqlite3", args: ["-readonly", "-json", uriOf(file), "SELECT 1"] }]);
    expect(files()).toEqual([]);
    // With no sqlite3 there, node:sqlite reads it by its path, as it did before.
    const noCli = await fake((f) => {
      if (f === "sqlite3") throw new Error("spawn sqlite3 ENOENT");
      return "";
    });
    expect(noCli.querySqlite(file, "SELECT 1")).toEqual([{ from: "node" }]);
    expect(files()).toEqual([file]);
  });

  it("on a Node with no node:sqlite in this process (20, or 22.12 unflagged), the CLI's URI goes first and the child's path after", async () => {
    const file = header(dir, "at-rest.db", 2, 2);
    const m = await load({
      sqlite: () => {
        throw new Error("No such built-in module: node:sqlite");
      },
      exec: (f) => {
        if (f === "sqlite3") throw new Error("spawn sqlite3 ENOENT");
        return '[{"from":"child"}]';
      },
      exists: existsSync,
    });
    expect(m.querySqlite(file, "SELECT 1")).toEqual([{ from: "child" }]);
    expect(calls.map((c) => [c.file, c.file === "sqlite3" ? c.args[2] : c.args[4]])).toEqual([
      ["sqlite3", uriOf(file)],
      [process.execPath, file],
    ]);
  });

  it("a database at rest that no way in reads is no read, and none opens it by its path", async () => {
    const file = header(dir, "no-table.db", 2, 2);
    const m = await fake(() => {
      throw new Error("no such table: conversation_summaries");
    });
    plan = { all: new Error("no such table: conversation_summaries") };
    expect(m.querySqlite(file, "SELECT 1")).toBeNull();
    expect(files()).toEqual([uriOf(file)]);
    expect(calls.map((c) => (c.file === "sqlite3" ? c.args[2] : c.args[4]))).toEqual([uriOf(file), uriOf(file)]);
  });

  it("a read the file changed under is made again: immutable while it rests, by its path once its app has it open; changed twice, it is no read", async () => {
    const file = header(dir, "busy.db", 2, 2);
    const uri = uriOf(file);
    const m = await fake();
    // An app opens it, commits and checkpoints into the file, and closes, all during the first read.
    let checkpoints = 1;
    plan = {
      rows: [{ n: 1 }],
      during: () => {
        if (checkpoints-- > 0) appendFileSync(file, Buffer.alloc(4096));
      },
    };
    expect(m.querySqlite(file, "SELECT 1", [], { engine: "node" })).toEqual([{ n: 1 }]);
    expect(files()).toEqual([uri, uri]);
    // It opens it during the read and still has it open: the read is made again by the path.
    opened.length = 0;
    plan = { rows: [{ n: 2 }], during: () => writeFileSync(`${file}-wal`, WAL_FRAMES) };
    expect(m.querySqlite(file, "SELECT 1", [], { engine: "node" })).toEqual([{ n: 2 }]);
    expect(files()).toEqual([uri, file]);
    rmSync(`${file}-wal`);
    // Written to under both reads: no rows, rather than rows torn between two states of the file.
    opened.length = 0;
    plan = { rows: [{ n: 3 }], during: () => appendFileSync(file, Buffer.alloc(4096)) };
    expect(m.querySqlite(file, "SELECT 1", [], { engine: "node" })).toBeNull();
    expect(files()).toEqual([uri, uri]);
  });

  it.runIf(process.platform !== "win32")(
    "a WAL database whose -wal can't be stat'ed is opened by its path, and one gone under the read is read again",
    async () => {
      const file = header(dir, "loop.db", 2, 2);
      symlinkSync("loop.db-wal", `${file}-wal`); // a link to itself: stat says ELOOP
      const m = await fake();
      plan = { rows: [] };
      expect(m.querySqlite(file, "SELECT 1", [], { engine: "node" })).toEqual([]);
      expect(files()).toEqual([file]);
      rmSync(`${file}-wal`);
      opened.length = 0;
      plan = { rows: [{ n: 1 }], during: () => rmSync(file, { force: true }) };
      expect(m.querySqlite(file, "SELECT 1", [], { engine: "node" })).toEqual([{ n: 1 }]);
      expect(files()).toEqual([uriOf(file), file]);
    },
  );

  it("a Windows UNC path gets no immutable URI, since SQLite refuses its server as an authority", async () => {
    const { immutableUri } = await import("../src/readers/sqlite.js");
    expect(immutableUri("\\\\fileserver\\home\\u\\AppData\\Roaming\\devin\\cli\\sessions.db", true)).toBeNull();
    expect(immutableUri("//fileserver/home/u/sessions.db", true)).toBeNull();
    expect(immutableUri("C:\\Users\\u\\.gemini\\antigravity\\conversation_summaries.db", true)).toMatch(
      /\?immutable=1$/,
    );
    const unix = path.join(os.tmpdir(), "x y.db");
    expect(immutableUri(unix, false)).toBe(uriOf(unix));
  });
});
