// SPDX-License-Identifier: Apache-2.0
// The read-only reader on real stores, on every engine this machine has, and what each
// leaves beside the file: a WAL-mode store that no connection has open (its app closed, as
// it is while `sessionpipe backfill` or an install reads Antigravity's summaries), one with
// a leftover -shm, one a writer holds with commits not yet checkpointed into the file (also
// read through a link, and held in exclusive locking mode, with no -shm), a copy made with
// its -wal, and a rollback-journal one. The branches are faked in sqlite.test.ts; this
// proves what the engines do with the name.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { querySqlite, sqliteInProcess } from "../src/readers/sqlite.js";

type Db = { exec(sql: string): void; prepare(sql: string): { all(): unknown[] }; close(): void };
const Database = sqliteInProcess()
  ? (createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string, o?: object) => Db }).DatabaseSync
  : null;
const sqlite3Cli = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
})();
const ENGINES = ["node", "child", "cli"] as const;
const ROWS = "SELECT id FROM t ORDER BY id";

/** A store from SQL: node:sqlite where this Node has it, else the sqlite3 CLI. Either way its
 *  one connection closes at the end, which leaves a WAL store with no -wal or -shm. (macOS's
 *  sqlite3 keeps a WAL store's -wal and -shm when it closes, persist_wal being its default; told
 *  not to, it removes them as Antigravity's SQLite does.) */
function make(file: string, sql: string): boolean {
  if (Database) {
    const db = new Database(file);
    db.exec(sql);
    db.close();
    return true;
  }
  if (!sqlite3Cli) return false;
  execFileSync("sqlite3", [file], {
    input: `.filectrl persist_wal 0\n${sql}`,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 30_000,
  });
  return true;
}
/** Bytes 18 and 19 of the header: 2 and 2 for WAL, 1 and 1 for a rollback journal. */
function journal(file: string): number[] {
  const b = Buffer.alloc(20);
  const fd = openSync(file, "r");
  try {
    readSync(fd, b, 0, 20, 0);
  } finally {
    closeSync(fd);
  }
  return [b[18] as number, b[19] as number];
}

let dir: string;
let probe: string;
let plain: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "sp-wal-"));
  probe = mkdtempSync(path.join(os.tmpdir(), "sp-wal-probe-"));
  plain = path.join(probe, "plain.db");
  make(plain, "CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('x');");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(probe, { recursive: true, force: true });
});
/** The engines this machine has: those that read a rollback store, in a folder of its own. */
const engines = (): Set<string> => new Set(ENGINES.filter((engine) => querySqlite(plain, ROWS, [], { engine })));
/** Does this Node's node:sqlite open a file: URI? From 22.15 it does; before, it takes one for a path. */
function takesUri(): boolean {
  if (!Database) return false;
  try {
    new Database(`${pathToFileURL(plain).href}?mode=ro`, { readOnly: true }).close();
    return true;
  } catch {
    return false;
  }
}

/** The engines that open a store at rest immutable: the CLI, and node:sqlite where it takes a URI. */
const immutable = (have: Set<string>, uri: boolean) => ENGINES.filter((e) => have.has(e) && (e === "cli" || uri));

