// SPDX-License-Identifier: Apache-2.0
// Claude Code (Anthropic) — control delivery (spec/CONTROL.md §6). Claude Code on
// this machine, as the control daemon needs it: which `claude` to
// run and with which permission flags, where a session's transcript is and which
// folder it runs in, whether a live process holds it, and running one headless
// turn (`claude -p --resume`, `--fork-session`, `--session-id`). Ported from the
// spacesheep CLI's machine listener (lib/machine.js, 1.22), which ran it in
// production first.
import { execFile, execFileSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PICTURE_TYPES, type Picture, type PictureLimits, picturesFor } from "../control/pictures.js";
import { levelRank, type RunLevel, START_PERMISSIONS, type StartPermission } from "../control/verify.js";
import { withoutLineage } from "../launched-by.js";
import { reducePii } from "../privacy/pii.js";
import { redactSecrets } from "../privacy/secrets.js";
import {
  deniedNote,
  isExe,
  JOB_TIMEOUT_MS,
  type Login,
  type Mode,
  pictureBytes,
  probe,
  type RunOptions,
  type RunResult,
  runHeadless,
  STDERR_KEPT,
} from "./headless.js";

export { JOB_TIMEOUT_MS, type Login, type Mode, type RunResult, STDERR_KEPT };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A transcript someone else wrote this recently is in use. */
const LIVE_WRITE_MS = 90_000;

/** What a session held through the Agent SDK is given as `image` blocks (spec/ADAPTERS.md,
 *  Claude Code, Pictures): PNG, JPEG, GIF or WebP, at most 3 750 000 bytes (5 MB once
 *  base64-encoded, the API's smallest limit, on Amazon Bedrock) and 3000 px a side. A held
 *  session sends every picture again with each later turn, and once a request holds more
 *  than 20 the API holds each to a stricter limit on its sides; the docs say within
 *  3000 px is safe on every platform, and one refused there would fail that turn and
 *  every turn after it. In one message, pictures while their base64 stays within
 *  10 000 000 characters: under the lower request limits, and the transcript's first
 *  user message stays inside the 16 MB line its title is read from. Anything else is
 *  listed in the text, and Claude Code opens it from there, as it always has. `claude -p`
 *  and the in-place lanes have no way to take a picture but the text. */
export const CLAUDE_SDK_PICTURES: PictureLimits = {
  types: PICTURE_TYPES,
  maxBytes: 3_750_000,
  maxSide: 3000,
  maxBase64: 10_000_000,
};

/** A user message's `image` block, base64 (platform.claude.com/docs/en/build-with-claude/vision). */
export interface ClaudeImage {
  type: "image";
  source: { type: "base64"; media_type: string; data: string };
}

/** The `image` blocks for a message's pictures through the Agent SDK: those it takes
 *  (CLAUDE_SDK_PICTURES), in order, each read again and only if it is still the picture
 *  that was saved. */
export function claudeImages(pictures: readonly Picture[]): ClaudeImage[] {
  const out: ClaudeImage[] = [];
  for (const p of picturesFor(pictures, CLAUDE_SDK_PICTURES)) {
    const b = pictureBytes(p);
    if (b)
      out.push({
        type: "image",
        source: { type: "base64", media_type: p.type, data: Buffer.from(b).toString("base64") },
      });
  }
  return out;
}

/** Dotted versions by number, a missing part as 0: 1.9.0 < 1.10 = 1.10.0. */
export const cmpVersion = (a: string, b: string) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++)
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};

/** The `claude` to run: on PATH, else where the installers put it, else the newest
 *  copy the desktop app ships. Null when this machine has none. */
/** The bin folders of the node version managers (nvm, fnm, volta, asdf), newest node
 *  first within each, in the folders they use by default or the ones their variables name. */
export function versionManagerBins(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const out: string[] = [];
  const versions = (dir: string, tail: string[]): void => {
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => /^v?\d+(\.\d+)*$/.test(n));
    } catch {
      return;
    }
    for (const n of names.sort((a, b) => cmpVersion(a.replace(/^v/, ""), b.replace(/^v/, ""))).reverse())
      out.push(path.join(dir, n, ...tail));
  };
  versions(path.join(env.NVM_DIR || path.join(home, ".nvm"), "versions", "node"), ["bin"]);
  const fnmDirs = env.FNM_DIR
    ? [env.FNM_DIR]
    : [
        path.join(home, "Library", "Application Support", "fnm"),
        path.join(home, ".local", "share", "fnm"),
        path.join(home, ".fnm"),
      ];
  for (const d of fnmDirs) versions(path.join(d, "node-versions"), ["installation", "bin"]);
  out.push(path.join(env.VOLTA_HOME || path.join(home, ".volta"), "bin"));
  versions(path.join(env.ASDF_DATA_DIR || path.join(home, ".asdf"), "installs", "nodejs"), ["bin"]);
  return out;
}

