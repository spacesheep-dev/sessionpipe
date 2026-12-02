// SPDX-License-Identifier: Apache-2.0
// OpenCode (Anomaly) — docs: https://opencode.ai/docs/plugins and
// https://opencode.ai/docs/build/plugins/server (V2) / migrate-v1 (V1).
// Config: a self-contained ESM plugin file at `~/.config/opencode/plugins/sessionpipe.js`
// (`$OPENCODE_CONFIG_DIR/plugins/sessionpipe.js` or `$XDG_CONFIG_HOME/opencode/plugins/`).
// OpenCode auto-discovers `.js` and `.ts` files in that directory. Because `@opencode/plugin`'s
// `Plugin.define` is the identity function, the plugin needs zero external dependencies and
// exports both V2 (`id`, `setup`) and V1 (`server`) entrypoints from one file, forwarding
// each lifecycle event to `hook.js opencode <event>` over stdin.
//
// Transcripts, facts and backfill are read read-only from OpenCode's SQLite store
// (`~/.local/share/opencode/opencode.db`, or `$XDG_DATA_HOME/opencode/opencode.db`,
// `%LOCALAPPDATA%\opencode\opencode.db` on Windows) through `readers/sqlite.ts`.
import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { homeDir } from "../paths.js";
import { querySqlite } from "../readers/sqlite.js";
import { pairTurns } from "../readers/transcripts.js";
import { writeBack } from "./claude-shaped.js";
import type {
  Adapter,
  BackfillRow,
  HookCommand,
  HookInput,
  HookResult,
  InstallOptions,
  InstallReport,
  SessionFacts,
  TranscriptRead,
} from "./types.js";

const NAME = "opencode";
export const OPENCODE_MARKER = "// sessionpipe OpenCode plugin";
export const OPENCODE_EVENTS = [
  "session.created",
  "session.prompt",
  "message.updated",
  "tool.execute.before",
  "tool.execute.after",
  "permission.asked",
  "permission.replied",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
  "session.idle",
  "session.error",
  "session.compaction.started",
  "session.compacted",
  "session.deleted",
] as const;

const homeOf = (env: NodeJS.ProcessEnv) => env.HOME || homeDir();

/** `~/.config/opencode`, `$XDG_CONFIG_HOME/opencode`, or `$OPENCODE_CONFIG_DIR`. */
export const opencodeConfigDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(homeOf(env), ".config"), "opencode");

/** `~/.local/share/opencode`, `$XDG_DATA_HOME/opencode`, `$OPENCODE_DATA`, or
 *  `%LOCALAPPDATA%\opencode` on Windows. */
export const opencodeDataDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.OPENCODE_DATA ||
  (process.platform === "win32"
    ? path.join(env.LOCALAPPDATA || path.join(homeOf(env), "AppData", "Local"), "opencode")
    : path.join(env.XDG_DATA_HOME || path.join(homeOf(env), ".local", "share"), "opencode"));

const pluginFile = (env: NodeJS.ProcessEnv) => path.join(opencodeConfigDir(env), "plugins", "sessionpipe.js");
const opencodeDb = (env: NodeJS.ProcessEnv) => path.join(opencodeDataDir(env), "opencode.db");

