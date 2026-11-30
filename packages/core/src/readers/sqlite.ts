// SPDX-License-Identifier: Apache-2.0
// Read-only SQLite, for a harness that keeps its sessions in a database instead of a
// JSONL file. Three ways in, tried in order, because `node:sqlite` does not exist on
// Node 20 (the floor this package builds for) and is behind --experimental-sqlite on
// 22.5–22.12:
//   "node"   in this process, through createRequire — no static import, so the bundle
//            still loads on a Node without the module;
//   "child"  one `node --experimental-sqlite -e …` run through execFileSync: no shell,
//            arguments passed as argv, a short timeout;
//   "cli"    the `sqlite3` binary, when it is on PATH and every parameter is a plain
//            scalar that can be written as a literal.
// Every path opens the file read-only, is bounded in time, and returns null instead of
// throwing: a database that is busy, missing, locked or unreadable costs the caller
// nothing but an empty read. A WAL database with no -wal beside it (its app closed) is
// opened immutable where a way in takes a URI, so the read creates no file beside it
// (see querySqlite).
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type SqliteParam = string | number;
export type SqliteRow = Record<string, unknown>;
export type SqliteEngine = "auto" | "node" | "child" | "cli";

export interface SqliteOptions {
  /** Busy timeout and the child's wall clock, in ms (default 2000). */
  timeoutMs?: number;
  /** Force one way in; "auto" tries node, then child, then cli (default). */
  engine?: SqliteEngine;
  /** Largest reply a child or the CLI may print (default 32 MB). */
  maxBuffer?: number;
}

interface Statement {
  all(...params: SqliteParam[]): unknown[];
}
interface Db {
  prepare(sql: string): Statement;
  exec(sql: string): void;
  close(): void;
}
type DbCtor = new (path: string, options?: Record<string, unknown>) => Db;

/** `node:sqlite` is still experimental, and Node says so on stderr the first time it is
 *  used. A reader has no business writing to a harness's terminal, so that one warning
 *  is swallowed while the module is loaded and used — nothing else is, and the original
 *  emitter is back before this returns. (The child path passes --no-warnings instead.)
 *  Exported for its test: Node emits that warning once per process. */