export function findClaude(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  if (env.SESSIONPIPE_CLAUDE && isExe(env.SESSIONPIPE_CLAUDE)) return env.SESSIONPIPE_CLAUDE;
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
  for (const d of String(env.PATH || "").split(path.delimiter)) {
    if (!d || !path.isAbsolute(d)) continue;
    for (const n of names) if (isExe(path.join(d, n))) return path.join(d, n);
  }
  for (const p of [
    path.join(home, ".claude", "local", "claude"),
    path.join(home, ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ])
    if (isExe(p)) return p;
  // A node version manager's folders: launchd and systemd start the daemon with a bare
  // PATH, and a `claude` that `npm install -g` put under nvm was never found that way
  // (2026-11-05: "can't copy it (no --fork-session)" for a Claude Code that had the flag).
  for (const d of versionManagerBins(env, home)) if (isExe(path.join(d, "claude"))) return path.join(d, "claude");
  const app = path.join(home, "Library", "Application Support", "Claude", "claude-code");
  let versions: string[] = [];
  try {
    versions = readdirSync(app)
      .filter((n) => /^\d+(\.\d+)*$/.test(n))
      .sort(cmpVersion)
      .reverse();
  } catch {}
  for (const v of versions) {
    const p = path.join(app, v, "claude.app", "Contents", "MacOS", "claude");
    if (isExe(p)) return p;
  }
  return null;
}

/** One option's text in `claude --help`: its line and the deeper-indented lines under it. */
function optionBlock(help: string, flag: string): string | null {
  const lines = help.split("\n");
  const re = new RegExp(`^\\s{0,4}(?:-\\w, )?${flag.replace(/-/g, "\\-")}(?![\\w-])`);
  const start = lines.findIndex((l) => re.test(l));
  if (start < 0) return null;
  const out = [lines[start] as string];
  for (let i = start + 1; i < lines.length && lines[i]?.trim() && !/^\s{0,4}-/.test(lines[i] as string); i++)
    out.push(lines[i] as string);
  return out.join(" ");
}

export interface Caps {
  hasMode: boolean;
  modes: string[];
  promptsNone: boolean;
  fork: boolean;
  /** `--output-format stream-json` with `--include-partial-messages`: the answer can be
   *  forwarded as it is written. Optional so older callers' literals still type. */
  stream?: boolean;
  /** Why `claude --help` couldn't be read, when it couldn't: it timed out (a machine still
   *  starting up), or failed without listing `--permission-mode`. Such caps say nothing
   *  about this Claude Code's modes, so they are never read as "it has none". */
  unread?: string;
}

export function parseCaps(help: string): Caps {
  const pm = optionBlock(help, "--permission-mode");
  const pp = optionBlock(help, "--permission-prompts");
  return {
    hasMode: !!pm,
    modes: pm ? [...pm.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1] as string) : [],
    promptsNone: !!pp && /"none"/.test(pp),
    fork: !!optionBlock(help, "--fork-session"),
    stream: !!optionBlock(help, "--include-partial-messages"),
  };
}

/** The `--permission-mode` each level (CONTROL.md §3.1) is, where it is one mode. */
const LEVEL_MODE: Record<Exclude<StartPermission, "safe">, string> = {
  read: "plan",
  edits: "acceptEdits",
  auto: "auto",
};

/** Permission flags for a level (a machine's mode is one: safe, auto, inherit). Read:
 *  plan mode. Safe: `dontAsk` (nothing that needs approval runs). Edits: acceptEdits.
 *  Auto: Claude Code's own auto mode. Inherit: none, so the turn starts in the mode
 *  Claude Code picks by itself here, its settings' `permissions.defaultMode` (a resume
 *  too: Claude Code never restores a session's earlier mode). A level this Claude Code
 *  has no mode for is a refusal, never another level, and so is every level but inherit
 *  while its --help can't be read (safe would otherwise run with no flag at all). Never
 *  bypassPermissions — no path here writes it. */
export function modeFlags(level: RunLevel, caps: Caps): { args: string[] } | { error: string } {
  if (level === "inherit") return { args: [] };
  if (caps.unread)
    return { error: `this machine couldn't read its Claude Code's options (${caps.unread}); try again in a minute` };
  if (level === "auto" && !caps.modes.includes("auto"))
    return { error: "this machine is in auto mode, but its Claude Code has no auto permission mode" };
  if (level !== "safe") {
    const m = LEVEL_MODE[level];
    if (!caps.modes.includes(m)) return { error: `this machine's Claude Code has no ${m} permission mode` };
    return { args: ["--permission-mode", m] };
  }
  if (caps.modes.includes("dontAsk")) return { args: ["--permission-mode", "dontAsk"] };
  const args: string[] = [];
  if (caps.hasMode)
    args.push(
      "--permission-mode",
      caps.modes.includes("manual") && !caps.modes.includes("default") ? "manual" : "default",
    );
  if (caps.promptsNone) args.push("--permission-prompts", "none");
  return { args };
}

/** The widest level a start may name on a machine in `mode`: the mode itself, and safe
 *  on an inherit machine, whose own default sessionpipe can't rank, so a message there may
 *  only narrow to a level that never runs anything needing approval. */
export const ceilingLevel = (mode: Mode): StartPermission => (mode === "inherit" ? "safe" : mode);

/** The levels a start may ask Claude Code for on a machine in `mode`: never above its
 *  ceiling, and each only where `claude --help` lists the mode it maps to (safe always).
 *  None while that --help couldn't be read: an offered safe would be taken and then run
 *  with no permission flag at all. */
export function offeredLevels(mode: Mode, caps: Caps): StartPermission[] {
  if (caps.unread) return [];
  return START_PERMISSIONS.filter(
    (l) => levelRank(l) <= levelRank(ceilingLevel(mode)) && (l === "safe" || caps.modes.includes(LEVEL_MODE[l])),
  );
}

/** What a start that names no level gets: what the machine's mode means for Claude Code. */
export const defaultLevel = (mode: Mode): RunLevel => mode;

/** The settings files a run reads, besides managed settings: the person's own, then the
 *  folder's `.claude/settings.json` and `.claude/settings.local.json`. That is what
 *  `claude -p` reads when it is given no `--setting-sources` (2.1.327). The daemon says it
 *  to the Agent SDK only where the SDK's own default already reads the same three
 *  (`sdkReadsAllSettings`), so saying it widens nothing: it only keeps a later SDK from
 *  reading fewer. Never fewer, never others. */
export const SETTING_SOURCES: readonly string[] = ["user", "project", "local"];