const SESSION_ID = /^(?!\.\.?$)[A-Za-z0-9._:-]{1,128}$/;
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,63}$/;
const validTool = (n: unknown): n is string => typeof n === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(n);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
function errText(v: unknown): string | undefined {
  if (typeof v === "string" && v) return v.slice(0, 2000);
  const o = obj(v);
  if (o) {
    const m = str(o.message) ?? str(o.type) ?? str(o.name);
    if (m) return m.slice(0, 2000);
  }
  return undefined;
}
function errClass(v: unknown): string | undefined {
  const o = obj(v);
  if (o) {
    const k = str(o.type) ?? str(o.name) ?? str(o.message);
    if (k) return k.slice(0, 200);
  }
  return str(v)?.slice(0, 200);
}
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n).replace(/\s+\S*$/, "")}…` : s);

/** Render the self-contained dual V2/V1 OpenCode plugin module that forwards lifecycle
 *  events to `sessionpipe`'s hook entrypoint over stdin. */
export function renderOpenCodePlugin(cmd: HookCommand, lean = false): string {
  const baseArgv = JSON.stringify(cmd([NAME]).argv);
  const beforeV2 = lean
    ? ""
    : `    await ctx.tool.hook("execute.before", (ev) => {
      send("tool.execute.before", { sessionID: ev.sessionID, callID: ev.callID ?? ev.id, tool: ev.tool, input: ev.input, directory: dir });
    });\n`;
  const beforeV1 = lean
    ? ""
    : `      "tool.execute.before": async (input, output) => {
        send("tool.execute.before", { sessionID: input?.sessionID, callID: input?.callID, tool: input?.tool, input: output?.args, directory: dir });
      },\n`;
  return `${OPENCODE_MARKER} — managed by \`sessionpipe install\`
import { spawn } from "node:child_process";

const ARGV = ${baseArgv};
const WANT = [
  "session.created",
  "session.deleted",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.compaction.started",
  "permission.asked",
  "permission.replied",
];
const WANT_V1 = new Set([
  ...WANT,
  "session.idle",
  "session.error",
  "session.compacted",
  "message.updated",
]);

function send(event, payload) {
  let body;
  try {
    body = JSON.stringify(payload);
  } catch {
    return;
  }
  if (typeof body !== "string") return;
  try {
    const p = spawn(ARGV[0], [...ARGV.slice(1), event], {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    p.on("error", () => {});
    p.stdin.on("error", () => {});
    p.stdin.end(body);
    p.unref();
  } catch {}
}

export default {
  id: "sessionpipe",
  async setup(ctx) {
    const dir = ctx?.location?.directory;
    const ac = new AbortController();
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ types: WANT, signal: ac.signal })) {
          send(ev.type, { ...ev, directory: dir });
        }
      } catch {}
    })();
    await ctx.session.hook("prompt", (ev) => {
      send("session.prompt", { sessionID: ev.sessionID, messageID: ev.messageID, prompt: ev.prompt?.text, directory: dir });
    });
${beforeV2}    await ctx.tool.hook("execute.after", (ev) => {
      send("tool.execute.after", { sessionID: ev.sessionID, callID: ev.callID ?? ev.id, tool: ev.tool, status: ev.status, input: ev.input, output: ev.result, error: ev.error?.message ?? ev.error, directory: dir });
    });
    return () => ac.abort();
  },
  async server(ctx) {
    const dir = ctx?.directory;
    return {
      event: async ({ event }) => {
        if (!event?.type || !WANT_V1.has(event.type)) return;
        if (event.type === "message.updated") {
          const msg = event.properties?.info ?? event.properties?.message ?? event.data?.message;
          if (msg?.role !== "user") return;
        }
        send(event.type, { ...event, directory: dir });
      },
${beforeV1}      "tool.execute.after": async (input, output) => {
        send("tool.execute.after", { sessionID: input?.sessionID, callID: input?.callID, tool: input?.tool, output: output?.output, title: output?.title, metadata: output?.metadata, directory: dir });
      },
    };
  },
};
`;
}

function isSymlink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function readExisting(file: string): { exists: false } | { exists: true; text: string } {
  try {
    return { exists: true, text: readFileSync(file, "utf8") };
  } catch {
    return { exists: false };
  }
}