export function quiet<T>(fn: () => T): T {
  const original = process.emitWarning;
  try {
    process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
      const kind = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
      if (kind === "ExperimentalWarning" && /sqlite/i.test(String(warning))) return;
      (original as (...a: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    return fn();
  } finally {
    process.emitWarning = original;
  }
}

let ctorCache: DbCtor | null | undefined;
/** `node:sqlite` if this Node has it; null if it does not (Node 20, or 22.x unflagged). */
function dbCtor(): DbCtor | null {
  if (ctorCache !== undefined) return ctorCache;
  ctorCache = null;
  try {
    const req = createRequire(import.meta.url);
    const m = quiet(() => req("node:sqlite")) as { DatabaseSync?: unknown };
    if (typeof m?.DatabaseSync === "function") ctorCache = m.DatabaseSync as DbCtor;
  } catch {}
  return ctorCache;
}

/** SQLite gives back strings, numbers, null, BigInt and Uint8Array; the protocol takes JSON. */
function plain(row: unknown): SqliteRow | null {
  if (!row || typeof row !== "object") return null;
  const out: SqliteRow = {};
  for (const [k, v] of Object.entries(row as SqliteRow)) {
    if (typeof v === "bigint") out[k] = Number(v);
    else if (v instanceof Uint8Array) out[k] = null;
    else out[k] = v;
  }
  return out;
}
const rows = (v: unknown): SqliteRow[] | null => {
  if (!Array.isArray(v)) return null;
  const out: SqliteRow[] = [];
  for (const r of v) {
    const p = plain(r);
    if (p) out.push(p);
  }
  return out;
};

function viaNode(file: string, sql: string, params: SqliteParam[], o: Required<SqliteOptions>): SqliteRow[] | null {
  const C = dbCtor();
  if (!C) return null;
  let db: Db;
  try {
    db = quiet(() => new C(file, { readOnly: true, timeout: o.timeoutMs }));
  } catch {
    return null;
  }
  try {
    try {
      db.exec(`PRAGMA busy_timeout = ${Math.round(o.timeoutMs)}`);
    } catch {}
    return quiet(() => rows(db.prepare(sql).all(...params)));
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {}
  }
}

/** Runs in a child Node, with the file, the SQL, the parameters and the timeout as argv. */
const CHILD = `const { DatabaseSync } = require("node:sqlite");
const [, file, sql, params, ms] = process.argv;
const db = new DatabaseSync(file, { readOnly: true, timeout: Number(ms) });
try { db.exec("PRAGMA busy_timeout = " + Number(ms)); } catch {}
const out = db.prepare(sql).all(...JSON.parse(params));
db.close();
process.stdout.write(JSON.stringify(out));`;

function viaChild(file: string, sql: string, params: SqliteParam[], o: Required<SqliteOptions>): SqliteRow[] | null {
  try {
    const out = execFileSync(
      process.execPath,
      ["--experimental-sqlite", "--no-warnings", "-e", CHILD, file, sql, JSON.stringify(params), String(o.timeoutMs)],
      {
        encoding: "utf8",
        timeout: o.timeoutMs + 3000,
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: o.maxBuffer,
        windowsHide: true,
      },
    );
    return rows(JSON.parse(out || "null"));
  } catch {
    return null;
  }
}

/** A parameter safe to write into SQL as a literal: no quote, no backslash, no newline. */
const SAFE = /^[A-Za-z0-9 ._:@/+-]{0,256}$/;
export function inlineParams(sql: string, params: SqliteParam[]): string | null {
  if (sql.includes("'")) return null; // a literal in the SQL would make the `?` count a guess
  const holes = sql.split("?").length - 1;
  if (holes !== params.length) return null;
  let i = 0;
  let bad = false;
  const out = sql.replace(/\?/g, () => {
    const p = params[i++];
    if (typeof p === "number") {
      if (!Number.isFinite(p)) {
        bad = true;
        return "NULL";
      }
      return String(p);
    }
    if (typeof p !== "string" || !SAFE.test(p)) {
      bad = true;
      return "NULL";
    }
    return `'${p}'`;
  });
  return bad ? null : out;
}

function viaCli(file: string, sql: string, params: SqliteParam[], o: Required<SqliteOptions>): SqliteRow[] | null {
  const text = inlineParams(sql, params);
  if (!text) return null;
  try {
    const out = execFileSync("sqlite3", ["-readonly", "-json", file, text], {
      encoding: "utf8",
      timeout: o.timeoutMs + 3000,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: o.maxBuffer,
      windowsHide: true,
    }).trim();
    if (!out) return [];
    return rows(JSON.parse(out));
  } catch {
    return null;
  }
}

type Way = typeof viaNode;

let uriCache: boolean | undefined;
/** Does this Node's node:sqlite open a `file:` URI? From 22.15 and 24.0 it does. An older one
 *  takes "file::memory:" for the name of a file, and a read-only open of a file that is not
 *  there fails and creates nothing. The child is this same Node; the sqlite3 CLI takes one. */
function takesUri(): boolean {
  if (uriCache !== undefined) return uriCache;
  uriCache = false;
  const C = dbCtor();
  if (C) {
    try {
      quiet(() => new C("file::memory:", { readOnly: true })).close();
      uriCache = true;
    } catch {}
  }
  return uriCache;
}

/** Header bytes 18 and 19 both 2: a database in WAL mode. */
function walMode(file: string): boolean {
  const head = new Uint8Array(20);
  try {
    const fd = openSync(file, "r");
    try {
      if (readSync(fd, head, 0, 20, 0) < 20) return false;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  return head[18] === 2 && head[19] === 2;
}

/** A WAL database and what lies beside it, under the name it was given and the one it resolves
 *  to (SQLite on Unix names its -wal and -shm after the file a link points to; where it does
 *  not follow links, after the name): a `stamp` that a write to the file, and a connection
 *  opening it, changes. `rest`: the file holds every commit. A connection that has read the
 *  database holds a -wal until the last one closes, and a commit stays in the -wal until a
 *  checkpoint copies it into the file; so there is no -wal, or an empty one with no -shm. (A
 *  -shm with no -wal is a leftover that holds nothing: the last connection to close deletes the
 *  -shm before the -wal.) Null when the file can't be stat'ed. */
function sides(file: string): { stamp: string; rest: boolean } | null {
  try {
    const f = statSync(file);
    const parts = [`${f.dev}:${f.ino}:${f.size}:${f.mtimeMs}:${f.ctimeMs}`];
    let rest = true;
    for (const name of new Set([path.resolve(file), realpathSync.native(file)])) {
      const wal = statSync(`${name}-wal`, { throwIfNoEntry: false });
      const shm = existsSync(`${name}-shm`);
      if (wal && (wal.size > 0 || shm)) rest = false;
      parts.push(`${wal ? wal.size : "-"}:${shm}`);
    }
    return { stamp: parts.join("|"), rest };
  } catch {
    return null;
  }
}

/** The name an immutable open of `file` takes, or null where SQLite takes none: a Windows UNC
 *  path (`\\server\share\…`), whose URI names the server as its authority, which SQLite
 *  refuses. Exported for its test; `windows` is the platform's. */
export function immutableUri(file: string, windows = process.platform === "win32"): string | null {
  if (windows && /^[\\/]{2}/.test(path.win32.resolve(file))) return null;
  return `${pathToFileURL(file).href}?immutable=1`;
}

/** One read-only query. Null means "could not read it", never an exception.
 *
 *  A WAL database whose file holds every commit is read immutable, first by each way in that
 *  takes a URI: opened by its path it would gain a -shm and an empty -wal (node:sqlite), or not
 *  open at all (macOS's sqlite3, or any way in, in a folder it can't write). An immutable read
 *  takes no lock, so an app may open the database meanwhile and checkpoint into the file: its
 *  rows count only if the file and what lies beside it are as they were, and if not it is read
 *  once more, by its path if the app has it open now; changed a second time, it is no read. A
 *  way in that takes no URI (node:sqlite before Node 22.15) reads it by its path, after those
 *  that do. Anything else is opened by its path, as it always was: a writer may have it open,
 *  and only a locking read sees its last commit. */
export function querySqlite(
  file: string,
  sql: string,
  params: SqliteParam[] = [],
  opts: SqliteOptions = {},
): SqliteRow[] | null {
  const o: Required<SqliteOptions> = {
    timeoutMs: opts.timeoutMs ?? 2000,
    engine: opts.engine ?? "auto",
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
  };
  if (!file) return null;
  try {
    if (!existsSync(file)) return null;
  } catch {
    return null;
  }
  const ways: readonly Way[] =
    o.engine === "auto"
      ? [viaNode, viaChild, viaCli]
      : o.engine === "node"
        ? [viaNode]
        : o.engine === "child"
          ? [viaChild]
          : [viaCli];
  for (let pass = 0; pass < 2; pass++) {
    const was = walMode(file) ? sides(file) : null;
    const uri = was?.rest ? immutableUri(file) : null;
    const nameFor = (way: Way): string => (uri && (way === viaCli || takesUri()) ? uri : file);
    let moved = false;
    for (const way of [...ways.filter((w) => nameFor(w) !== file), ...ways.filter((w) => nameFor(w) === file)]) {
      const name = nameFor(way);
      const r = way(name, sql, params, o);
      if (!r) continue;
      if (name === file || sides(file)?.stamp === was?.stamp) return r;
      moved = true;
      break;
    }
    if (!moved) return null;
  }
  return null;
}

/** Is `node:sqlite` in this process? (Tests skip what they cannot set up.) */
export const sqliteInProcess = (): boolean => dbCtor() !== null;