/** The first Agent SDK whose `query()` reads every settings file when it is not told which:
 *  0.2.87 and every release before it set `settingSources ?? []` there and so pass
 *  `--setting-sources ""` (no settings files at all); 0.2.89 (0.2.88 was never published)
 *  passes the flag only when it was given, and the Claude Code it bundles reads user,
 *  project and local unless the flag says otherwise. Read in each release's shipped
 *  `sdk.mjs` and `cli.js`. */
export const SDK_ALL_SETTINGS_FROM = "0.2.89";

/** Whether an Agent SDK of this version already reads all of SETTING_SOURCES by default,
 *  so that naming them changes nothing. A version that is not plain `x.y.z` is not known
 *  to: an older SDK is told nothing, as before, and still reads no settings at all. */
export function sdkReadsAllSettings(version: unknown): boolean {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  return cmpVersion(version, SDK_ALL_SETTINGS_FROM) >= 0;
}

/** Why Claude Code left out the allow rules of the folder's own settings, as one of the
 *  reasons it gives (2.1.327), or `other` for one it gives that this list does not know. */
export type DroppedRules = "untrusted" | "no_folder" | "trust_ignored" | "moved" | "other";

/** Claude Code's own line on stderr when it left out those rules, printed once per process
 *  in `-p` and under the Agent SDK alike: `Ignoring 1 permissions.allow entry from
 *  .claude/settings.json: this workspace has not been trusted. Run Claude Code …`
 *  (conformance/control-claude-folder-rules.json). Only the kind of reason is taken from
 *  it, never its words: what reaches a reply is sessionpipe's own fixed text. */
const DROPPED_LINE = /^Ignoring \d{1,6} permissions\.allow entr(?:y|ies) from [^:\n]{1,200}: (.+)$/;
const REASONS: [string, DroppedRules][] = [
  ["this workspace has not been trusted.", "untrusted"],
  ["a session with no working directory is never trusted.", "no_folder"],
  ["no workspace trust record counts in this process", "trust_ignored"],
  ["this session has moved and still reads its project settings", "moved"],
];
/** The longest line read: Claude Code's own is under 400 characters. */
export const STDERR_LINE_MAX = 2000;

/** Whether ONE whole line of stderr is Claude Code saying it left the rules out, and why. */
export function droppedRules(line: string): DroppedRules | null {
  if (line.length > STDERR_LINE_MAX) return null;
  const m = DROPPED_LINE.exec(line);
  if (!m) return null;
  return REASONS.find(([start]) => (m[1] as string).startsWith(start))?.[1] ?? "other";
}

/** The same, over what a run kept of its stderr: whole lines only. When `cut` (the text is
 *  the end of a longer stream), its first line may be the tail of a longer one and is not
 *  read; a last line with no newline yet is not whole and is not read either. */
export function droppedInStderr(stderr: string | null | undefined, cut: boolean): DroppedRules | null {
  const lines = String(stderr || "").split("\n");
  lines.pop();
  for (const line of cut ? lines.slice(1) : lines) {
    const d = droppedRules(line);
    if (d) return d;
  }
  return null;
}

/** Reads a stream of stderr chunks as whole lines, handing each to `onLine`. A line longer
 *  than STDERR_LINE_MAX is skipped whole, its end included, so no tail of a long line is
 *  ever read as a line of its own. */
export function stderrLines(onLine: (line: string) => void): (chunk: string) => void {
  let part = "";
  let long = false;
  return (chunk) => {
    let text = chunk;
    for (let nl = text.indexOf("\n"); nl >= 0; nl = text.indexOf("\n")) {
      const line = part + text.slice(0, nl);
      if (!long && line.length <= STDERR_LINE_MAX) onLine(line);
      part = "";
      long = false;
      text = text.slice(nl + 1);
    }
    part += text;
    if (part.length > STDERR_LINE_MAX) {
      part = "";
      long = true;
    }
  };
}

/** What a reply says when Claude Code had left out the folder's own allow rules: one fixed
 *  sentence for each reason, in sessionpipe's words. It never tells anyone to trust a
 *  folder: the folder is whatever a receiver or an asking session named, and trusting it
 *  lets its hooks, MCP servers and settings run in every later run there. */
export const DROPPED_NOTES: Record<DroppedRules, string> = {
  untrusted:
    "(Claude Code left out the allow rules in this folder's own settings: it counts them only in a folder a person has trusted in Claude Code. Trusting a folder also lets its hooks, MCP servers and settings run, for every later run there; do it only for a folder whose `.claude` settings you have read.)",
  no_folder:
    "(Claude Code left out the allow rules in this folder's own settings: it never counts them for a session that has no working folder.)",
  trust_ignored:
    "(Claude Code left out the allow rules in this folder's own settings: it was started so that no folder counts as trusted.)",
  moved:
    "(Claude Code left out the allow rules in this folder's own settings: the session had moved from the folder it started in, and it counts them only when both folders are trusted.)",
  other:
    "(Claude Code left out the allow rules in this folder's own settings, for a reason Claude Code gave on its error output.)",
};

/** What a turn that nobody was there to approve says after its reply (spec/CONTROL.md
 *  §3.1: what would ask "is denied and named in the reply"): the tools it was denied, and,
 *  when Claude Code had left out the folder's own allow rules, that it did and why, in the
 *  fixed words above. Nothing when nothing was denied: the rules left out then stopped
 *  nothing. */
export function refusedNote(denials: unknown, dropped: DroppedRules | null): string {
  const list = (Array.isArray(denials) ? denials : []) as ({ tool_name?: unknown } | null)[];
  if (!list.length) return "";
  const names = [...new Set(list.map((d) => d?.tool_name).filter((n): n is string => typeof n === "string"))];
  return deniedNote(names, list.length) + (dropped ? `\n\n${DROPPED_NOTES[dropped]}` : "");
}

/** How a headless run prints: streamed where this Claude Code can, else one JSON at the end. */
export function outputArgs(caps: { stream?: boolean }): string[] {
  return caps.stream
    ? ["--output-format", "stream-json", "--verbose", "--include-partial-messages"]
    : ["--output-format", "json"];
}