describe("sqlite on real stores: nothing is left beside the file", () => {
  it("a WAL store no connection has open is read whole by each engine, and keeps no -shm or -wal", (ctx) => {
    const db = path.join(dir, "conversation_summaries.db");
    if (!make(db, "PRAGMA journal_mode=WAL; CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('a'), ('b');")) ctx.skip();
    expect(journal(db)).toEqual([2, 2]);
    expect(readdirSync(dir)).toEqual(["conversation_summaries.db"]);
    const ways = immutable(engines(), takesUri());
    // A node:sqlite before 22.15 takes no URI, and reads it by its path as it always did (below).
    if (!ways.length) ctx.skip();
    for (const engine of ways) {
      expect(querySqlite(db, ROWS, [], { engine }), engine).toEqual([{ id: "a" }, { id: "b" }]);
      // Opened by its path, node:sqlite would leave a 32 KB -shm and an empty -wal here.
      expect(readdirSync(dir), engine).toEqual(["conversation_summaries.db"]);
    }
    expect(querySqlite(db, ROWS)).toEqual([{ id: "a" }, { id: "b" }]);
    expect(readdirSync(dir)).toEqual(["conversation_summaries.db"]);
  });

  it("a WAL store with a leftover -shm and no -wal is read the same way, and gains no -wal", (ctx) => {
    const db = path.join(dir, "summaries.db");
    if (!make(db, "PRAGMA journal_mode=WAL; CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('a');")) ctx.skip();
    writeFileSync(`${db}-shm`, Buffer.alloc(32768));
    const ways = immutable(engines(), takesUri());
    if (!ways.length) ctx.skip();
    for (const engine of ways) expect(querySqlite(db, ROWS, [], { engine }), engine).toEqual([{ id: "a" }]);
    expect(readdirSync(dir).sort()).toEqual(["summaries.db", "summaries.db-shm"]);
  });

  it("a node:sqlite that takes no URI still reads a store at rest, by its path, as it did before", (ctx) => {
    if (!Database || takesUri()) ctx.skip();
    const db = path.join(dir, "summaries.db");
    make(db, "PRAGMA journal_mode=WAL; CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('a');");
    expect(querySqlite(db, ROWS, [], { engine: "node" })).toEqual([{ id: "a" }]);
    expect(querySqlite(db, ROWS, [], { engine: "child" })).toEqual([{ id: "a" }]);
  });

  // Opened by its path, this one is no read at all: SQLite must make the -shm first, and says
  // "attempt to write a readonly database". (Root may write anyway; the read holds either way.)
  it.runIf(process.platform !== "win32")("a WAL store in a folder that cannot be written is read too", (ctx) => {
    const db = path.join(dir, "summaries.db");
    if (!make(db, "PRAGMA journal_mode=WAL; CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('a');")) ctx.skip();
    const ways = immutable(engines(), takesUri());
    chmodSync(dir, 0o555);
    try {
      for (const engine of ways) expect(querySqlite(db, ROWS, [], { engine }), engine).toEqual([{ id: "a" }]);
      expect(readdirSync(dir)).toEqual(["summaries.db"]);
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  it.runIf(Database !== null)(
    "a WAL store a writer has open is read by its path, with the commits only its -wal holds",
    () => {
      const db = path.join(dir, "live.db");
      const writer = new (Database as NonNullable<typeof Database>)(db);
      try {
        writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (id TEXT);");
        writer.exec("INSERT INTO t VALUES ('a'); INSERT INTO t VALUES ('b');");
        const files = readdirSync(dir).sort();
        expect(files).toEqual(["live.db", "live.db-shm", "live.db-wal"]);
        expect(statSync(`${db}-wal`).size).toBeGreaterThan(0);
        // The file itself holds neither the table nor its rows yet: an immutable read finds no table.
        if (takesUri()) {
          const imm = new (Database as NonNullable<typeof Database>)(`${pathToFileURL(db).href}?immutable=1`, {
            readOnly: true,
          });
          try {
            expect(() => imm.prepare(ROWS).all()).toThrow(/no such table/);
          } finally {
            imm.close();
          }
        }
        const have = engines();
        for (const engine of ENGINES) {
          if (!have.has(engine)) continue;
          expect(querySqlite(db, ROWS, [], { engine }), engine).toEqual([{ id: "a" }, { id: "b" }]);
          expect(readdirSync(dir).sort(), engine).toEqual(files);
        }
      } finally {
        writer.close();
      }
      // The writer was the last connection: closing it checkpointed the -wal and removed both files.
      expect(readdirSync(dir)).toEqual(["live.db"]);
    },
  );

  it.runIf(Database !== null && process.platform !== "win32")(
    "read through a link, a WAL store a writer holds is read by its path, with the commits only its -wal holds",
    () => {
      const db = path.join(dir, "live.db");
      const link = path.join(probe, "summaries.db");
      const writer = new (Database as NonNullable<typeof Database>)(db);
      try {
        writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (id TEXT);");
        writer.exec("INSERT INTO t VALUES ('a'); INSERT INTO t VALUES ('b');");
        // SQLite keeps the -wal and the -shm beside the file the link points to, not the link.
        symlinkSync(db, link);
        const have = engines();
        for (const engine of ENGINES) {
          if (!have.has(engine)) continue;
          expect(querySqlite(link, ROWS, [], { engine }), engine).toEqual([{ id: "a" }, { id: "b" }]);
        }
        expect(readdirSync(probe).sort()).toEqual(["plain.db", "summaries.db"]);
      } finally {
        writer.close();
      }
    },
  );

  it.runIf(Database !== null && process.platform !== "win32")(
    "a copy made with its -wal and no -shm is read by its path, with the commits its -wal holds",
    () => {
      const src = path.join(probe, "src.db");
      const db = path.join(dir, "copy.db");
      const writer = new (Database as NonNullable<typeof Database>)(src);
      try {
        writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (id TEXT);");
        writer.exec("INSERT INTO t VALUES ('a'); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO t VALUES ('b');");
        copyFileSync(src, db);
        copyFileSync(`${src}-wal`, `${db}-wal`);
      } finally {
        writer.close();
      }
      expect(statSync(`${db}-wal`).size).toBeGreaterThan(0);
      const have = engines();
      for (const engine of ENGINES) {
        if (!have.has(engine)) continue;
        // The file alone holds 'a'; 'b' is only in the -wal. (The read makes a -shm, as before.)
        expect(querySqlite(db, ROWS, [], { engine }), engine).toEqual([{ id: "a" }, { id: "b" }]);
      }
    },
  );

  it.runIf(Database !== null && process.platform !== "win32")(
    "a writer in exclusive locking mode keeps a -wal and no -shm: its store is never read as the file alone",
    () => {
      const db = path.join(dir, "x.db");
      make(db, "PRAGMA journal_mode=WAL; CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('a');");
      const writer = new (Database as NonNullable<typeof Database>)(db);
      try {
        writer.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA wal_autocheckpoint=0; INSERT INTO t VALUES ('b');");
        expect(readdirSync(dir).sort()).toEqual(["x.db", "x.db-wal"]);
        const have = engines();
        for (const engine of ENGINES) {
          if (!have.has(engine)) continue;
          // Busy (null), or what the writer committed; the file alone would say ['a'].
          const rows = querySqlite(db, ROWS, [], { engine, timeoutMs: 200 });
          expect(rows === null || rows.length === 2, `${engine}: ${JSON.stringify(rows)}`).toBe(true);
        }
      } finally {
        writer.close();
      }
    },
  );

  it("a rollback-journal store is read by its path, as before, and keeps no journal", (ctx) => {
    const db = path.join(dir, "sessions.db");
    if (!make(db, "CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('a');")) ctx.skip();
    expect(journal(db)).toEqual([1, 1]);
    const have = engines();
    for (const engine of ENGINES) {
      if (have.has(engine)) expect(querySqlite(db, ROWS, [], { engine }), engine).toEqual([{ id: "a" }]);
      expect(readdirSync(dir), engine).toEqual(["sessions.db"]);
    }
  });
});
