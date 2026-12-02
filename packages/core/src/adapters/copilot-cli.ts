// SPDX-License-Identifier: Apache-2.0
// GitHub Copilot CLI — docs: https://docs.github.com/en/copilot/reference/hooks-reference
// Config: a hooks file of sessionpipe's own, `~/.copilot/hooks/sessionpipe.json`
// (`$COPILOT_HOME/hooks/sessionpipe.json` when set), with top-level `"version": 1` and
// flat `{type: "command", command, timeoutSec}` entries (timeouts in SECONDS). Copilot CLI
// merges every `*.json` in that directory, so no other tool's file is touched.
//
// Events use camelCase names and deliver camelCase payloads (`sessionId`, `timestamp`,
// `cwd`, `toolName`, `toolArgs`, `toolResult`, `transcriptPath`); VS Code / snake_case
// twins are also accepted in case a user maps PascalCase aliases.
//
// stdout stays empty for every event: exit 0 with empty stdout falls through to default
// handling on every hook, including `preToolUse` and `permissionRequest`.
import { createHash } from "node:crypto";
import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { homeDir } from "../paths.js";
import { ends, parseLines } from "../readers/files.js";
import { readCopilot } from "../readers/transcripts.js";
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

const NAME = "copilot-cli";
const TIMEOUT_SEC = 5;
const NOTIF_MATCHER = "permission_prompt|elicitation_dialog|agent_idle";
export const COPILOT_EVENTS = [
  "sessionStart",
  "userPromptSubmitted",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "permissionRequest",
  "notification",
  "agentStop",
  "subagentStart",
  "subagentStop",
  "preCompact",
  "errorOccurred",
  "sessionEnd",
] as const;

const eventsFor = (lean?: boolean) => (lean ? COPILOT_EVENTS.filter((e) => e !== "preToolUse") : [...COPILOT_EVENTS]);

/** `~/.copilot`, or `$COPILOT_HOME`. */
export const copilotHome = (env: NodeJS.ProcessEnv = process.env): string =>
  env.COPILOT_HOME || path.join(env.HOME || homeDir(), ".copilot");
const hooksFile = (env: NodeJS.ProcessEnv) => path.join(copilotHome(env), "hooks", "sessionpipe.json");
const sessionStateDir = (env: NodeJS.ProcessEnv) => path.join(copilotHome(env), "session-state");

const SESSION_ID = /^(?!\.\.?$)[A-Za-z0-9._:-]{1,128}$/;
const validTool = (n: unknown): n is string => typeof n === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(n);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const startSource = (v: unknown): string =>
  v === "resume" ? "resume" : v === "startup" || v === "new" ? "startup" : "unknown";
const endReason = (r: unknown): "clear" | "logout" | "exit" | "other" =>
  r === "clear" ? "clear" : r === "complete" || r === "user_exit" || r === "exit" ? "exit" : "other";