/** One headless `claude -p` run: a new session (`session`), or the next message of one
 *  (`resume`, optionally as a fork). The model is its own argument after `--model`, and
 *  a prompt that starts with a dash gets a leading space, so it is never read as a flag. */
export function claudeArgs(o: {
  caps: Caps;
  level: RunLevel;
  prompt: string;
  session?: string;
  resume?: string;
  fork?: boolean;
  model?: string;
  allowedTools?: string[];
}): { args: string[] } | { error: string } {
  const mf = modeFlags(o.level, o.caps);
  if ("error" in mf) return mf;
  const where = o.resume
    ? ["--resume", o.resume, ...(o.fork ? ["--fork-session"] : [])]
    : ["--session-id", o.session as string];
  return {
    args: [
      "-p",
      ...outputArgs(o.caps),
      ...mf.args,
      ...(o.model ? ["--model", o.model] : []),
      ...(o.allowedTools?.length ? [`--allowedTools=${o.allowedTools.join(",")}`] : []),
      ...where,
      o.prompt.startsWith("-") ? ` ${o.prompt}` : o.prompt,
    ],
  };
}

/** The env a headless turn runs with: ours, minus the markers that make Claude Code
 *  think it runs inside another session and minus any lineage this process inherited
 *  (jobEnv), with CLAUDE_CONFIG_DIR naming the account. */
export function claudeEnv(configDir?: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const e = withoutLineage(env);
  for (const k of [
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_SSE_PORT",
  ])
    delete e[k];
  e.SESSIONPIPE_CONTROL_JOB = "1";
  if (configDir !== undefined) {
    if (path.resolve(configDir) === path.resolve(os.homedir(), ".claude")) delete e.CLAUDE_CONFIG_DIR;
    else e.CLAUDE_CONFIG_DIR = configDir;
  }
  return e;
}

/** Whether Claude Code is signed in for one account, in Claude Code's own words
 *  (`claude auth status --json`). `loggedIn: null` means this Claude Code can't say
 *  (too old for `auth status`, or it didn't answer): never a reason to refuse. */
export function parseAuthStatus(stdout: string | null | undefined): Login {
  const text = String(stdout || "").trim();
  const start = text.indexOf("{");
  if (start < 0) return { loggedIn: null };
  try {
    const j = JSON.parse(text.slice(start)) as Record<string, unknown>;
    if (typeof j.loggedIn !== "boolean") return { loggedIn: null };
    return {
      loggedIn: j.loggedIn,
      ...(typeof j.authMethod === "string" ? { method: j.authMethod } : {}),
      ...(typeof j.subscriptionType === "string" ? { subscription: j.subscriptionType } : {}),
    };
  } catch {
    return { loggedIn: null };
  }
}

/** Ask Claude Code whether the account in `configDir` (the default one when omitted)
 *  is signed in, from this process — which is the point: a login kept in the macOS
 *  keychain is readable from the screen's own session and not from a background
 *  service on a Mac nobody is logged in to, or from an ssh shell, so a headless turn
 *  started there dies with "please run /login". */
export function claudeLogin(bin: string, configDir?: string, env: NodeJS.ProcessEnv = process.env): Promise<Login> {
  // Through `probe`: a .cmd shim (an npm install on Windows) can't be spawned bare, and
  // execFile's synchronous throw would reject this promise and take doctor down with it.
  const c = probe(bin, ["auth", "status", "--json"]);
  return new Promise((resolve) => {
    execFile(
      c.file,
      c.args,
      { encoding: "utf8", timeout: 20_000, env: claudeEnv(configDir, env), maxBuffer: 256 * 1024, shell: c.shell },
      // `auth status` may exit non-zero when signed out; its JSON still says so.
      (_err, stdout) => resolve(parseAuthStatus(stdout)),
    );
  });
}

/** The command that signs one account in, quoted for a sentence. */
export function loginCommand(configDir: string | undefined): string {
  const home = os.homedir();
  const isDefault = !configDir || path.resolve(configDir) === path.resolve(home, ".claude");
  return isDefault ? "`claude auth login`" : `\`CLAUDE_CONFIG_DIR=${configDir.replace(home, "~")} claude auth login\``;
}

/** What to tell the person when an account isn't signed in for the daemon. */
export function loginHint(configDir: string | undefined, platform: NodeJS.Platform = process.platform): string {
  const shown = configDir ? configDir.replace(os.homedir(), "~") : "~/.claude";
  const login = loginCommand(configDir);
  if (platform === "darwin")
    return `Claude Code (${shown}) isn't signed in as this machine's background service sees it. On a Mac its login lives in the login keychain, which a background service can read only while someone is logged in at the screen: log in at the Mac, or run ${login} there.`;
  return `Claude Code (${shown}) isn't signed in on this machine: run ${login} there.`;
}

/** A terminal's escape sequences (colours, cursor moves), which a command's stderr can
 *  carry; built from the character's code so the pattern holds no control character. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

/** Why a `--help` run failed, in the run's own words: the first line it wrote to stderr
 *  (a `claude` that is a script whose `node` isn't on the service's PATH says "env: node:
 *  No such file or directory"), else how it ended. One line, at most 200 characters, with
 *  the home folder written `~` and anything shaped like a secret removed: the line goes
 *  into a refusal, which the receiver shows to the person who sent the message. "Failed"
 *  alone told them nothing to act on. */