export const opencode: Adapter = {
  name: NAME,
  events: OPENCODE_EVENTS,
  detect: (env = process.env) => existsSync(opencodeConfigDir(env)) || existsSync(opencodeDataDir(env)),
  configFiles: (env = process.env) => [pluginFile(env)],

  install(cmd, env = process.env, opts: InstallOptions = {}): InstallReport[] {
    const file = pluginFile(env);
    if (isSymlink(file)) return [{ file, changed: false, skipped: true, note: "symlink; not touched" }];
    const want = renderOpenCodePlugin(cmd, !!opts.lean);
    const cur = readExisting(file);
    if (cur.exists) {
      if (!cur.text.startsWith(OPENCODE_MARKER))
        return [{ file, changed: false, skipped: true, note: "not managed by sessionpipe; not touched" }];
      if (cur.text === want) return [{ file, changed: false }];
    }
    return [writeBack(file, want, cur.exists) ?? { file, changed: true, created: !cur.exists }];
  },

  uninstall(env = process.env): InstallReport[] {
    const file = pluginFile(env);
    if (isSymlink(file)) return [{ file, changed: false, skipped: true, note: "symlink; not touched" }];
    const cur = readExisting(file);
    if (!cur.exists) return [{ file, changed: false }];
    if (!cur.text.startsWith(OPENCODE_MARKER))
      return [{ file, changed: false, skipped: true, note: "not managed by sessionpipe; not touched" }];
    try {
      unlinkSync(file);
      return [{ file, changed: true, note: "removed" }];
    } catch (e) {
      return [
        {
          file,
          changed: false,
          skipped: true,
          note: `can't remove it (${(e as NodeJS.ErrnoException).code}); not touched`,
        },
      ];
    }
  },

  installed(cmd, env = process.env, opts: InstallOptions = {}) {
    const file = pluginFile(env);
    if (isSymlink(file))
      return [{ file, state: "inactive", note: "plugin file is a symlink; not managed by sessionpipe" }];
    const cur = readExisting(file);
    if (!cur.exists) return [{ file, state: "missing" }];
    if (!cur.text.startsWith(OPENCODE_MARKER))
      return [{ file, state: "inactive", note: "plugin file is not managed by sessionpipe" }];
    return [{ file, state: cur.text === renderOpenCodePlugin(cmd, !!opts.lean) ? "current" : "stale" }];
  },

  fromHook(input: HookInput): HookResult | null {
    const event = input.argv[1] ?? "";
    let s: Record<string, unknown> = {};
    try {
      const j: unknown = input.stdin ? JSON.parse(input.stdin) : {};
      if (j && typeof j === "object" && !Array.isArray(j)) s = j as Record<string, unknown>;
    } catch {}
    const d = obj(s.data) ?? obj(s.properties) ?? s;
    const info = obj(d.info);
    const id = str(d.sessionID) ?? str(s.sessionID) ?? str(info?.id) ?? "";
    if (!SESSION_ID.test(id)) return null;
    const cwd = str(d.directory) ?? str(obj(d.location)?.directory) ?? str(s.directory) ?? input.cwd;
    const parentRaw = str(d.parentID) ?? str(info?.parentID);
    const parent_id = parentRaw && SESSION_ID.test(parentRaw) ? parentRaw : undefined;
    const model = (str(obj(d.model)?.id) ?? str(d.model))?.slice(0, 128);
    const title = (str(d.title) ?? str(info?.title))?.slice(0, 200);
    const session: HookResult["session"] = {
      id,
      cwd,
      ...(parent_id ? { parent_id } : {}),
      ...(model ? { model } : {}),
      ...(title ? { title, title_source: "harness" } : {}),
    };
    const ev = (type: string, data: Record<string, unknown>) => ({ type, data: prune(data), harnessEvent: event });
    const events: HookResult["events"] = [];
    const hints: Record<string, unknown> = {};
    switch (event) {
      case "session.created":
        events.push(ev("session.started", { source: parent_id ? "fork" : "startup" }));
        break;
      case "session.prompt": {
        const prompt = typeof d.prompt === "string" ? d.prompt : undefined;
        if (prompt !== undefined) hints.prompt = prompt;
        events.push(
          ev("turn.started", {
            turn_id: str(d.messageID)?.slice(0, 128),
            prompt_chars: prompt !== undefined ? [...prompt].length : undefined,
          }),
        );
        break;
      }
      case "message.updated": {
        const msg = obj(d.message) ?? info;
        if (msg?.role !== "user") break;
        const content = typeof msg.content === "string" ? msg.content : undefined;
        if (content !== undefined) hints.prompt = content;
        events.push(
          ev("turn.started", {
            turn_id: (str(msg.id) ?? str(d.messageID))?.slice(0, 128),
            prompt_chars: content !== undefined ? [...content].length : undefined,
          }),
        );
        break;
      }
      case "tool.execute.before": {
        const tool = validTool(d.tool) ? d.tool : undefined;
        if (tool)
          events.push(
            ev("tool.started", {
              tool,
              call_id: str(d.callID)?.slice(0, 128),
              input: d.input ?? d.args,
            }),
          );
        break;
      }
      case "tool.execute.after": {
        const tool = validTool(d.tool) ? d.tool : undefined;
        if (!tool) break;
        const err = errText(d.error);
        const ok = d.status !== "error" && !err;
        events.push(
          ev("tool.ended", {
            tool,
            call_id: str(d.callID)?.slice(0, 128),
            ok,
            error: err,
            input: d.input,
            output: d.output,
          }),
        );
        break;
      }
      case "permission.asked": {
        const perm = obj(d.permission);
        const toolCandidate = d.action ?? perm?.type;
        const tool = validTool(toolCandidate) ? toolCandidate : undefined;
        const attention_id = (str(d.id) ?? str(perm?.id) ?? `perm-${Date.now()}`).slice(0, 128);
        events.push(
          ev("attention.needed", {
            attention_id,
            kind: "permission",
            tool,
            message: str(d.message)?.slice(0, 200),
          }),
        );
        break;
      }
      case "permission.replied": {
        const attention_id = (str(d.requestID) ?? str(d.id))?.slice(0, 128);
        if (attention_id)
          events.push(
            ev("attention.cleared", {
              attention_id,
              how: d.reply === "reject" ? "cancelled" : "answered",
            }),
          );
        break;
      }
      case "session.execution.succeeded":
      case "session.idle":
        events.push(ev("turn.ended", { reason: "stop" }));
        break;
      case "session.execution.interrupted":
        events.push(ev("turn.ended", { reason: "interrupt" }));
        break;
      case "session.execution.failed":
      case "session.error":
        events.push(ev("turn.ended", { reason: "error", error: errClass(d.error) }));
        break;
      case "session.compaction.started":
      case "session.compacted":
        events.push(ev("context.compacted", { trigger: d.reason === "manual" ? "manual" : "auto" }));
        break;
      case "session.deleted":
        events.push(ev("session.ended", { reason: "exit" }));
        break;
      default:
        return null;
    }
    const ver = str(d.version) ?? str(info?.version);
    if (ver && VERSION.test(ver)) hints.version = ver;
    return {
      session,
      events,
      hints,
      transcript: transcriptRef(opencodeDb(input.env as NodeJS.ProcessEnv), id),
    };
  },

  readTranscript(file, fromLine) {
    const ref = splitRef(file);
    if (!ref) return { turns: [], line: fromLine };
    return readOpenCodeSession(ref.db, ref.session, fromLine);
  },

  facts(session, transcript, hints, _state, env = process.env): SessionFacts {
    const out: SessionFacts = {};
    if (typeof hints.version === "string") out.harness_version = hints.version;
    const ref = splitRef(transcript) ?? { db: opencodeDb(env), session: session.id };
    if (!SESSION_ID.test(ref.session)) return out;
    const rows = querySqlite(ref.db, SESSION_SQL, [ref.session]);
    const row = rows?.[0];
    if (!row) return out;
    Object.assign(out, sessionRowFacts(row));
    return out;
  },

  backfill(sinceMs, env = process.env): BackfillRow[] {
    const db = opencodeDb(env);
    const rows = querySqlite(db, BACKFILL_SQL, [Math.floor(sinceMs)]);
    if (!rows) return [];
    const out: BackfillRow[] = [];
    for (const row of rows) {
      const id = String(row.id);
      if (!SESSION_ID.test(id)) continue;
      const { started_at, last_at, ...rest } = sessionRowFacts(row);
      if (!started_at || !last_at) continue;
      out.push({ session: { id, ...rest }, started_at, last_at, transcript: transcriptRef(db, id) });
    }
    return out;
  },
};

