// SPDX-License-Identifier: Apache-2.0
// Grok Build (xAI) — control delivery (spec/CONTROL.md §6). Its CLI, `grok`, as the
// control daemon needs it: which `grok` to run, one headless turn (`grok -p … --output-
// format stream-json`, and `--resume <id>` for the next message), and its stream read as
// it arrives. Grok picks a new session's id itself (the `system`/`init` line), so the
// daemon names it after the command that started it (CONTROL.md §6 `start`), as for
// Antigravity. Shapes measured on grok 1.0.112, 2026-12-16:
//
//   {"type":"system","subtype":"init","cwd":…,"session_id":…,"model":…}
//   {"type":"assistant","message":{"content":[{"type":"text","text":…}]},"session_id":…}
//   {"type":"tool_call","subtype":"completed","tool_call":{"function":{"name":"write",
//     "result":{"error":[{…"text":"User cancelled the execution for tool `write`"}]}}}}
//   {"type":"result","subtype":"success","is_error":false,"result":…,"session_id":…}
//
// A headless run that needs an approval it can't ask for says so on stderr
// ("permission required: Write `…` was not run, as a headless run cannot ask for
// approval") and goes on without it.
import os from "node:os";
import path from "node:path";
import type { RunLevel, StartPermission } from "../control/verify.js";
import { deniedNote, findBinary, jobEnv, type Mode, type Reading, type RunResult, runFailure } from "./headless.js";

const LABEL = "Grok Build";

/** The `grok` to run: SESSIONPIPE_GROK, else on PATH, else where its installer puts it
 *  (`~/.grok/bin`). */
export function findGrok(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  return findBinary({
    override: env.SESSIONPIPE_GROK,
    names: process.platform === "win32" ? ["grok.exe", "grok.cmd"] : ["grok"],
    env,
    dirs: [
      path.join(env.GROK_HOME || path.join(home, ".grok"), "bin"),
      path.join(home, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ],
  });
}

/** Permission flags for a level. Read: `plan` (looks, changes nothing). Safe: `dontAsk`,
 *  which denies every tool call nobody is there to approve and says which. Auto: Grok's
 *  own `auto` mode. Inherit: no flag, so grok runs as it would by itself. Grok's
 *  `acceptEdits` refused a plain file write headless on 1.0.112, so there is no edits
 *  level. Never `bypassPermissions` or `--always-approve`: no path here writes them. */
export function grokModeFlags(level: RunLevel): string[] {
  if (level === "inherit") return [];
  if (level === "edits") throw new Error("Grok Build has no edits level");
  const mode = level === "read" ? "plan" : level === "safe" ? "dontAsk" : "auto";
  return ["--permission-mode", mode];
}

/** The levels a start may ask Grok for on a machine in `mode`. */
export const offeredLevels = (mode: Mode): StartPermission[] =>
  mode === "auto" ? ["read", "safe", "auto"] : ["read", "safe"];

/** What a start that names no level gets: what the machine's mode means for Grok. */
export const defaultLevel = (mode: Mode): RunLevel => mode;

/** One headless turn in the folder it is spawned in. The model is its own argument after
 *  `-m`. A message that starts with a dash would read as a flag after `-p`; a leading
 *  space keeps it the prompt. */
export function grokArgs(o: { permission: RunLevel; prompt: string; resume?: string; model?: string }): string[] {
  const prompt = o.prompt.startsWith("-") ? ` ${o.prompt}` : o.prompt;
  return [
    ...(o.resume ? ["--resume", o.resume] : []),
    ...(o.model ? ["-m", o.model] : []),
    ...grokModeFlags(o.permission),
    "--output-format",
    "stream-json",
    "-p",
    prompt,
  ];
}

/** The env a headless turn runs with. */
export const grokEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => jobEnv(env);

export interface GrokResult {
  ok: boolean;
  text: string;
}

/** One stream-json line, as much of it as the daemon uses. */
export interface GrokPiece {
  session?: string;
  /** Text an assistant message wrote. */
  text?: string;
  /** A tool the run wasn't allowed to use. */
  denied?: string;
  result?: GrokResult;
}

const CANCELLED = /User cancelled the execution for tool `([^`]{1,80})`/;

export function grokLine(line: string): GrokPiece | null {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object") return null;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const out: GrokPiece = {};
  if (str(j.session_id)) out.session = str(j.session_id);
  if (j.type === "assistant") {
    const content = ((j.message ?? {}) as { content?: unknown }).content;
    const text = Array.isArray(content)
      ? content
          .map((c) =>
            c && typeof c === "object" && (c as { type?: unknown }).type === "text"
              ? str((c as { text?: unknown }).text)
              : "",
          )
          .join("")
      : "";
    if (text) out.text = text;
  } else if (j.type === "tool_call" && j.subtype === "completed") {
    const m = CANCELLED.exec(JSON.stringify(j.tool_call ?? {}));
    if (m) out.denied = m[1] as string;
  } else if (j.type === "result") {
    out.result = { ok: j.is_error !== true && j.subtype === "success", text: str(j.result) };
  }
  return Object.keys(out).length ? out : null;
}

/** What grok's stderr says went wrong, in a line: the last line that isn't a permission
 *  note (those are told as denied tools). */
export function grokError(stderr: string | undefined): string {
  const lines = String(stderr || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("permission required:"));
  return (lines[lines.length - 1] ?? "").slice(0, 300);
}

/** The tools stderr says were not run for want of an approval. */
function deniedOnStderr(stderr: string | undefined): string[] {
  const out: string[] = [];
  for (const l of String(stderr || "").split("\n")) {
    const m = /^permission required: (\S+)/.exec(l.trim());
    if (m) out.push((m[1] as string).slice(0, 80));
  }
  return out;
}

/** A grok run read as it streams: the answer is its assistant messages, a paragraph each. */
export class GrokReading implements Reading {
  session: string | null = null;
  lines = 0;
  private buf = "";
  private result: GrokResult | null = null;
  private denied: string[] = [];

  get text(): string {
    return this.buf;
  }

  feed(line: string): boolean {
    this.lines++;
    const p = grokLine(line);
    if (!p) return false;
    if (p.session && !this.session) this.session = p.session;
    if (p.denied) this.denied.push(p.denied);
    if (p.result) this.result = p.result;
    if (!p.text) return false;
    if (this.buf && !this.buf.endsWith("\n\n")) this.buf += "\n\n";
    this.buf += p.text;
    return true;
  }

  outcome(res: RunResult): { failed: string } | { reply: string } {
    const broke = runFailure(LABEL, res);
    if (broke) return { failed: broke };
    const r = this.result;
    if (!r) {
      const why = grokError(res.stderr);
      return {
        failed: `Grok Build exited (${res.signal || `code ${res.code}`}) without an answer${why ? `: ${why}` : ""}`,
      };
    }
    if (!r.ok) return { failed: r.text || grokError(res.stderr) || "Grok Build reported an error" };
    const all = [...this.denied, ...deniedOnStderr(res.stderr)];
    const names = [...new Set(all)];
    // The streamed messages keep their paragraphs; `result` runs them together.
    const text = this.buf.trim() || r.text.trim() || "(Grok Build finished without a written reply.)";
    return { reply: text + deniedNote(names, Math.max(this.denied.length, names.length)) };
  }
}

export const reading = (): GrokReading => new GrokReading();