export function helpFailure(
  err: { code?: string | number; status?: number | null; signal?: string | null; stderr?: unknown } | null | undefined,
  home: string = os.homedir(),
): string {
  if (err?.code === "ENOENT") return "failed: no such file";
  if (err?.code === "EACCES") return "failed: the file can't be run (permission denied)";
  const plain = Array.from(String(err?.stderr ?? "").replace(ANSI, ""))
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      return c === 10 || (c >= 32 && c !== 127);
    })
    .join("");
  const line = plain
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .find((l) => l.length > 0);
  if (line) {
    const said = redactSecrets(reducePii(line, home));
    return `failed: ${said.length > 200 ? `${said.slice(0, 199)}…` : said}`;
  }
  if (err?.signal) return `failed: killed by ${err.signal}`;
  if (typeof err?.status === "number") return `failed with exit code ${err.status}`;
  return "failed";
}

/** What `claude --help` lists. A run that fails still counts when it printed its
 *  `--permission-mode` line; one that didn't (a timeout on a machine still starting up,
 *  most often) is `unread`, never a Claude Code with no modes, and says why (helpFailure). */
export function detectCaps(bin: string, timeoutMs = 30_000): Caps {
  const c = probe(bin, ["--help"]); // a claude.cmd shim can't be spawned bare (#165)
  try {
    return parseCaps(
      execFileSync(c.file, c.args, {
        encoding: "utf8",
        timeout: timeoutMs,
        env: claudeEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 4 * 1024 * 1024,
        shell: c.shell,
      }),
    );
  } catch (e) {
    const err = e as {
      stdout?: string;
      stderr?: string;
      code?: string;
      status?: number | null;
      signal?: string | null;
    };
    const caps = parseCaps(String(err?.stdout || ""));
    if (caps.hasMode) return caps;
    const why = err?.code === "ETIMEDOUT" ? `timed out after ${timeoutMs / 1000} s` : helpFailure(err);
    return { ...caps, unread: `\`${path.basename(bin)} --help\` ${why}` };
  }
}

export interface Transcript {
  file: string;
  configDir: string;
  project: string;
}

/** What the lookup of a transcript asks of the disk: whether a path is a file, and what a
 *  folder holds. The disk's own unless a test hands in one that ignores case, or one
 *  that tells it apart, whatever the machine the test runs on does. */
export interface Disk {
  statSync(file: string): { isFile(): boolean };
  readdirSync(folder: string): string[];
}
const DISK: Disk = { statSync, readdirSync };

/** <config dir>/projects/<folder>/<session>.jsonl in one Claude Code config dir.
 *
 *  Each project folder is asked for the file by its path, and the folder that answers is
 *  then listed to see under which name: a disk that ignores case (macOS, Windows) opens
 *  `8c13….jsonl` for `8C13…`, and the session that answers is then one that nothing else
 *  on the machine knows by that spelling. Its registry row and its hooks name it as its
 *  harness wrote it, so a session found the other way was open in a window, mid-turn,
 *  and looked idle (spec/CONTROL.md §6, What counts as held). Only the folder that
 *  answered is listed: listing every one is a quarter of a second on a machine with
 *  600,000 transcripts, several times a message, on the daemon's one thread.
 *
 *  `anySpelling` asks the other question: is there a file a NEW session of this id would
 *  be written into. The disk is asked for the id as given, in lower case and in upper
 *  case, so a disk that tells them apart gives the answer one that doesn't would. */
function transcriptIn(session: string, dir: string, anySpelling: boolean, disk: Disk): Transcript | null {
  let projects: import("node:fs").Dirent[] = [];
  try {
    projects = readdirSync(path.join(dir, "projects"), { withFileTypes: true });
  } catch {
    return null;
  }
  const spellings = anySpelling ? [...new Set([session, session.toLowerCase(), session.toUpperCase()])] : [session];
  const same = anySpelling ? (n: string, want: string) => n.toLowerCase() === want.toLowerCase() : Object.is;
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const folder = path.join(dir, "projects", p.name);
    for (const spelling of spellings) {
      const want = `${spelling}.jsonl`;
      try {
        if (!disk.statSync(path.join(folder, want)).isFile()) continue;
        const name = disk.readdirSync(folder).find((n) => same(n, want));
        if (name) return { file: path.join(folder, name), configDir: dir, project: p.name };
      } catch {}
    }
  }
  return null;
}

/** <config dir>/projects/<folder>/<session>.jsonl in any Claude Code config dir: the
 *  session of exactly that id, or with `anySpelling` whatever is filed under the id in
 *  any case (the test for "this new session's id is taken"). */
export function findTranscript(
  session: string,
  dirs: readonly string[],
  o: { anySpelling?: boolean; disk?: Disk } = {},
): Transcript | null {
  if (!UUID_RE.test(session)) return null;
  for (const dir of dirs) {
    const t = transcriptIn(session, dir, !!o.anySpelling, o.disk ?? DISK);
    if (t) return t;
  }
  return null;
}

/** Every config dir that holds this session's transcript, in the order given. One
 *  session id can be filed in several accounts: a transcript copied between homes, the
 *  same id resumed under another account. There were six such ids on one Mac in
 *  October 2026, and picking the first — which is what reading one home does — put a
 *  message into an account that was signed out. */
export function findTranscripts(session: string, dirs: readonly string[]): Transcript[] {
  if (!UUID_RE.test(session)) return [];
  const out: Transcript[] = [];
  for (const dir of dirs) {
    const t = transcriptIn(session, dir, false, DISK);
    if (t) out.push(t);
  }
  return out;
}

/** Which Claude Code account a session belongs to, when more than one has its
 *  transcript: the one whose own `sessions/` says a live process holds it. `ambiguous`
 *  is a refusal rather than a guess — it names every account that has the transcript,
 *  and in `live` the ones holding it open, which is none of them or more than one. Both
 *  are named by their directory name alone, since an ack travels to the receiver. Null
 *  when no account has the session at all. */
export type HomeChoice = { transcript: Transcript } | { ambiguous: string[]; live: string[] };

const homeName = (t: Transcript) => path.basename(t.configDir);

