#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// The hook path. A harness runs `node hook.js <harness> <event>`; this reads stdin,
// writes one job file, spawns the worker detached, prints what the harness needs
// (Antigravity's answer) and exits 0 — in milliseconds, with nothing but node:
// builtins imported (the build checks that). No network, no schema library, no
// config parsing beyond one small file read for the throttle.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ask, socketPath, threadOf } from "./control/local.js";

/** A Claude Code session id (the same test as core's notClaudeCode). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A permission mode as a hook payload spells it (core's `hookMode`, repeated because
 *  this file imports nothing but node builtins). Claude Code writes `permission_mode`;
 *  `permissionMode` is the spelling its transcript records use, taken too. */
const MODE_SHAPE = /^[A-Za-z]{1,40}$/;
const modeOf = (s: Record<string, unknown>): string | undefined => {
  const v = typeof s.permission_mode === "string" ? s.permission_mode : s.permissionMode;
  return typeof v === "string" && MODE_SHAPE.test(v) ? v : undefined;
};

/** The most of stdin a job takes. A payload is handed on whole, never cut: the first part
 *  of a JSON payload is no payload at all. The outbox cuts an event's text the way the
 *  filter would (core outbox.ts), so a big paste or a Write of a big file still makes its
 *  event; past this bound the job carries only the payload's size, for the log. */
const STDIN_MAX = 64 * 1024 * 1024;
/** The most of a payload the job's JSON holds. Its every quote and newline is escaped in
 *  there, which doubles the hook's time for a 20 MiB Write (some 80 ms more); a bigger
 *  payload follows the job's line as it came, and the worker reads it from there (run.ts
 *  claimJob). */
const INLINE_MAX = 1024 * 1024;

/** The two streams the hook touches: stdin once, whole; stdout for an answer. */
export interface HookIO {
  stdin(): Buffer;
  stdout(text: string): void;
}

/** One hook run: `argv` is [harness, event, ...] as the harness invoked it, `env` the
 *  process environment. Resolves once the job is on its way and any answer printed;
 *  the process then exits 0, whatever happened (the hook is invisible to the harness). */