function prune<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

// --- the SQLite session store -------------------------------------------------------

export const transcriptRef = (db: string, session: string): string => `${db}#${session}`;
export function splitRef(ref: string | undefined): { db: string; session: string } | null {
  if (!ref) return null;
  const at = ref.lastIndexOf("#");
  if (at <= 0) return null;
  const db = ref.slice(0, at);
  const session = ref.slice(at + 1);
  return db && SESSION_ID.test(session) ? { db, session } : null;
}

const MSG_LIMIT = 4000;
const PART_LIMIT = 20_000;
const SESSION_FIELDS = "id, parent_id, directory, title, version, model, time_created, time_updated";
const SESSION_SQL = `SELECT ${SESSION_FIELDS} FROM session_v2 WHERE id = ? LIMIT 1`;
const BACKFILL_SQL = `SELECT ${SESSION_FIELDS} FROM session_v2
 WHERE time_archived IS NULL AND time_updated >= ?
 ORDER BY time_updated DESC LIMIT 500`;
const MESSAGES_SQL = `SELECT id, type, seq, time_created, data FROM session_message
 WHERE session_id = ? AND seq >= ?
 ORDER BY seq ASC LIMIT ${MSG_LIMIT}`;
const PARTS_SQL = `SELECT p.message_id, p.ordinal, p.data
 FROM session_part p
 INNER JOIN session_message m ON m.id = p.message_id AND m.session_id = p.session_id
 WHERE p.session_id = ? AND p.type = ? AND m.seq >= ? AND m.seq <= ?
 ORDER BY m.seq ASC, p.ordinal ASC LIMIT ${PART_LIMIT}`;

function parseJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const j: unknown = JSON.parse(raw);
    return obj(j) ?? null;
  } catch {
    return null;
  }
}

function sessionRowFacts(row: Record<string, unknown>): SessionFacts {
  const out: SessionFacts = {};
  if (typeof row.directory === "string" && path.isAbsolute(row.directory)) out.cwd = row.directory;
  if (typeof row.title === "string" && row.title.trim()) {
    out.title = cut(row.title.trim(), 80);
    out.title_source = "harness";
  }
  if (typeof row.parent_id === "string" && SESSION_ID.test(row.parent_id)) out.parent_id = row.parent_id;
  if (typeof row.version === "string" && VERSION.test(row.version)) out.harness_version = row.version;
  const modelJson = parseJson(row.model);
  const model = str(modelJson?.id);
  if (model) out.model = model.slice(0, 128);
  const started = Number(row.time_created);
  const last = Number(row.time_updated);
  if (Number.isFinite(started) && started > 0) out.started_at = Math.round(started);
  if (Number.isFinite(last) && last > 0) out.last_at = Math.round(last);
  return out;
}

/** Read turns from OpenCode's `session_message` + `session_part` tables. `seq` is the
 *  monotonic cursor per session. */
export function readOpenCodeSession(db: string, session: string, fromLine: number): TranscriptRead {
  if (!SESSION_ID.test(session)) return { turns: [], line: fromLine };
  const floor = Number.isFinite(fromLine) && fromLine > 0 ? Math.floor(fromLine) : 0;
  const rows = querySqlite(db, MESSAGES_SQL, [session, floor]);
  if (!rows?.length) return { turns: [], line: fromLine };
  const validRows: { row: Record<string, unknown>; seq: number }[] = [];
  for (const row of rows) {
    const seq = typeof row.seq === "number" ? row.seq : Number.NaN;
    if (!Number.isFinite(seq)) continue;
    validRows.push({ row, seq });
  }
  if (!validRows.length) return { turns: [], line: fromLine };
  const minSeq = validRows[0]!.seq;
  const maxSeq = validRows[validRows.length - 1]!.seq;
  const partRows = querySqlite(db, PARTS_SQL, [session, "text", minSeq, maxSeq]) ?? [];
  const partsByMsg = new Map<string, string[]>();
  for (const p of partRows) {
    const mid = str(p.message_id);
    const data = parseJson(p.data);
    const text = str(data?.text)?.trim();
    if (!mid || !text) continue;
    const list = partsByMsg.get(mid);
    if (list) list.push(text);
    else partsByMsg.set(mid, [text]);
  }
  const msgs: { role: "user" | "assistant"; text: string; at: number; line: number }[] = [];
  let end = floor;
  for (const { row, seq } of validRows) {
    end = Math.max(end, seq + 1);
    const role = row.type === "user" ? "user" : row.type === "assistant" ? "assistant" : null;
    if (!role) continue;
    const mid = String(row.id);
    const data = parseJson(row.data);
    const joinedParts = partsByMsg.get(mid)?.join("\n") ?? "";
    const text = (joinedParts || str(data?.text) || str(data?.content) || "").trim();
    if (!text) continue;
    const ts = Number(row.time_created);
    const at = Number.isFinite(ts) && ts > 0 ? Math.round(ts) : Date.now();
    msgs.push({ role, text, at, line: seq });
  }
  return pairTurns(msgs, end);
}