export function resolveHome(session: string, dirs: readonly string[]): HomeChoice | null {
  const all = findTranscripts(session, dirs);
  if (!all.length) return null;
  if (all.length === 1) return { transcript: all[0] as Transcript };
  const live = all.map((t) => ({ t, rows: liveRecords(session, t.configDir) })).filter((x) => x.rows.length > 0);
  if (live.length === 1) return { transcript: (live[0] as { t: Transcript }).t };
  const linked = oneThroughLinks(live);
  if (linked) return { transcript: linked };
  return {
    ambiguous: [...new Set(all.map(homeName))].sort(),
    live: [...new Set(live.map((x) => homeName(x.t)))].sort(),
  };
}

const realOf = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    /* v8 ignore next -- the file was just read; gone since, keep its path */
    return p;
  }
};
const isLink = (p: string): boolean => {
  try {
    return lstatSync(path.resolve(p)).isSymbolicLink();
  } catch {
    /* v8 ignore next -- the folder was just read through; gone since, treat as not owning */
    return true;
  }
};

/** Accounts that share one `projects/` and one `sessions/` folder by symlink (several
 *  logins on one machine, one history) each find the same transcript and the same live
 *  row. That is one session held by one process, not a choice between accounts: a message
 *  goes into that process, whichever directory names it. Collapsed only when every live
 *  copy is one file on disk and every live row one registry file, so a real choice (two
 *  files, or two processes) still refuses, and with nothing live it still refuses, since a
 *  copy would need an account. The one kept is the account whose folders are its own. */
function oneThroughLinks(live: readonly { t: Transcript; rows: LiveRecord[] }[]): Transcript | null {
  if (live.length < 2) return null;
  if (new Set(live.map((x) => realOf(x.t.file))).size !== 1) return null;
  const rows = new Set(live.flatMap((x) => x.rows.map((r) => realOf(r.file))));
  if (rows.size !== 1) return null;
  const own = live.find(
    ({ t }) =>
      !isLink(t.configDir) &&
      !isLink(path.join(t.configDir, "projects")) &&
      !isLink(path.join(t.configDir, "sessions")),
  );
  return (own ?? (live[0] as { t: Transcript })).t;
}

const projectName = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

/** The folder a session runs in, from its transcript's own records (never from a
 *  command): the `cwd` whose project name is the folder the transcript is filed
 *  under, else the first `cwd`. Streams; a line over 2 MB is skipped. */
export function sessionFolder(t: Transcript, cap = 8 * 1024 * 1024): string | null {
  let first: string | null = null;
  let count = 0;
  let fd: number | undefined;
  const look = (line: Buffer): string | null => {
    if (line.indexOf('"cwd"') < 0) return null;
    let j: { cwd?: unknown };
    try {
      j = JSON.parse(line.toString("utf8"));
    } catch {
      return null;
    }
    if (!j || typeof j.cwd !== "string" || !path.isAbsolute(j.cwd)) return null;
    if (projectName(j.cwd) === t.project) return j.cwd;
    first ??= j.cwd;
    count++;
    return null;
  };
  try {
    fd = openSync(t.file, "r");
    const buf = Buffer.alloc(256 * 1024);
    let pos = 0;
    let rest = Buffer.alloc(0);
    let skipping = false;
    while (pos < cap && count < 50) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (!n) {
        if (!skipping && rest.length) {
          const hit = look(rest);
          if (hit) return hit;
        }
        break;
      }
      pos += n;
      let chunk = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      let nl = chunk.indexOf(10);
      while (nl >= 0) {
        const line = chunk.subarray(0, nl);
        chunk = chunk.subarray(nl + 1);
        if (skipping) skipping = false;
        else {
          const hit = look(line);
          if (hit) return hit;
        }
        nl = chunk.indexOf(10);
      }
      if (chunk.length > 2 * 1024 * 1024) {
        skipping = true;
        rest = Buffer.alloc(0);
      } else rest = skipping ? Buffer.alloc(0) : Buffer.from(chunk);
    }
  } catch {
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {}
  }
  return first;
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/** One live Claude Code process's registry row, `<config>/sessions/<pid>.json`, as the
 *  in-place `inbox` lane needs it (spec/CONTROL.md §6.3). Every session that registers
 *  files one — a terminal window, the desktop app and a claude.ai bridge worker alike,
 *  all of them `kind: "interactive"`; a `-p` one-shot's row is not one of those. */
export interface LiveRecord {
  /** The config dir this row was read from: the lane never crosses accounts. */
  configDir: string;
  file: string;
  pid: number;
  /** Claude Code's own local inbox for this process, or null when it published none. */
  socket: string | null;
  /** 1 is the only inbox protocol this code speaks; anything else is refused. */
  peerProtocol: number | null;
  /** The process's start time as the registry spells it (UTC), so a recycled pid can be
   *  told from the process that filed the row. */
  procStart: string | null;
  status: string | null;
  /** `interactive` for a session the harness holds open for the person. */
  kind: string | null;
  entrypoint: string | null;
  /** `<pid>.<sha>.key`, 0600: where the inbox's auth token lives (needed off macOS). */
  keyFile: string | null;
}

const registryRow = (file: string, configDir: string, j: Record<string, unknown>): LiveRecord => {
  const pid = Number(j.pid ?? path.basename(file).slice(0, -5));
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  let keyFile: string | null = null;
  try {
    // Claude Code's own spelling: `<pid>.<64 hex>.key`, 0600, beside the registry row.
    const want = new RegExp(`^${pid}\\.[0-9a-f]{64}\\.key$`);
    const hit = readdirSync(path.dirname(file)).find((n) => want.test(n));
    if (hit) keyFile = path.join(path.dirname(file), hit);
  } catch {}
  return {
    configDir,
    file,
    pid,
    socket: str(j.messagingSocketPath),
    peerProtocol: typeof j.peerProtocol === "number" ? j.peerProtocol : null,
    procStart: str(j.procStart),
    status: str(j.status),
    kind: str(j.kind),
    entrypoint: str(j.entrypoint),
    keyFile,
  };
};