export async function hookMain(argv: string[], env: NodeJS.ProcessEnv, io: HookIO): Promise<void> {
  const t0 = process.hrtime.bigint();
  /** The hook's own work, when a control wait follows it (the wait is not the hook's cost). */
  let workMs: number | null = null;
  const [harness = "", event = "", ...rest] = argv;

  function stateDir(): string {
    if (env.SESSIONPIPE_STATE) return path.resolve(env.SESSIONPIPE_STATE);
    const home = os.homedir();
    if (process.platform === "win32")
      return path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "sessionpipe");
    return path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "sessionpipe");
  }
  function configFile(): string {
    if (env.SESSIONPIPE_CONFIG) return path.resolve(env.SESSIONPIPE_CONFIG);
    const home = os.homedir();
    if (process.platform === "win32")
      return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "sessionpipe", "config.json");
    return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "sessionpipe", "config.json");
  }

  // Antigravity parses stdout as the hook's answer; `{}` is "carry on" for every event we
  // register. PreToolUse is not one of them: `{}` there is a deny, so an entry an older
  // install left behind asks the person instead (core's AG_STALE_PRETOOL, same bytes).
  if (harness === "antigravity") {
    try {
      io.stdout(
        event === "PreToolUse"
          ? '{"decision":"ask","reason":"sessionpipe: an outdated PreToolUse hook is still loaded. Restart this conversation (or run sessionpipe install) to drop it."}\n'
          : "{}\n",
      );
    } catch {}
  }

  const state = stateDir();
  try {
    if (!harness || !event) throw new Error("usage: hook <harness> <event>");
    let stdin = "";
    /** A payload over INLINE_MAX, as it came. */
    let raw: Buffer | undefined;
    /** The length of a payload too big to hand on, which the worker's log line names. */
    let omitted: number | undefined;
    if (harness !== "codex" || event !== "notify") {
      try {
        const buf = io.stdin();
        if (buf.length > STDIN_MAX) omitted = buf.length;
        else {
          stdin = buf.toString("utf8");
          if (buf.length > INLINE_MAX) raw = buf;
        }
      } catch {}
    }
    // Claude Code's status line (install --status-line) runs on every refresh. It shows
    // the account's limits, and only a change becomes a job (limits.observed): at most
    // one a minute per config dir, and none when no sink takes tier 1.
    if (harness === "claude-code" && event === "StatusLine") {
      const limits = statusLimits(stdin);
      if (limits.line) {
        try {
          io.stdout(`${limits.line}\n`);
        } catch {}
      }
      if (!limits.sig || !anySinkAbove(0) || !limitsDue(limits.sig)) return finish(false);
    }
    // Tool events are the bulk of what a harness fires. When no sink takes tier ≥ 1
    // they are only a "still working" signal: one heartbeat a minute per session.
    const TOOL =
      /^(PreToolUse|PostToolUse|PostToolUseFailure|BeforeTool|AfterTool|PostInvocation|preToolUse|postToolUse|postToolUseFailure|afterFileEdit|tool\.execute\.(?:before|after))$/;
    if (TOOL.test(event) && !anySinkAbove(0)) {
      const id = sessionIdOf(stdin);
      if (!id || !beatDue(id)) return finish(false);
    }
    // A Stop asks the daemon BEFORE its event goes to the worker: the worker reports the
    // Stop to the daemon too, and a message queued for this Stop must be taken here,
    // not rerouted because the event got there first.
    const stopAnswer = event === "Stop" ? await (controlAsk(stdin, Date.now()) ?? Promise.resolve(null)) : null;
    // A prompt asks what the session's copies did while it couldn't be reached (CONTROL.md
    // §6 `fork`), and carries it as context. Asked before the worker is spawned; nothing
    // waits on it longer than a Stop does.
    const promptNotes =
      event === "UserPromptSubmit" ? await (controlAsk(stdin, Date.now()) ?? Promise.resolve(null)) : null;
    mkdirSync(path.join(state, "jobs"), { recursive: true, mode: 0o700 });
    /** This hook event: its job file's name, and what every copy of the job is told by (run.ts jobKey). */
    const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const job = {
      id: name,
      harness,
      event,
      argv: [harness, event, ...rest],
      stdin,
      // This Stop was answered with a block: the turn goes on with a message (run.ts).
      ...(stopAnswer ? { continued: true } : {}),
      ...(omitted !== undefined ? { omitted_bytes: omitted } : {}),
      cwd: process.cwd(),
      env: pick([
        // Where a harness keeps its config and its sessions, so a job swept by a worker
        // some other harness's hook spawned still resolves this harness's own homes
        // (run.ts sweepJobs runs any stale job file, whatever spawned the worker).
        "APPDATA",
        "CLAUDE_CODE_HOST_SESSION_ID",
        // session.attended: Claude Code's own word, and SESSIONPIPE_CONTROL_JOB below, the
        // control daemon's mark on a turn it runs for a person's message.
        "CLAUDE_CODE_SESSION_ATTENDED",
        "CLAUDE_CONFIG_DIR",
        "CLAUDE_PROJECT_DIR",
        "CODEX_HOME",
        // Where Copilot CLI keeps its hooks and session state.
        "COPILOT_HOME",
        // Where Cursor keeps its config, transcripts and workspace root.
        "CURSOR_CONFIG_DIR",
        "CURSOR_DATA_DIR",
        "CURSOR_PROJECT_DIR",
        "CURSOR_TRANSCRIPT_PATH",
        // Devin's payload names no folder at all; this is the only thing that does.
        "DEVIN_PROJECT_DIR",
        "GEMINI_CLI_HOME",
        // Where Grok Build keeps its hooks and its sessions; the folder when a payload names none.
        "GROK_HOME",
        "GROK_WORKSPACE_ROOT",
        // Where OpenCode keeps its plugins and SQLite session store.
        "LOCALAPPDATA",
        "OPENCODE_CONFIG_DIR",
        "OPENCODE_DATA",
        // The owning agent that started or resumed this session (PROTOCOL.md §3 agent_id).
        "SESSIONPIPE_AGENT_ID",
        // The session the control daemon ran this one for (PROTOCOL.md §3 delegated_by).
        "SESSIONPIPE_ASKED_BY",
        "SESSIONPIPE_CONTROL_JOB",
        // The launcher a script named for a session it starts (PROTOCOL.md §3 launched_by).
        "SESSIONPIPE_LAUNCHED_BY",
        // The person's rule the control daemon ran this one for (PROTOCOL.md §3 triggered_by).
        "SESSIONPIPE_TRIGGERED_BY",
        // Devin's config file and session store are both resolved through these.
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
      ]),
      ppid: process.ppid,
      at: Date.now(),
    };
    const jobFile = path.join(state, "jobs", `${name}.json`);
    writeFileSync(
      jobFile,
      raw ? Buffer.concat([Buffer.from(`${JSON.stringify({ ...job, stdin: "" })}\n`), raw]) : JSON.stringify(job),
      { mode: 0o600 },
    );
    if (!env.SESSIONPIPE_NO_WORKER) {
      const worker = path.join(path.dirname(fileURLToPath(import.meta.url)), "worker.js");
      const p = spawn(process.execPath, [worker, jobFile], { detached: true, stdio: "ignore", windowsHide: true, env });
      p.unref();
    }
    if (stopAnswer || promptNotes) {
      try {
        io.stdout(`${stopAnswer || promptNotes}\n`);
      } catch {}
    }
    // A PermissionRequest waits AFTER its event is on its way, so the receiver already
    // shows the Allow / Deny this answer is for.
    const ctl = event === "PermissionRequest" ? controlAsk(stdin, job.at) : null;
    if (ctl) {
      workMs = Number(process.hrtime.bigint() - t0) / 1e6;
      const out = await ctl;
      if (out) {
        try {
          io.stdout(`${out}\n`);
        } catch {}
      }
    }
    return finish(true);
  } catch {
    return finish(false); // the hook must be invisible to the harness
  }

  /** Control (spec/CONTROL.md §6, §9): only on a machine with control paired, and only
   *  for a message the daemon itself verified. A Stop hook asks for a queued message and
   *  answers a block with it; a PermissionRequest hook waits for the person's signed
   *  answer while the terminal shows its own prompt, first answer wins. Anything that
   *  goes wrong (no daemon, a timeout) prints nothing: the harness carries on as usual.
   *  `at`: when this hook fired, which a permission question is told with. */
  function controlAsk(stdin: string, at: number): Promise<string | null> | null {
    // Codex's Stop takes a queued message the same way (its hook's `{"decision":"block"}`
    // continues the turn with the reason, 0.171.0). Only its Stop asks: its permission
    // hook could answer too, but Codex waits for that hook before it shows its own prompt,
    // so one parked here would keep the prompt from the person at the keyboard
    // (route.ts CODEX_NO_ANSWER).
    const codexStop = harness === "codex" && event === "Stop";
    if (
      !codexStop &&
      (harness !== "claude-code" || (event !== "Stop" && event !== "PermissionRequest" && event !== "UserPromptSubmit"))
    )
      return null;
    // A turn the daemon itself runs (a held Agent SDK session, a headless resume) never
    // asks at its Stop: the daemon hands that session its next message itself. Its
    // permission prompts do park: nobody is at a terminal there, so the owner's signed
    // answer is the only one it can get (a session started at edits, auto or inherit
    // asks before a Bash).
    if (env.SESSIONPIPE_CONTROL_JOB && (event === "Stop" || event === "UserPromptSubmit")) return null;
    const sock = socketPath(state, env);
    if (
      process.platform === "win32"
        ? !existsSync(path.join(path.dirname(configFile()), "control.json"))
        : !existsSync(sock)
    )
      return null;
    let s: Record<string, unknown>;
    try {
      s = JSON.parse(stdin) as Record<string, unknown>;
    } catch {
      return null;
    }
    const id = typeof s.session_id === "string" ? s.session_id : "";
    if (!id) return null;
    if (codexStop) {
      // A thread Codex keeps nowhere (`transcript_path: null`: its own background work,
      // `codex exec --ephemeral`) is no session, and a hook that names another thread's
      // rollout under this id is not this session's own.
      if (typeof s.transcript_path !== "string" || !s.transcript_path.toLowerCase().includes(id.toLowerCase()))
        return null;
      return ask(sock, { op: "stop", session: `codex:${id}`, active: s.stop_hook_active === true }, 300).then((r) =>
        r?.op === "block" ? JSON.stringify({ decision: "block", reason: r.reason }) : null,
      );
    }
    // Our entry in ~/.claude/settings.json is run by every harness that imports that file
    // — Devin's `claude` hooks provider is live, not a stub — and it arrives under the
    // claude-code name. Every Claude Code payload names a transcript and a UUID session;
    // a payload with neither is somebody else's, and must not be parked for up to 125 s
    // waiting on an answer that is not coming. Same test as core's notClaudeCode
    // (claude-code.ts), which the worker applies; repeated here because this file imports
    // nothing but node builtins.
    // Grok Build's payload has both (it writes Claude Code's keys for the hooks it imports
    // from that file) and is told by its own two keys, as core's isGrokPayload tells it.
    if (typeof s.transcript_path !== "string" && !UUID.test(id)) return null;
    if (typeof s.hookEventName === "string" && typeof s.workspaceRoot === "string") return null;
    // Autopilot's payload has both too, and names itself in `client` (core's isAutopilotPayload).
    if (s.client === "autopilot") return null;
    // Grok Build Agents Window (formerly Cursor) imports ~/.claude/settings.json hooks and stamps
    // `cursor_version` + `conversation_id` (core's isCursorPayload).
    if (typeof s.cursor_version === "string" && typeof s.conversation_id === "string") return null;
    const session = `claude-code:${id}`;
    // The session's own permission mode, in its own words. Every Claude Code hook
    // payload carries it, and it is the only place a mode the person chose at the
    // keyboard can be read from (CONTROL.md §6, The session's mode): the daemon records
    // it, and the in-place lane and a relaunch's narrowing both rest on it. Taken as a
    // shape, not as a value — the daemon knows the modes it acts on; this file imports
    // nothing but node builtins.
    const mode = modeOf(s);
    if (event === "UserPromptSubmit")
      return ask(sock, { op: "notes", session }, 300).then((r) =>
        r?.op === "notes" && typeof r.text === "string" && r.text
          ? JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: r.text } })
          : null,
      );
    if (event === "Stop")
      return ask(
        sock,
        { op: "stop", session, active: s.stop_hook_active === true, ...(mode ? { mode } : {}) },
        300,
      ).then((r) => (r?.op === "block" ? JSON.stringify({ decision: "block", reason: r.reason }) : null));
    // The attention id the adapter puts on attention.needed (claude-code.ts), so the
    // receiver's Allow / Deny names this very prompt: the tool call's own id where the
    // payload has one (none does to date), else a hash of the prompt, the tool and its
    // input. Spelled out twice, here and there, and held to each other by a test.
    const tool =
      typeof s.tool_name === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(s.tool_name) ? s.tool_name : undefined;
    const turn = typeof s.prompt_id === "string" ? s.prompt_id : undefined;
    const attention =
      typeof s.tool_use_id === "string"
        ? s.tool_use_id
        : `perm-${createHash("sha256")
            .update(`${turn ?? ""}|${tool ?? ""}|${JSON.stringify(s.tool_input ?? null)}`)
            .digest("hex")
            .slice(0, 16)}`;
    // And the thread that asks, and when: a session's hooks all report under its id, so
    // these are what tell the daemon which later event is about THIS question (a
    // subagent's tool ending in the background says nothing about the main thread's).
    return ask(
      sock,
      { op: "permission", session, attention, ...(tool ? { tool } : {}), agent: threadOf(s).agent, at },
      125_000,
    ).then((r) =>
      r?.op === "decision"
        ? JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PermissionRequest",
              decision:
                r.behavior === "allow"
                  ? { behavior: "allow" }
                  : { behavior: "deny", message: r.message || "Denied by the owner (sessionpipe control)." },
            },
          })
        : null,
    );
  }

  /** The timing line; the process exits 0 right after. */
  function finish(spawned: boolean): void {
    const total = Number(process.hrtime.bigint() - t0) / 1e6;
    const ms = workMs ?? total;
    try {
      mkdirSync(state, { recursive: true });
      appendFileSync(
        path.join(state, "timing.jsonl"),
        `${JSON.stringify({ at: Date.now(), harness, event, ms: Math.round(ms * 10) / 10, spawned, ...(workMs !== null ? { control_wait_ms: Math.round(total - workMs) } : {}) })}\n`,
      );
    } catch {}
  }
  function pick(names: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const n of names) if (env[n] !== undefined) out[n] = env[n] as string;
    return out;
  }
  function anySinkAbove(tier: number): boolean {
    try {
      const c = JSON.parse(readFileSync(configFile(), "utf8")) as {
        sinks?: { tier?: number; max_tier?: number; paused?: string }[];
      };
      // The tier a sink is sent at (run.ts buildSinks): capped by the receiver's max_tier, and
      // whole (a 0.5 that an older `sink add --tier 0.5` stored is sent as 0).
      return (c.sinks ?? []).some((s) => Math.trunc(Math.min(Number(s.tier), s.max_tier ?? 3)) > tier && !s.paused);
    } catch {
      return false;
    }
  }
  function sessionIdOf(stdin: string): string {
    const m = /"(?:session_id|sessionId|sessionID|conversationId|conversation_id)"\s*:\s*"([^"]{1,128})"/.exec(stdin);
    return m?.[1] ?? "";
  }
  /** The status line's `rate_limits` as one short line (`5h 23% · week 41%`), and as
   *  the text a change is told by. Empty when the account has none. */
  function statusLimits(stdin: string): { line: string; sig: string } {
    let rl: unknown;
    try {
      rl = (JSON.parse(stdin) as { rate_limits?: unknown }).rate_limits;
    } catch {}
    if (!rl || typeof rl !== "object") return { line: "", sig: "" };
    const label: Record<string, string> = { five_hour: "5h", seven_day: "week", spend_limit: "spend" };
    const parts = Object.entries(rl as Record<string, { used_percentage?: unknown }>)
      .filter(([, w]) => typeof w?.used_percentage === "number")
      .map(([id, w]) => `${label[id] ?? id} ${Math.round(w.used_percentage as number)}%`);
    return parts.length ? { line: parts.join(" · "), sig: JSON.stringify(rl) } : { line: "", sig: "" };
  }
  /** A change of limits, at most one a minute per config dir (one account each): the
   *  stamp holds the last limits sent, its mtime when. */
  function limitsDue(sig: string): boolean {
    const dir = createHash("sha256")
      .update(env.CLAUDE_CONFIG_DIR ?? "")
      .digest("hex")
      .slice(0, 12);
    const stamp = path.join(state, "beats", `${harness}-limits-${dir}`);
    try {
      if (readFileSync(stamp, "utf8") === sig || Date.now() - statSync(stamp).mtimeMs < 60_000) return false;
    } catch {}
    try {
      mkdirSync(path.dirname(stamp), { recursive: true, mode: 0o700 });
      writeFileSync(stamp, sig, { mode: 0o600 });
    } catch {}
    return true;
  }
  /** One heartbeat per minute per session: the stamp file's mtime is the clock. */
  function beatDue(id: string): boolean {
    const stamp = path.join(state, "beats", `${harness}-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`);
    try {
      if (Date.now() - statSync(stamp).mtimeMs < 60_000) return false;
    } catch {}
    try {
      mkdirSync(path.dirname(stamp), { recursive: true, mode: 0o700 });
      writeFileSync(stamp, "", { mode: 0o600 });
    } catch {}
    return true;
  }
}

// Run as `node hook.js <harness> <event>`; importing this module runs nothing. The main
// module is known by its real path: node resolves symlinks for import.meta.url, argv[1]
// keeps the spelling it was given (/var → /private/var on macOS).
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  hookMain(process.argv.slice(2), process.env, {
    // fd 0 and 1 are the test runner's own (a read of 0 would block it); launcher.test.ts
    // and the bench run these two through the real binary.
    /* v8 ignore next -- see above */
    stdin: () => readFileSync(0),
    /* v8 ignore next -- see above */
    stdout: (text) => writeFileSync(1, text),
  }).then(() => process.exit(0));