function errText(v: unknown): string | undefined {
  if (typeof v === "string" && v) return v.slice(0, 2000);
  if (v && typeof v === "object") {
    const e = v as { message?: unknown; name?: unknown };
    if (typeof e.message === "string" && e.message) return e.message.slice(0, 2000);
    if (typeof e.name === "string" && e.name) return e.name.slice(0, 2000);
  }
  return undefined;
}
function errClass(err: unknown, ctx: unknown): string | undefined {
  if (err && typeof err === "object") {
    const name = str((err as { name?: unknown }).name);
    if (name) return name.slice(0, 200);
  }
  return str(ctx)?.slice(0, 200);
}
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n).replace(/\s+\S*$/, "")}…` : s);

function entry(cmd: HookCommand, event: string) {
  return {
    type: "command",
    ...(event === "notification" ? { matcher: NOTIF_MATCHER } : {}),
    command: cmd([NAME, event]).command,
    timeoutSec: TIMEOUT_SEC,
  };
}
const isOurs = (h: unknown): boolean =>
  !!h &&
  typeof h === "object" &&
  typeof (h as { command?: unknown }).command === "string" &&
  OURS.test((h as { command: string }).command);

export const copilotCli: Adapter = {
  name: NAME,
  events: COPILOT_EVENTS,
  detect: (env = process.env) => existsSync(copilotHome(env)),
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
    if (settings.version !== 1) {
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
    if (f.value.disableAllHooks === true)
      return [{ file, state: "inactive", note: "disableAllHooks is true in sessionpipe.json" }];
    if (f.value.version !== 1) return [{ file, state: "inactive", note: "sessionpipe.json is missing version: 1" }];
    return [{ file, state: "current" }];
  },

  fromHook(input: HookInput): HookResult | null {
    const event = input.argv[1] ?? "";
    let s: Record<string, unknown> = {};
    try {
      const j: unknown = input.stdin ? JSON.parse(input.stdin) : {};
      if (j && typeof j === "object" && !Array.isArray(j)) s = j as Record<string, unknown>;
    } catch {}
    const id = str(s.sessionId) ?? str(s.session_id) ?? "";
    if (!SESSION_ID.test(id)) return null;
    const session: HookResult["session"] = { id, cwd: str(s.cwd) ?? input.cwd };
    const tool = validTool(s.toolName) ? s.toolName : validTool(s.tool_name) ? s.tool_name : undefined;
    const agent_id = (str(s.agentId) ?? str(s.agent_id))?.slice(0, 128);
    const tool_input = s.toolArgs ?? s.tool_input;
    const ev = (type: string, data: Record<string, unknown>) => ({ type, data: prune(data), harnessEvent: event });
    const events: HookResult["events"] = [];
    switch (event) {
      case "sessionStart":
        events.push(ev("session.started", { source: startSource(s.source) }));
        break;
      case "userPromptSubmitted":
        events.push(
          ev("turn.started", { prompt_chars: typeof s.prompt === "string" ? [...s.prompt].length : undefined }),
        );
        break;
      case "preToolUse":
        if (tool) events.push(ev("tool.started", { tool, agent_id, input: tool_input }));
        break;
      case "postToolUse": {
        if (!tool) break;
        const raw = s.toolResult ?? s.tool_result;
        const res =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as {
                resultType?: unknown;
                result_type?: unknown;
                textResultForLlm?: unknown;
                text_result_for_llm?: unknown;
              })
            : undefined;
        const failed = res?.resultType === "failure" || res?.result_type === "failure";
        events.push(
          ev("tool.ended", {
            tool,
            agent_id,
            ok: !failed,
            input: tool_input,
            output: res?.textResultForLlm ?? res?.text_result_for_llm ?? raw,
          }),
        );
        break;
      }
      case "postToolUseFailure":
        if (tool)
          events.push(
            ev("tool.ended", {
              tool,
              agent_id,
              ok: false,
              error: errText(s.error),
              input: tool_input,
            }),
          );
        break;
      case "permissionRequest": {
        const attention_id = `perm-${createHash("sha256")
          .update(`${id}|${tool ?? ""}|${JSON.stringify(tool_input ?? null)}`)
          .digest("hex")
          .slice(0, 16)}`;
        events.push(ev("attention.needed", { attention_id, kind: "permission", tool, agent_id }));
        break;
      }
      case "notification": {
        const nt = s.notification_type;
        const kind =
          nt === "permission_prompt"
            ? "permission"
            : nt === "elicitation_dialog"
              ? "elicitation"
              : nt === "agent_idle"
                ? "idle"
                : null;
        if (kind)
          events.push(
            ev("attention.needed", {
              attention_id: `notif-${Date.now()}`,
              kind,
              agent_id,
              message: typeof s.message === "string" ? s.message.slice(0, 200) : undefined,
            }),
          );
        break;
      }
      case "agentStop":
        events.push(ev("turn.ended", { reason: "stop" }));
        break;
      case "subagentStart": {
        const aid = (agent_id ?? str(s.agentName) ?? str(s.agent_name))?.slice(0, 128);
        const atype = (str(s.agentType) ?? str(s.agent_type) ?? str(s.agentName) ?? str(s.agent_name))?.slice(0, 128);
        if (aid) events.push(ev("subagent.started", { agent_id: aid, agent_type: atype }));
        break;
      }
      case "subagentStop": {
        const aid = (agent_id ?? str(s.agentName) ?? str(s.agent_name))?.slice(0, 128);
        const atype = (str(s.agentType) ?? str(s.agent_type) ?? str(s.agentName) ?? str(s.agent_name))?.slice(0, 128);
        if (aid) events.push(ev("subagent.ended", { agent_id: aid, agent_type: atype }));
        break;
      }
      case "preCompact":
        events.push(ev("context.compacted", { trigger: s.trigger === "manual" ? "manual" : "auto" }));
        break;
      case "errorOccurred":
        if (s.recoverable === false)
          events.push(
            ev("turn.ended", { reason: "error", error: errClass(s.error, s.errorContext ?? s.error_context) }),
          );
        break;
      case "sessionEnd":
        events.push(ev("session.ended", { reason: endReason(s.reason) }));
        break;
      default:
        return null;
    }
    const hints: Record<string, unknown> = {};
    if (event === "userPromptSubmitted" && typeof s.prompt === "string") hints.prompt = s.prompt;
    const r: HookResult = { session, events, hints };
    const transcript = str(s.transcriptPath) ?? str(s.transcript_path);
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
    return readCopilot(text.split("\n"), fromLine);
  },

  facts(session, transcript, _hints, _state, env = process.env): SessionFacts {
    const file = transcript ?? findTranscript(session.id, env);
    if (!file) return {};
    return transcriptFacts(file);
  },

  backfill(sinceMs, env = process.env): BackfillRow[] {
    const root = sessionStateDir(env);
    let entries: Dirent[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: BackfillRow[] = [];
    for (const d of entries) {
      let id: string;
      let file: string;
      if (d.isDirectory()) {
        id = d.name;
        file = path.join(root, id, "events.jsonl");
      } else if (d.isFile() && d.name.endsWith(".jsonl")) {
        id = d.name.slice(0, -6);
        file = path.join(root, d.name);
      } else continue;
      if (!SESSION_ID.test(id)) continue;
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(file);
      } catch {
        continue;
      }
      if (st.mtimeMs < sinceMs) continue;
      const { started_at, last_at, ...rest } = transcriptFacts(file);
      const fallback = Math.round(st.mtimeMs);
      const last = last_at ?? fallback;
      if (last < sinceMs) continue;
      out.push({ session: { id, ...rest }, started_at: started_at ?? last, last_at: last, transcript: file });
    }
    return out.sort((a, b) => b.last_at - a.last_at).slice(0, 500);
  },
};

function findTranscript(id: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!SESSION_ID.test(id)) return undefined;
  const root = sessionStateDir(env);
  const modern = path.join(root, id, "events.jsonl");
  if (existsSync(modern)) return modern;
  const legacy = path.join(root, `${id}.jsonl`);
  return existsSync(legacy) ? legacy : undefined;
}

function transcriptFacts(file: string): SessionFacts {
  const out: SessionFacts = {};
  const { head, tail } = ends(file, 64 * 1024, 64 * 1024);
  if (!head.length) return out;
  const H = parseLines(head);
  const T = parseLines(tail);
  const start = H.find((j) => j.type === "session.start");
  const sd = start?.data && typeof start.data === "object" ? (start.data as Record<string, unknown>) : undefined;
  if (sd && typeof sd.cwd === "string" && path.isAbsolute(sd.cwd)) out.cwd = sd.cwd;
  if (sd && typeof sd.model === "string" && sd.model) out.model = sd.model.slice(0, 128);
  for (const j of T) {
    if (j.type !== "session.model_change") continue;
    const d = j.data && typeof j.data === "object" ? (j.data as { newModel?: unknown }) : undefined;
    if (typeof d?.newModel === "string" && d.newModel) out.model = d.newModel.slice(0, 128);
  }
  const first = H.find((j) => j.type === "user.message");
  const fd =
    first?.data && typeof first.data === "object" ? (first.data as { content?: unknown; text?: unknown }) : undefined;
  const raw = fd ? (fd.content ?? fd.text) : undefined;
  if (typeof raw === "string") {
    const line = raw.split("\n").find((l) => l.trim()) ?? "";
    if (line.trim()) {
      out.title = cut(line.trim(), 80);
      out.title_source = "first-ask";
    }
  }
  const times = H.concat(T)
    .map((j) => Date.parse(String(j.timestamp ?? "")))
    .filter((n) => n > 0);
  if (times.length) {
    out.started_at = Math.min(...times);
    out.last_at = Math.max(...times);
  }
  return out;
}

function prune<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}