/** Every live registry row for this session, across the config dirs given. A row whose
 *  pid is gone is not one: the file outlives the process. One registry file seen through
 *  several dirs (accounts that link `sessions/` to one folder) is one row, not one per
 *  account: kept as `prefer`'s copy when that dir is among them, so the row names the
 *  account the caller resolved the session to (the `other_home` check compares the two),
 *  else as the first dir's. */
export function liveRecords(session: string, dirs: string | readonly string[], prefer?: string): LiveRecord[] {
  const out: LiveRecord[] = [];
  const at = new Map<string, number>();
  for (const dir of typeof dirs === "string" ? [dirs] : dirs) {
    let names: string[] = [];
    try {
      names = readdirSync(path.join(dir, "sessions")).filter((n) => /^\d+\.json$/.test(n));
    } catch {
      continue;
    }
    for (const n of names) {
      const file = path.join(dir, "sessions", n);
      let j: Record<string, unknown>;
      try {
        j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (String(j.sessionId) !== session) continue;
      const row = registryRow(file, dir, j);
      if (!pidAlive(row.pid)) continue;
      const real = realOf(file);
      const seen = at.get(real);
      if (seen === undefined) {
        at.set(real, out.length);
        out.push(row);
      } else if (prefer !== undefined && path.resolve(dir) === path.resolve(prefer)) out[seen] = row;
    }
  }
  return out;
}

/** The ONE live process that holds this session, or null. Two rows — two accounts, or
 *  two processes in one — is a refusal rather than a guess: a lane that writes into a
 *  live session has to know which process it is writing to (spec/CONTROL.md §6.3).
 *  `prefer` is the account the session was resolved to (`liveRecords`). */
export function liveRecord(session: string, dirs: string | readonly string[], prefer?: string): LiveRecord | null {
  const all = liveRecords(session, dirs, prefer);
  return all.length === 1 ? (all[0] as LiveRecord) : null;
}

/** A Claude Code process holds this session right now: its registry file,
 *  <config>/sessions/<pid>.json, names it and the pid is alive (interactive and
 *  Agent SDK sessions both file one). */
export function liveProcess(session: string, configDir: string): boolean {
  return liveRecords(session, configDir).length > 0;
}

/** Claude Code's own permission modes, by how much a turn may do in them without being
 *  asked about (its own order, 2.1.310). `plan` writes nothing at all. `default`,
 *  `manual` and `dontAsk` share a step: none of them lets anything through that needs
 *  approval — the first two ask the person, `dontAsk` refuses instead. `acceptEdits`
 *  writes files; `auto` runs most things; `bypassPermissions` asks about nothing.
 *
 *  Used to tell one mode from another and to compare two, never to pick one. -1 is "not
 *  a mode this code knows", which compares below everything. */
export const MODE_RANK: Record<string, number> = {
  plan: 0,
  default: 1,
  manual: 1,
  dontAsk: 1,
  acceptEdits: 2,
  auto: 3,
  bypassPermissions: 4,
};
export const CLAUDE_MODES = Object.keys(MODE_RANK);
export const modeRank = (m: string | null | undefined): number => (m && m in MODE_RANK ? (MODE_RANK[m] as number) : -1);

/** The permission mode a hook payload reports for its own session, or null. Claude Code
 *  writes `permission_mode` on every hook payload; `permissionMode` is the spelling its
 *  transcript records use, and is read too so one reader serves both.
 *
 *  This is the only place a mode the person chose at the keyboard can be read from: a
 *  session's registry row doesn't carry it, and the transcript names it only on turns
 *  that happen to record one. hook.ts repeats the shape test, because it imports nothing
 *  but node builtins. */
export function hookMode(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as { permission_mode?: unknown; permissionMode?: unknown };
  const v = typeof p.permission_mode === "string" ? p.permission_mode : p.permissionMode;
  return typeof v === "string" && CLAUDE_MODES.includes(v) ? v : null;
}

/** The permission class Claude Code's own inbox checks a sender's declared class
 *  against (2.1.310): `bypassPermissions` is `bypass`; a mode that prompts before it
 *  acts is `prompting`. `plan` is neither — its class there depends on a capability and
 *  a TTY this code cannot see — and nor is `auto`, nor a mode nothing has recorded, so
 *  those get no in-place lane at all (spec/CONTROL.md §6.3). */
export function peerClass(mode: string | null | undefined): "bypass" | "prompting" | null {
  if (mode === "bypassPermissions") return "bypass";
  if (mode === "default" || mode === "manual" || mode === "dontAsk" || mode === "acceptEdits") return "prompting";
  return null;
}

/** One Claude Code account's permission settings, user scope only
 *  (`<config dir>/settings.json`): a folder's own settings may tighten these but never
 *  loosen them, and a managed policy may tighten them further. Only the three keys
 *  something here acts on.
 *
 *  Reading user scope alone can overstate how wide a home is, never understate it, and
 *  everything that reads this treats a wider answer as a reason NOT to act (the inbox
 *  lane needs the machine's class to equal the session's own; a narrowing is re-asserted
 *  only where the home's default is at least as wide). */
export interface HomeSettings {
  /** `permissions.defaultMode`: what a session with no flag starts in. Null: not said,
   *  or the file could not be read. */
  defaultMode: string | null;
  /** `disableAutoMode: "disable"`: asking for auto mode quietly gives Manual instead. */
  disableAutoMode: boolean;
  /** `disableBypassPermissionsMode: "disable"`: this home cannot be in bypass at all. */
  disableBypass: boolean;
}

export const NO_HOME_SETTINGS: HomeSettings = { defaultMode: null, disableAutoMode: false, disableBypass: false };

export function homeSettings(configDir: string | undefined, home = os.homedir()): HomeSettings {
  const file = path.join(configDir ?? path.join(home, ".claude"), "settings.json");
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return { ...NO_HOME_SETTINGS };
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { ...NO_HOME_SETTINGS };
  const p = (j.permissions && typeof j.permissions === "object" ? j.permissions : {}) as Record<string, unknown>;
  // Both spellings: Claude Code reads these two under `permissions`, and settings
  // written by hand (and its own older docs) put them at the top level.
  const off = (k: string) => j[k] === "disable" || p[k] === "disable";
  return {
    defaultMode: typeof p.defaultMode === "string" && CLAUDE_MODES.includes(p.defaultMode) ? p.defaultMode : null,
    disableAutoMode: off("disableAutoMode"),
    disableBypass: off("disableBypassPermissionsMode"),
  };
}

/** The `--permission-mode` a relaunch of ONE session re-asserts, or null for no flag at
 *  all (spec/CONTROL.md §6 `prompt`). Only a narrowing the session itself chose, and
 *  only where it is one:
 *
 *  - `plan` always: nothing this harness has is narrower, so it cannot widen anything;
 *  - `dontAsk` and `acceptEdits` where the account's own default is at least as wide
 *    (`MODE_RANK`), so a re-assertion is never wider than what the machine itself does
 *    with no flag. Settings that can't be read mean it isn't re-asserted;
 *  - everything else — `default`, `manual`, `auto`, `bypassPermissions`, nothing
 *    recorded — is no flag, and the account's own default decides.
 *
 *  The default it compares against is the account's own (`permissions.defaultMode`, user
 *  scope). A folder's settings or a managed policy may narrow that further, invisibly
 *  here; both narrow what the re-asserted mode can actually do too, so the comparison
 *  errs on the side of asking.
 *
 *  It never returns `auto` or `bypassPermissions`: the two values a setting can quietly
 *  turn into something else, and the two this code must never write. `auto` is the
 *  incident this came from — it asks for a mode that `disableAutoMode` turns into Manual,
 *  so a session that recorded it gets no flag and the account's default instead.
 *
 *  No flag is not neutral. On a fleet whose accounts default to bypass it is the widest
 *  outcome there is, which is why a narrowing the person chose has to be said again. */
export function relaunchMode(recorded: string | null | undefined, home: HomeSettings): string | null {
  if (recorded === "plan") return recorded;
  if ((recorded === "dontAsk" || recorded === "acceptEdits") && modeRank(home.defaultMode) >= modeRank(recorded))
    return recorded;
  return null;
}

/** Written in the last 90 s by something the caller can't account for: a writer that may
 *  still be there (spec/CONTROL.md §6, never two writers on one transcript). `knownEnd` is
 *  the last time a run of that session is known to have finished — a job of the caller's
 *  own, whose process it saw close, or the session's own end as its hooks reported it —
 *  and a write no later than that (two seconds of slack for the last rows) was made by a
 *  process that is done with the file, however recent it is. */
export function recentlyWritten(file: string, knownEnd?: number, now = Date.now()): boolean {
  let m: number;
  try {
    m = statSync(file).mtimeMs;
  } catch {
    return false;
  }
  return recentWrite(m, knownEnd, now);
}

/** The rule itself, for a transcript last written at `written` (epoch ms): held by its
 *  last 90 seconds, unless a run known to have finished at `knownEnd` accounts for the
 *  write (conformance/control-held.json has the cases). */
export const recentWrite = (written: number, knownEnd: number | undefined, now: number): boolean =>
  now - written <= LIVE_WRITE_MS && !(knownEnd && written <= knownEnd + 2000);

/** Run one headless turn (headless.ts). Streaming (`--output-format stream-json`), only
 *  the `result` line is kept for the RunResult unless the caller says otherwise. */
export function runClaude(bin: string, args: string[], o: RunOptions): Promise<RunResult> {
  return runHeadless(bin, args, { ...o, keep: o.keep ?? ((line) => line.includes('"type":"result"')) });
}

export interface ClaudeResult {
  type?: string;
  result?: unknown;
  is_error?: boolean;
  subtype?: string;
  session_id?: unknown;
  permission_denials?: { tool_name?: unknown }[];
}

/** `--output-format json`: one result object, or an array whose last `result` entry it is. */
export function parseResult(stdout: string | null | undefined): ClaudeResult | null {
  const s = String(stdout || "").trim();
  if (!s) return null;
  const pick = (j: unknown): ClaudeResult | null => {
    if (Array.isArray(j)) {
      for (let i = j.length - 1; i >= 0; i--) if (j[i]?.type === "result") return j[i];
      return null;
    }
    return j && typeof j === "object" ? (j as ClaudeResult) : null;
  };
  try {
    return pick(JSON.parse(s));
  } catch {}
  const lines = s.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const j = pick(JSON.parse(lines[i] as string));
      if (j && (j.type === "result" || "result" in j)) return j;
    } catch {}
  }
  return null;
}

export const isUuid = (s: unknown): s is string => typeof s === "string" && UUID_RE.test(s);

/** The session a streamed run (`--output-format stream-json`) says it is, from its
 *  `system` / `init` line, which comes before any turn: a `--fork-session` run names its
 *  copy there. The `result` line says it again, but a run that is stopped before it
 *  finishes never prints one, and the copy it made is still on disk. Null for any other
 *  line. */
export function initSession(line: string): string | null {
  if (!line.includes('"init"')) return null;
  try {
    const j = JSON.parse(line) as { type?: unknown; subtype?: unknown; session_id?: unknown };
    // A line that holds the word is an object, an array or a string: never null.
    return j.type === "system" && j.subtype === "init" && isUuid(j.session_id) ? j.session_id : null;
  } catch {
    return null;
  }
}
