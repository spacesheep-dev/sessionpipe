// SPDX-License-Identifier: Apache-2.0
// Grok Build Agents Window (formerly Cursor; rebranded 2026-11-30) — docs:
// https://docs.grok.com/build/agents-window/hooks (formerly https://cursor.com/docs/hooks)
// and inspected against cursor-agent 2026.11.22-e9042b2. The wire/proto harness name stays
// `cursor` (`HARNESS_NAME_CURSOR`) and on-disk config/payloads retain `~/.cursor/hooks.json`,
// `cursor_version`, and `CURSOR_*` env vars (while Grok Build's Terminal UI uses `grok-build`).
// Config: `~/.cursor/hooks.json` (`$CURSOR_CONFIG_DIR/hooks.json` when set), with required
// top-level `"version": 1` and a flat array of `{command, timeout}` per event (timeouts in
// SECONDS). Every key under `hooks` is validated against the hook step list, so only
// documented agent lifecycle events are written.
//
// Grok Build Agents Window also imports `~/.claude/settings.json` hooks by default and invokes
// them with `cursor_version`, `conversation_id`, `workspace_roots`, `session_id` and
// `transcript_path`. `isCursorPayload` is how our `claude-code` entry tells those payloads
// apart and stays out.
//
// stdout stays empty for every event: exit 0 with empty stdout is fail-open on every hook
// (default `failClosed: false`), while invalid JSON blocks permission hooks (`preToolUse`,
// `subagentStart`).
import { existsSync, readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import path from "node:path";
import { homeDir } from "../paths.js";
import { ends, parseLines } from "../readers/files.js";
import { isInjected, readCursor, unwrapUserQuery } from "../readers/transcripts.js";
import { editJson, OURS, readJsonFile, removeEmptied, writeBack } from "./claude-shaped.js";
import type {
  Adapter,
  BackfillRow,
  HookCommand,
  HookInput,
  HookResult,
  InstallOptions,
  InstallReport,
  SessionFacts,
} from "./types.js";

const NAME = "cursor";
const TIMEOUT_S = 5;
export const CURSOR_EVENTS = [
  "sessionStart",
  "beforeSubmitPrompt",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "afterFileEdit",
  "subagentStart",
  "subagentStop",
  "preCompact",
  "stop",
  "sessionEnd",
] as const;

const eventsFor = (lean?: boolean) =>
  lean ? CURSOR_EVENTS.filter((e) => e !== "preToolUse" && e !== "afterFileEdit") : [...CURSOR_EVENTS];

/** `~/.cursor`, or `$CURSOR_CONFIG_DIR`. */
export const cursorConfigDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CURSOR_CONFIG_DIR || path.join(env.HOME || homeDir(), ".cursor");
/** `~/.cursor`, or `$CURSOR_DATA_DIR` (where `projects/<slug>/agent-transcripts/` lives). */
export const cursorDataDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CURSOR_DATA_DIR || cursorConfigDir(env);
const hooksFile = (env: NodeJS.ProcessEnv) => path.join(cursorConfigDir(env), "hooks.json");

/** A hook payload Cursor wrote: every agent hook carries `cursor_version` and
 *  `conversation_id`, including hooks Cursor imported from `~/.claude/settings.json`. */
export const isCursorPayload = (s: Record<string, unknown>): boolean =>
  typeof s.cursor_version === "string" && typeof s.conversation_id === "string";

const SESSION_ID = /^(?!\.\.?$)[A-Za-z0-9._:-]{1,128}$/;
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,63}$/;
const EFFORT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const validTool = (n: unknown): n is string => typeof n === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(n);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const nonNegInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
const firstStr = (v: unknown): string | undefined =>
  Array.isArray(v) ? v.find((x): x is string => typeof x === "string" && x.length > 0) : undefined;
const pickModel = (id: unknown, slug: unknown): string | undefined => {
  const m = str(id) ?? str(slug);
  return m && m !== "unknown" && m !== "auto" && m !== "default" ? m.slice(0, 128) : undefined;
};
function effortOf(params: unknown): string | undefined {
  if (!Array.isArray(params)) return undefined;
  for (const p of params) {
    if (!p || typeof p !== "object") continue;
    const { id, value } = p as { id?: unknown; value?: unknown };
    if (id === "effort" && typeof value === "string" && EFFORT.test(value)) return value;
  }
  return undefined;
}
const endReason = (r: unknown): "clear" | "logout" | "exit" | "other" =>
  r === "completed" || r === "user_close" || r === "window_close" ? "exit" : "other";
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n).replace(/\s+\S*$/, "")}…` : s);

function entry(cmd: HookCommand, event: string) {
  return { command: cmd([NAME, event]).command, timeout: TIMEOUT_S };
}
const isOurs = (h: unknown): boolean =>
  !!h &&
  typeof h === "object" &&
  typeof (h as { command?: unknown }).command === "string" &&
  OURS.test((h as { command: string }).command);
const validVersion = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 1;

export const cursor: Adapter = {
  name: NAME,
  events: CURSOR_EVENTS,
  detect: (env = process.env) => existsSync(cursorConfigDir(env)),
  configFiles: (env = process.env) => [hooksFile(env)],

  install(cmd, env = process.env, opts: InstallOptions = {}): InstallReport[] {
    const file = hooksFile(env);
    const f = readJsonFile(file);
    if (!f.ok) return [{ file, changed: false, skipped: true, note: `${f.reason}; not touched` }];
    const settings = f.value;
    const hooks = (
      settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks) ? settings.hooks : {}
    ) as Record<string, unknown>;
    const want = eventsFor(opts.lean);
    let changed = false;
    if (!validVersion(settings.version)) {
      settings.version = 1;
      changed = true;
    }
    for (const ev of Object.keys(hooks)) {
      if ((want as string[]).includes(ev)) continue;
      const list = Array.isArray(hooks[ev]) ? (hooks[ev] as unknown[]) : [];
      const kept = list.filter((h) => !isOurs(h));
      if (kept.length === list.length) continue;
      changed = true;
      if (kept.length) hooks[ev] = kept;
      else delete hooks[ev];
    }
    for (const ev of want) {
      const list = Array.isArray(hooks[ev]) ? (hooks[ev] as unknown[]) : [];
      const e = entry(cmd, ev);
      const mine = list.filter(isOurs);
      if (mine.length === 1 && JSON.stringify(mine[0]) === JSON.stringify(e)) continue;
      hooks[ev] = list.filter((h) => !isOurs(h)).concat([e]);
      changed = true;
    }
    if (!changed) return [{ file, changed: false }];
    settings.hooks = hooks;
    return [writeBack(file, editJson(settings, f), f.existed) ?? { file, changed: true, created: !f.existed }];
  },

  uninstall(env = process.env, opts: InstallOptions = {}): InstallReport[] {
    const file = hooksFile(env);
    if (!existsSync(file)) return [{ file, changed: false }];
    const f = readJsonFile(file);
    if (!f.ok) return [{ file, changed: false, skipped: true, note: `${f.reason}; not touched` }];
    const settings = f.value;
    const hooks = settings.hooks as Record<string, unknown> | undefined;
    if (!hooks || typeof hooks !== "object") return [{ file, changed: false }];
    let changed = false;
    for (const ev of Object.keys(hooks)) {
      const list = Array.isArray(hooks[ev]) ? (hooks[ev] as unknown[]) : [];
      const kept = list.filter((h) => !isOurs(h));
      if (kept.length === list.length) continue;
      changed = true;
      if (kept.length) hooks[ev] = kept;
      else delete hooks[ev];
    }
    if (!changed) return [{ file, changed: false }];
    if (!Object.keys(hooks).length) delete settings.hooks;
    const remaining = Object.keys(settings).filter((k) => k !== "version");
    if (opts.created?.includes(file) && !remaining.length) {
      delete settings.version;
      return [removeEmptied(file, editJson(settings, f))];
    }
    return [writeBack(file, editJson(settings, f)) ?? { file, changed: true }];
  },

  installed(cmd, env = process.env, opts: InstallOptions = {}) {
    const file = hooksFile(env);
    const f = readJsonFile(file);
    if (!f.ok) return [{ file, state: "missing" }];
    const hooks = (
      f.value.hooks && typeof f.value.hooks === "object" && !Array.isArray(f.value.hooks) ? f.value.hooks : {}
    ) as Record<string, unknown>;
    const want: string[] = eventsFor(opts.lean);
    let present = 0;
    let current = 0;
    let stray = false;
    for (const [ev, raw] of Object.entries(hooks)) {
      const mine = (Array.isArray(raw) ? raw : []).filter(isOurs);
      if (!mine.length) continue;
      if (!want.includes(ev)) stray = true;
      else {
        present++;
        if (mine.length === 1 && JSON.stringify(mine[0]) === JSON.stringify(entry(cmd, ev))) current++;
      }
    }
    if (!present && !stray) return [{ file, state: "missing" }];
    if (stray || current !== want.length) return [{ file, state: "stale" }];
    if (!validVersion(f.value.version))
      return [{ file, state: "inactive", note: "hooks.json is missing a positive integer version" }];
    return [{ file, state: "current" }];
  },

  fromHook(input: HookInput): HookResult | null {
    const event = input.argv[1] ?? "";
    let s: Record<string, unknown> = {};
    try {
      const j: unknown = input.stdin ? JSON.parse(input.stdin) : {};
      if (j && typeof j === "object" && !Array.isArray(j)) s = j as Record<string, unknown>;
    } catch {}
    const id = str(s.conversation_id) ?? str(s.session_id) ?? "";
    if (!SESSION_ID.test(id)) return null;
    const cwd = str(s.cwd) ?? firstStr(s.workspace_roots) ?? input.env.CURSOR_PROJECT_DIR ?? input.cwd;
    const model = pickModel(s.model_id, s.model);
    const effort = effortOf(s.model_params);
    const session: HookResult["session"] = {
      id,
      cwd,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
    const turn_id = str(s.generation_id)?.slice(0, 128);
    const tool = validTool(s.tool_name) ? s.tool_name : undefined;
    const call_id = str(s.tool_use_id)?.slice(0, 128);
    const ms = nonNegInt(s.duration);
    const ev = (type: string, data: Record<string, unknown>) => ({ type, data: prune(data), harnessEvent: event });
    const events: HookResult["events"] = [];
    switch (event) {
      case "sessionStart":
        events.push(ev("session.started", { source: "startup" }));
        break;
      case "beforeSubmitPrompt":
        events.push(
          ev("turn.started", {
            turn_id,
            prompt_chars: typeof s.prompt === "string" ? [...s.prompt].length : undefined,
          }),
        );
        break;
      case "preToolUse":
        if (tool) events.push(ev("tool.started", { tool, call_id, turn_id, input: s.tool_input }));
        break;
      case "postToolUse":
        if (tool)
          events.push(
            ev("tool.ended", {
              tool,
              call_id,
              turn_id,
              ms,
              ok: true,
              input: s.tool_input,
              output: s.tool_output,
            }),
          );
        break;
      case "postToolUseFailure":
        if (tool)
          events.push(
            ev("tool.ended", {
              tool,
              call_id,
              turn_id,
              ms,
              ok: false,
              error: (str(s.error_message) ?? str(s.failure_type))?.slice(0, 2000),
              input: s.tool_input,
            }),
          );
        break;
      case "afterFileEdit": {
        const p = str(s.file_path)?.slice(0, 1024);
        if (p) events.push(ev("files.changed", { paths: [p] }));
        break;
      }
      case "subagentStart": {
        const agent_id = (str(s.subagent_id) ?? str(s.tool_call_id))?.slice(0, 128);
        if (agent_id)
          events.push(ev("subagent.started", { agent_id, agent_type: str(s.subagent_type)?.slice(0, 128) }));
        break;
      }
      case "subagentStop": {
        const agent_id = (str(s.subagent_id) ?? str(s.tool_call_id) ?? str(s.subagent_type))?.slice(0, 128);
        if (agent_id) events.push(ev("subagent.ended", { agent_id, agent_type: str(s.subagent_type)?.slice(0, 128) }));
        break;
      }
      case "preCompact":
        events.push(ev("context.compacted", { trigger: s.trigger === "manual" ? "manual" : "auto" }));
        break;
      case "stop":
        events.push(
          ev("turn.ended", {
            turn_id,
            reason: s.status === "aborted" ? "interrupt" : s.status === "error" ? "error" : "stop",
          }),
        );
        break;
      case "sessionEnd":
        events.push(ev("session.ended", { reason: endReason(s.reason) }));
        break;
      default:
        return null;
    }
    const hints: Record<string, unknown> = {};
    if (event === "beforeSubmitPrompt" && typeof s.prompt === "string") hints.prompt = s.prompt;
    if (typeof s.cursor_version === "string" && VERSION.test(s.cursor_version)) hints.version = s.cursor_version;
    const r: HookResult = { session, events, hints };
    const transcript = str(s.transcript_path) ?? str(input.env.CURSOR_TRANSCRIPT_PATH);
    if (transcript) r.transcript = transcript;
    return r;
  },

  readTranscript(file, fromLine) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return { turns: [], line: fromLine };
    }
    return readCursor(text.split("\n"), fromLine);
  },

  facts(_session, transcript, hints): SessionFacts {
    const out: SessionFacts = {};
    if (typeof hints.version === "string") out.harness_version = hints.version;
    if (!transcript) return out;
    Object.assign(out, transcriptFacts(transcript));
    return out;
  },

  backfill(sinceMs, env = process.env): BackfillRow[] {
    const projects = path.join(cursorDataDir(env), "projects");
    const out: BackfillRow[] = [];
    for (const proj of subdirs(projects)) {
      const transcripts = path.join(proj, "agent-transcripts");
      for (const convDir of subdirs(transcripts)) {
        const id = path.basename(convDir);
        if (!SESSION_ID.test(id)) continue;
        const file = path.join(convDir, `${id}.jsonl`);
        let st: Stats;
        try {
          st = statSync(file);
        } catch {
          continue;
        }
        if (st.mtimeMs < sinceMs) continue;
        const mtime = Math.round(st.mtimeMs);
        const { started_at: _s, last_at: _l, ...rest } = transcriptFacts(file, st);
        out.push({ session: { id, ...rest }, started_at: mtime, last_at: mtime, transcript: file });
      }
    }
    return out.sort((a, b) => b.last_at - a.last_at).slice(0, 500);
  },
};

function transcriptFacts(file: string, preSt?: Stats): SessionFacts {
  const out: SessionFacts = {};
  let st = preSt;
  if (!st) {
    try {
      st = statSync(file);
    } catch {
      return out;
    }
  }
  const mtime = Math.round(st.mtimeMs);
  out.started_at = mtime;
  out.last_at = mtime;
  const { head } = ends(file, 64 * 1024, 0);
  for (const j of parseLines(head)) {
    if (j.role !== "user") continue;
    const c = (j.message as { content?: unknown } | undefined)?.content;
    const raw =
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c
              .filter(
                (b): b is { type: string; text: string } =>
                  !!b && typeof b === "object" && b.type === "text" && typeof b.text === "string",
              )
              .map((b) => b.text)
              .join("\n")
          : "";
    const text = unwrapUserQuery(raw.trim());
    if (!text || isInjected(text)) continue;
    const firstLine = (text.split("\n")[0] as string).trim();
    out.title = cut(firstLine, 80);
    out.title_source = "first-ask";
    break;
  }
  return out;
}

const subdirs = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
};

function prune<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}
