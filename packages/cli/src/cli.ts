#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// sessionpipe: install once, hook everything, choose per sink what leaves.
//   connect · install · uninstall · sink add|list|remove|test · secrets · status ·
//   doctor · tail · backfill · forget · replay · update · control · wait · ask · hook · worker
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADAPTERS,
  type Adapter,
  type AdapterEvent,
  assertConfigWritable,
  type BackfillRow,
  type Config,
  Cursors,
  captureSessionOrigin,
  changeExcludeFolders,
  claudeControl,
  claudeDirs,
  compileSinkFolderFilter,
  configFile,
  createOriginCache,
  type Event,
  type ExcludeChangeItem,
  type FactsState,
  filterEvent,
  type HookCommand,
  hasOtlpCredentials,
  isLoopbackHost,
  isSessionExcluded,
  machineName,
  makeEvent,
  Outbox,
  parseOtlpHeader,
  parseOtlpUrl,
  readConfig,
  resolveRealPath,
  resolveSessionRootCwd,
  type Session,
  type SinkConfig,
  type SinkFolderFilter,
  safeId,
  stateDir,
  type Tier,
  tilde,
  waitNamedLock,
  writeConfig,
} from "@sessionpipe/core";
import { skillsMain } from "@sessionpipe/skills";
import { askMain } from "./ask.js";
import { connectFolders, connectTier, tierArg } from "./connect.js";
import { aliasFile, readAliases, receiverIdOf } from "./control/aliases.js";
import { ago, autoUpdateOff, readUpdate, updateFile, updateSummary } from "./control/autoupdate.js";
import { channelIo, channelMain, controlMain, enabledHarnesses, waitMain } from "./control/cli.js";
import type { Status } from "./control/daemon.js";
import {
  askHealth,
  DISK_FULL_BYTES,
  elsewhere,
  freeBytes,
  logTroubles,
  noService,
  reach,
  serviceLog,
  serviceLook,
  serviceSeen,
  type Trouble,
} from "./control/health.js";
import { ask, type Health, socketPath } from "./control/local.js";
import { managerName, placeService } from "./control/pair.js";
import { type RulesRead, readRules, rulesOf } from "./control/rules-file.js";
import {
  controlFile,
  controlState,
  moveControlSecrets,
  pairedCount,
  parseMode,
  readControl,
  writeControl,
  writeTurnsSeed,
} from "./control/store.js";
import { heardAgo, hostOf, isLive } from "./control/view.js";
import { bringCurrent, type CurrentDeps } from "./current.js";
import { redactUrl, sanitizeSinks } from "./doors/handlers.js";
import { helpFor, usageTable } from "./doors/table.js";
import { isToolsMode, ToolClock, type ToolsMode, toolsMode } from "./fold.js";
import { installLauncher, launcherPath, launcherState, removeLauncher, usesLauncher } from "./launcher.js";
import { mcpMain } from "./mcp.js";
import { poolMain, poolOffForUninstall } from "./pool/cli.js";
import { readPool } from "./pool/index.js";
import { SIGN_IN } from "./pool/server.js";
import { Refusal } from "./refusal.js";
import { type Inventory, look, spelled, startable } from "./reinstall/find.js";
import { binTarget, remove, same } from "./reinstall/ours.js";
import { found, leftAlone, planned, usedBy } from "./reinstall/page.js";
import { cutOff, type Facts, idle, plan, slotIn, twins, typedAs, typing } from "./reinstall/plan.js";
import { carryOut } from "./reinstall/run.js";
import { brief, type Group, inOrder, page, type Row, type Todo, verdict } from "./report.js";
import {
  atRest,
  buildSinks,
  closedTurns,
  compileSinkPolicies,
  cursorPast,
  drain,
  factsState,
  flush,
  jobNames,
  runJob,
  sinkAt,
  sinkCursorKey,
  transcriptTurn,
  trySessionLock,
  VERSION,
  waitRelaxBarrier,
} from "./run.js";
import { assertSetupVersion, cliPath, rerunGlobally, stableNode, viaNpx } from "./runtime.js";
import {
  bestStore,
  dropSinkSecrets,
  fileKept,
  keysFileNote,
  moveSinkSecrets,
  type StoreName,
  sinkHasSecrets,
  sinkHeaderNames,
  sinkWithSecrets,
  storeLabel,
} from "./secrets.js";
import { shq, shqPath } from "./shell.js";
import {
  clean,
  commands,
  failure,
  fold,
  makeUi,
  mark,
  PLAIN,
  paint,
  plain,
  span,
  table,
  tint,
  type Ui,
} from "./style.js";
import { processTopRuntime, topMain } from "./top/run.js";
import { defaultTriggerDeps, readRecord, triggerMain } from "./triggers.js";
import {
  execCapture,
  globalPrefix,
  homebrewFormula,
  installEverywhere,
  installInto,
  latestVersion,
  npmArgv,
  npmDo,
  prefixOf,
  rearmHooks,
  registryLatest,
  samePath,
  standaloneRoot,
  standaloneUnwritable,
  unwritable,
  versionAt,
} from "./update.js";
import { overview, usage } from "./usage.js";
import { applyWellKnown, mergeWellKnown, readWellKnown } from "./wellknown.js";

const print = (s = ""): void => {
  process.stdout.write(`${s}\n`);
};
// One command per process: `main` sets these for the run, every command reads them.
let args: string[] = [];
/** The words as they were typed, `--no-color` included, for the one command that reads
 *  their order (`ask`: what stands right after it says what it is, CONTROL.md §13). */
let typed: string[] = [];
let out: (s?: string) => void = print;
/** Lines already set for this run's terminal (report.ts, usage.ts): written as they are. */
let say: (s?: string) => void = print;
/** A line for the person on stderr, beside what a command writes for a program on stdout. */
let note: (s: string) => void = print;
let state = "";
/** How this run's output looks: a terminal's colour and width, or a pipe's whole lines. */
let ui: Ui = PLAIN;
let ioColumns: number | undefined;
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const flags = (name: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++)
    if (args[i] === name && args[i + 1] !== undefined) out.push(args[++i] as string);
  return out;
};
function strictFlags(name: string): { ok: true; values: string[] } | { ok: false } {
  const values: string[] = [];
  const prefix = `${name}=`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length);
      if (!value) return { ok: false };
      values.push(value);
      continue;
    }
    if (arg !== name) continue;
    const next = args[i + 1];
    if (next === undefined || next === "" || next.startsWith("--")) return { ok: false };
    values.push(next);
    i++;
  }
  return { ok: true, values };
}
function statKind(abs: string): "dir" | "file" | "missing" {
  try {
    return statSync(abs).isDirectory() ? "dir" : "file";
  } catch {
    return "missing";
  }
}
const excludeEnv = () => ({
  home: os.homedir(),
  platform: process.platform,
  cwd: process.cwd(),
  resolveRealPath,
  statKind,
});
function rejectExcludeItems(items: readonly ExcludeChangeItem[], prefix: string, suffix: string): boolean {
  const rejected = items.filter((i) => i.status === "rejected");
  if (!rejected.length) return false;
  for (const r of rejected) out(`  ! ${prefix}${r.input}: ${r.error}${suffix}`);
  process.exitCode = 2;
  return true;
}
function reportExcludeWarnings(items: readonly ExcludeChangeItem[]): void {
  for (const item of items) {
    if (item.status !== "added") continue;
    if (item.missing) out(`  ! note: ${item.folder} does not exist yet; excluded anyway`);
    if (item.broad) out(`  ! warning: ${item.folder} excludes a very broad subtree`);
  }
}
function aliasResolver(): (harness: string, session: string) => string | undefined {
  const aliases = readAliases(aliasFile(path.join(state, "control")));
  return (h, id) => receiverIdOf(aliases, h, id) ?? undefined;
}
type ExcludeFilter = Extract<SinkFolderFilter, { kind: "exclude" }>;
type SweepResult = { readonly ok: true; readonly swept: boolean } | { readonly ok: false; readonly reason: string };

async function sweepExcludedCursors(outbox: Outbox, sinkName: string, oldFilter: ExcludeFilter): Promise<SweepResult> {
  const locksDir = path.join(state, "locks");
  const activeSessionLocks = readdirSync(locksDir).filter(
    (n) => n.endsWith(".lock") && n !== "config.lock" && n !== "flush.lock" && n !== "relax.lock",
  );
  for (const lockFile of activeSessionLocks) {
    const lockName = lockFile.slice(0, -5);
    const rel = await waitNamedLock(state, lockName, 500, 25);
    if (!rel) {
      return { ok: false, reason: `session lock ${lockName} is busy; try again in a moment` };
    }
    rel();
  }
  let refs: { harness: string; session: string }[];
  try {
    refs = outbox.sessionsStrict();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code as string;
    return {
      ok: false,
      reason: `cannot list outbox under ${path.join(state, "outbox")} (${code}); fix permissions before relaxing exclusions`,
    };
  }
  const cursors = new Cursors(state, sinkName);
  const c = cursors.read();
  const facts = factsState(state);
  const originCache = createOriginCache();
  const resolveAlias = aliasResolver();
  let swept = false;
  for (const ref of refs) {
    const releaseSession = await waitNamedLock(state, `${safeId(ref.harness)}-${safeId(ref.session)}`, 500, 25);
    if (!releaseSession) {
      return { ok: false, reason: `session ${ref.harness}:${ref.session} is busy; try again in a moment` };
    }
    try {
      const origin = resolveSessionRootCwd(outbox, facts, ref, { cache: originCache, resolveAlias });
      if (origin.kind === "unreadable") {
        return {
          ok: false,
          reason: `cannot read ${origin.file} (${origin.code}); fix permissions before relaxing exclusions`,
        };
      }
      if (origin.kind === "unresolved_parent") {
        return {
          ok: false,
          reason: `session ${ref.harness}:${ref.session} has unresolved parent ancestry; wait for its parent or forget it before relaxing exclusions`,
        };
      }
      const key = cursors.key(ref);
      const cur = c[key] ?? 0;
      let end: number;
      try {
        end = outbox.completeOffset(ref, cur);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? "UNKNOWN";
        return {
          ok: false,
          reason: `cannot read ${outbox.file(ref)} (${code}); fix permissions before relaxing exclusions`,
        };
      }
      if (origin.kind === "resolved" && !isSessionExcluded(oldFilter, origin.cwd, { real: !!origin.real }).excluded) {
        let seenId = origin.rawId;
        for (let pos = cur; pos < end; ) {
          let read: { events: Event[]; offset: number };
          try {
            read = outbox.read(ref, pos, 500, end);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code as string;
            return {
              ok: false,
              reason: `cannot read ${outbox.file(ref)} (${code}); fix permissions before relaxing exclusions`,
            };
          }
          if (!read.events.length) break;
          for (const ev of read.events) {
            seenId ??= ev.session.id;
            if (ev.session.id !== seenId) {
              return {
                ok: false,
                reason: `session ${ref.harness}:${ref.session} has mixed session IDs in outbox; resolve or forget it before relaxing exclusions`,
              };
            }
          }
          pos = read.offset;
        }
        continue;
      }
      if (end > cur) {
        c[key] = end;
        swept = true;
      }
    } finally {
      releaseSession();
    }
  }
  if (swept) cursors.write(c);
  return { ok: true, swept };
}
const has = (name: string): boolean => args.includes(name);
const distDir = path.dirname(fileURLToPath(import.meta.url));

export interface Io {
  /** One line of output. */
  out: (s?: string) => void;
  /** What a failed command says, then `exit(1)`. */
  err: (s: string) => void;
  exit: (code: number) => void;
  /** The output is a terminal, and its width. Left out: a pipe. */
  tty?: boolean;
  columns?: number | undefined;
  /** Where errors go is a terminal. */
  errTty?: boolean;
  /** Optional stdin stream for `sessionpipe mcp` (defaults to `process.stdin`). */
  stdin?: NodeJS.ReadableStream;
  /** True when stdin is an interactive terminal (`process.stdin.isTTY`). */
  stdinTty?: boolean;
}

let stdinStream: NodeJS.ReadableStream = process.stdin;
let stdinIsTty = false;
let errOut: (s: string) => void = print;

const processIo = (): Io => ({
  out: print,
  err: (s) => void process.stderr.write(s),
  exit: (c) => process.exit(c),
  tty: !!process.stdout.isTTY,
  columns: process.stdout.columns,
  errTty: !!process.stderr.isTTY,
  stdinTty: !!process.stdin.isTTY,
});

/** What these commands write is read by a program, so it is never coloured or folded:
 *  the daemon's log, a session's events, a waiter's message, an agent's answer. */
const FOR_PROGRAMS = ["tail", "wait", "channel", "mcp", "worker", "hook", "version", "--version", "-v"];

/** Whether this run's lines are for a person to read (style.ts `paint`). */
function forPeople(a: readonly string[], tty: boolean): boolean {
  if (a.includes("--help") || a.includes("-h")) return true;
  // Commands that ask the person to type yes never print JSON and keep the terminal's width.
  if ((a[0] === "trigger" && (a[1] === "add" || a[1] === "resume")) || (a[0] === "triggers" && a[1] === "on"))
    return true;
  if (a.includes("--json") || FOR_PROGRAMS.includes(a[0] as string)) return false;
  // `trigger line` is a command a program reads back: its bytes as they are, at any width.
  if (a[0] === "trigger" && a[1] === "line") return false;
  // The daemon's log, and its status where a script reads it (a pipe gets JSON).
  if (a[0] === "control") return a[1] !== "run" && (a[1] !== "status" || tty);
  // `ask <agent> "<task>"` prints the agent's answer.
  if (a[0] === "ask") return ["on", "off", "status", "setup", undefined].includes(a[1]);
  return true;
}

/** Run one command: `argv` is what follows `sessionpipe`; `io` is this process by default. */
export async function main(argv: string[], io: Io = processIo()): Promise<void> {
  const noColor = argv.includes("--no-color");
  typed = argv;
  args = argv.filter((a) => a !== "--no-color");
  ui = makeUi({ isTTY: io.tty, columns: io.columns, noColor });
  ioColumns = io.columns;
  const people = forPeople(args, ui.tty);
  if (!people) ui = PLAIN;
  // The one way a line reaches a person: whatever a command put in it, nothing a
  // terminal acts on is left but the colours style.ts wrote itself (style.ts `clean`).
  const write = (s = ""): void => io.out(clean(s, { breaks: true, colour: true }));
  out = people ? (s = "") => write(paint(ui, s)) : io.out;
  say = write;
  stdinStream = io.stdin ?? process.stdin;
  stdinIsTty = !!io.stdinTty;
  errOut = io.err;
  note = (s) => io.err(`${clean(s)}\n`);
  state = stateDir();
  try {
    await command(args[0] ?? "help");
  } catch (e) {
    const about = helpFor(args);
    const piped = !io.errTty;
    io.err(
      failure(
        makeUi({ isTTY: io.errTty, columns: io.columns, noColor }),
        e instanceof Refusal && e.inLine && e.next && piped ? `${e.message}. Next: ${e.next}` : (e as Error).message,
        e instanceof Refusal ? e.next : `sessionpipe ${about ? `${about} ` : ""}--help`,
        e instanceof Refusal && e.mild,
      ),
    );
    io.exit(1);
  }
}

/** Is this file the process entrypoint? By real path: npm's bin link to it counts. */
export function isEntrypoint(argv1: string | undefined, url: string): boolean {
  try {
    return !!argv1 && realpathSync(argv1) === fileURLToPath(url);
  } catch {
    return false;
  }
}

/** The command a hook entry runs: the launcher, which outlives node upgrades
 *  (launcher.ts); on Windows, this node by a stable absolute path and hook.js by its
 *  real path. */
function hookCommand(): HookCommand {
  if (usesLauncher()) {
    const l = launcherPath();
    return (a) => ({ argv: [l, ...a], command: `${JSON.stringify(l)} ${a.join(" ")}` });
  }
  const node = stableNode(process.execPath);
  let script = path.join(distDir, "hook.js");
  try {
    script = realpathSync(script);
  } catch {}
  return (a) => ({
    argv: [node, script, ...a],
    command: `${JSON.stringify(node)} ${JSON.stringify(script)} ${a.join(" ")}`,
  });
}

/** install, uninstall and backfill take options only, and name a harness as --<harness>.
 *  A bare word was ignored, so `uninstall codex` unhooked every harness. A word that is
 *  not the value of one of the command's `valued` options is refused before any work. */
function strayWord(valued: readonly string[] = []): boolean {
  // args[i] is the word before args.slice(1)[i].
  const word = args.slice(1).find((a, i) => !a.startsWith("-") && !valued.some((v) => v === args[i]));
  if (word === undefined) return false;
  const harness = ADAPTERS.some((a) => a.name === word) ? `; to name that harness, pass --${word}` : "";
  out(`  ! \`sessionpipe ${args[0]}\` takes options only, and "${word}" is not one${harness}.`);
  out(`  Nothing was changed. See \`sessionpipe ${args[0]} --help\`.`);
  process.exitCode = 2;
  return true;
}

function selectedAdapters(): typeof ADAPTERS {
  const named = ADAPTERS.filter((a) => has(`--${a.name}`));
  if (named.length) return named;
  return ADAPTERS.filter((a) => a.detect());
}

async function command(cmd: string): Promise<void> {
  if (cmd === "skills") return skillsMain(typed.slice(typed.indexOf("skills") + 1), out);
  // Help wins over every command and argument, before any command can do work.
  if (has("--help") || has("-h"))
    return say(
      usage(
        ui,
        args,
        ADAPTERS.map((a) => a.name),
      ) ?? overview(ui, VERSION),
    );
  // A --tier that is not a whole number stops these commands here, before any work: an npx
  // re-run, a hook written, a sink stored. `sink add`, `install --sink`, `connect`,
  // `control pair` and `tail` read it; their sibling subcommands refuse it too, rather than
  // ignore a typo. Other commands ignore --tier, as before.
  if (["connect", "install", "sink", "control", "tail"].includes(cmd)) tierArg(args, 0);
  switch (cmd) {
    case "connect":
      return connect();
    case "install":
      return install();
    case "secrets":
      return secrets();
    case "uninstall":
      return uninstall();
    case "sink":
      return sink();
    case "status":
      return status();
    case "doctor":
      return await doctor();
    case "top":
      return topMain(
        args,
        ui,
        processTopRuntime({ state, version: VERSION, say, out, tty: ui.tty, columns: ioColumns }),
      );
    case "tail":
      return tail();
    case "backfill":
      return backfill();
    case "forget":
      return forget();
    case "replay":
      return replay();
    case "update":
      return update();
    case "reinstall":
      return reinstall();
    case "titles":
      return titles();
    case "worker":
      return workerFromArgv();
    case "control":
      return controlMain(args, out, distDir, { ui, say });
    case "pool":
      return poolMain(args, out, distDir, {}, ui);
    case "wait":
      return waitMain(args, out);
    case "ask": {
      // As typed: with `--no-color` taken out, `ask --no-color on` would read as `ask on`.
      const code = await askMain(
        typed.slice(typed.indexOf("ask")),
        { out, err: (s) => void process.stderr.write(s), watched: !!process.stderr.isTTY },
        { distDir },
      );
      if (code) process.exitCode = code;
      return;
    }
    case "triggers":
    case "trigger":
      return triggerMain(args, { ui, say, print: out, note }, defaultTriggerDeps(distDir));
    case "channel":
      return channelMain(args, channelIo);
    case "mcp":
      return mcpCommand();
    case "hook":
      out("sessionpipe hook is dist/hook.js; harnesses run it directly");
      return;
    case "--version":
    case "-v":
    case "version":
      out(VERSION);
      return;
    default:
      return help();
  }
}

function help(): void {
  say(overview(ui, VERSION));
}

async function mcpCommand(): Promise<void> {
  const mcpOut = out;
  const mcpErr = errOut;
  const mcpState = state;
  const mcpStdin = stdinStream;
  const mcpStdinTty = stdinIsTty;
  await mcpMain(VERSION, mcpState, {
    input: mcpStdin,
    write: (line) => mcpOut(line.trimEnd()),
    err: mcpErr,
    stdinTty: mcpStdinTty,
    statusReport: () => statusReport(),
    doctorReport: async () => (await checkup(true)).report,
    poolReport: async () => {
      const lines: string[] = [];
      await poolMain(["pool", "--json"], (s) => lines.push(String(s)), distDir, {}, PLAIN);
      return JSON.parse(lines.join("\n")) as Record<string, unknown>;
    },
  });
}

/** --machine names a first install. A repeat setup must not split sessions from control. */
function setupConfig(): Config {
  assertConfigWritable();
  const cfg = readConfig();
  const requested = flag("--machine");
  if ((has("--machine") || has("--rename-machine")) && (!requested || requested.startsWith("-")))
    throw new Error("--machine NAME is required when naming or renaming a machine");
  const machine = requested?.slice(0, 80);
  const control = readControl();
  const hooksName = existsSync(configFile()) ? machineName(cfg, os.hostname()) : undefined;
  // A daemon paired as `<host>.local` (what `control pair` did before 0.9.0 on a Mac) is
  // this machine under the hooks' name, `<host>`: that name keeps a receiver's sessions
  // in one place, and the daemon is renamed to it below, which costs nothing since
  // receivers key a pairing by id. A daemon named on purpose keeps its name.
  const pairedName =
    control && hooksName && machineName({} as Config, control.name) === hooksName ? hooksName : control?.name;
  const current = cfg.machine || pairedName || hooksName;
  if (current && machine && machine !== current && !has("--rename-machine")) {
    out(
      `  Keeping configured machine name ${current}; ignoring --machine ${machine}. Use --rename-machine with --machine NAME for an explicit rename.`,
    );
    cfg.machine = current;
  } else {
    const name = machine || current || machineName(cfg, os.hostname());
    // The daemon goes by the same name as the hooks, or a receiver shows one machine
    // twice. An explicit rename renames the paired daemon too: control.json carries the
    // name, the daemon re-reads it and says it in its next hello (receivers key machines
    // by id, so the pairing holds). receivers[].machine is that id, not the name.
    if (control && control.name !== name && (machine || name === pairedName)) {
      writeControl({ ...control, name });
      out(`  Renamed the background service ${control.name} → ${name}; its next hello tells each receiver.`);
    }
    cfg.machine = name;
  }
  return cfg;
}

async function install(): Promise<void> {
  if (
    strayWord([
      "--machine",
      "--backfill",
      "--sink",
      "--tier",
      "--name",
      "--token",
      "--secret",
      "--header",
      "--exclude-folder",
    ])
  )
    return;
  const sinkUrl = flag("--sink");
  const hasExcludeFlag = args.some((a) => a === "--exclude-folder" || a.startsWith("--exclude-folder="));
  if (hasExcludeFlag && !sinkUrl) {
    out("  ! --exclude-folder requires --sink: nothing was changed");
    process.exitCode = 2;
    return;
  }
  const cfg = setupConfig();
  if (viaNpx(distDir)) return rerunGlobally(args, out, { allowDowngrade: has("--allow-downgrade") });
  assertSetupVersion(has("--allow-downgrade"));
  // A sink URL given here is added first, so the install knows whether it needs
  // every tool event or only the heartbeat's one.
  if (sinkUrl && !(await sinkAdd(sinkUrl, cfg))) return;
  const adapters = selectedAdapters();
  if (!adapters.length) {
    out(
      "  No coding agent found on this computer (Claude Code, Codex, Gemini CLI, Antigravity, Devin, Grok Build). Pass --<harness> to force one.",
    );
    return;
  }
  out(`  This computer: ${machineName(cfg, os.hostname())}`);
  const lean = isLean(cfg);
  if (lean)
    out(
      "  No sink above tier 0: hooking one tool event per harness (the heartbeat's). `sink add … --tier 1` or higher hooks the rest.",
    );
  const skipped = installHarnesses(adapters, cfg, lean);
  await updateConfig((fresh) => {
    fresh.machine = cfg.machine as string;
    for (const a of adapters)
      fresh.harnesses[a.name] = cfg.harnesses[a.name] as NonNullable<Config["harnesses"][string]>;
    cfg.sinks = fresh.sinks;
    cfg.harnesses = fresh.harnesses;
  });
  const days = Number(flag("--backfill") ?? 30);
  if (days > 0) await backfillRows(adapters, days, cfg);
  out("");
  // Every harness it worked on was left alone: a script reading the exit code must see that.
  if (skipped.length === adapters.length) {
    process.exitCode = 1;
    return out(
      `  ✗ Nothing was hooked: ${skipped.join(", ")} ${skipped.length > 1 ? "were" : "was"} left alone, for the reason above. Fix that and run \`sessionpipe install\` again.`,
    );
  }
  const live = cfg.sinks.filter((s) => !s.paused);
  if (live.length) out(`  Reporting to ${live.map((s) => `${s.name} (tier ${s.tier})`).join(", ")}.`);
  else
    out(
      "  Nothing leaves this computer yet: events go to the local outbox. `sessionpipe tail` shows them; `sessionpipe sink add <url> --tier N` sends them.",
    );
  out("  Sessions already running pick up hooks on their next start (Claude Code ≥ 2.1.280 picks them up live).");
}

/** No sink takes tier ≥ 1: the harness only needs one tool event (issue #12). */
function isLean(cfg: Config): boolean {
  return !sinkAt(cfg.sinks, 1);
}

/** A sink crossing tier 0 changes which events the hooks watch (isLean): rewrite the
 *  hooks of every harness that has them, as `install` promised when it hooked the lean set. */
async function rehook(cfg: Config, wasLean: boolean): Promise<void> {
  const lean = isLean(cfg);
  if (lean === wasLean) return;
  const hc = hookCommand();
  const hooked = ADAPTERS.filter((a) =>
    a.installed(hc, process.env, { lean: wasLean }).some((r) => r.state !== "missing"),
  );
  if (!hooked.length) return;
  // The guards `install` runs before it writes hooks: no hook path into the npx cache, no
  // downgrade of hooks a newer sessionpipe wrote. The sink stays either way; `install` rehooks.
  if (viaNpx(distDir)) {
    out(
      "  The hooks need rewriting now, but this copy runs from the npx cache: run `sessionpipe install` to rewrite them from a persistent one.",
    );
    return;
  }
  try {
    assertSetupVersion(false);
  } catch (e) {
    // Its advice to pass --allow-downgrade is install's: here the sink is already saved, so a
    // second run would find nothing to rewrite.
    const why = (e as Error).message.replace(/; this command would install .*$/s, "");
    out(
      `  The hooks need rewriting now and were left alone: ${why}. \`sessionpipe update\` brings this copy up to date and rewrites them.`,
    );
    return;
  }
  out(
    lean
      ? "  No sink above tier 0 now: hooking one tool event per harness (the heartbeat's)."
      : "  A sink above tier 0: hooking every event.",
  );
  installHarnesses(hooked, cfg, lean);
  await updateConfig((fresh) => {
    for (const a of hooked) fresh.harnesses[a.name] = cfg.harnesses[a.name] as NonNullable<Config["harnesses"][string]>;
    cfg.harnesses = fresh.harnesses;
  });
}

/** Write the hooks for these harnesses; remember which files sessionpipe created. Returns
 *  the harnesses whose every file was left alone (`skipped`), so nothing of theirs is hooked. */
function installHarnesses(adapters: readonly (typeof ADAPTERS)[number][], cfg: Config, lean: boolean): string[] {
  const skipped: string[] = [];
  if (usesLauncher()) {
    const node = stableNode(process.execPath);
    const l = installLauncher({ distDir, node, version: VERSION });
    if (l.changed)
      out(`  ✓ hook launcher: ${tilde(l.launcher)} (node ${tilde(node)}, or any node on PATH once that one is gone)`);
  }
  const hc = hookCommand();
  const wantLine = has("--status-line") ? true : has("--no-status-line") ? false : undefined;
  for (const a of adapters) {
    const prev = cfg.harnesses[a.name] ?? {};
    const created = new Set(prev.created ?? []);
    const statusLine = wantLine ?? prev.status_line;
    const reports = a.install(hc, process.env, { lean, created: [...created], statusLine });
    for (const r of reports) {
      if (r.created) created.add(r.file);
      const mark = r.skipped ? "!" : r.changed ? "✓" : "=";
      out(
        `  ${mark} ${a.name}: ${tilde(r.file)}${r.note ? ` — ${r.note}` : r.changed ? " written" : " already current"}`,
      );
    }
    cfg.harnesses[a.name] = {
      enabled: true,
      ...(created.size ? { created: [...created] } : {}),
      ...(statusLine && a.name === "claude-code" ? { status_line: true } : {}),
    };
    if (a.name === "gemini-cli")
      out("    note: Gemini CLI's own telemetry defaults logPrompts on; that is Google's setting, not sessionpipe's.");
    if (a.name === "devin" && !reports.some((r) => r.skipped))
      out(
        "    note: Devin ignores a hooks file whole if it holds one event name it doesn't know; run `/hooks` in `devin` to see what loaded.",
      );
    if (a.name === "codex" && !reports.some((r) => r.skipped))
      out(
        "    note: Codex runs non-managed hooks only after you approve them: start `codex` and accept the hook review. The notify fallback reports turn ends meanwhile.",
      );
    if (reports.every((r) => r.skipped)) skipped.push(a.name);
  }
  return skipped;
}

/** `sessionpipe connect <receiver>`: everything a machine needs, in one command and one
 *  approval — the hooks for every agent and every Claude Code account here, a sink at
 *  tier 2, signed messages (the daemon, paired with open pairing), the keys moved into
 *  the keychain when there is one, the daemon kept running past logout, the last 30
 *  days backfilled. Run it again and it only fixes what's missing. Asks nothing: the
 *  mode is --mode or safe, the folders are --folder, this one, or where your recent
 *  sessions ran — never the home folder. */
async function connect(): Promise<void> {
  const raw = args[1];
  if (!raw || raw.startsWith("-"))
    return out(
      "usage: sessionpipe connect <receiver> [--machine NAME] [--rename-machine] [--allow-downgrade] [--tier 0-3] [--mode safe|auto|inherit] [--folder DIR]… [--status-line|--no-status-line] [--no-service]",
    );
  const cfg = setupConfig();
  if (viaNpx(distDir)) return rerunGlobally(args, out, { allowDowngrade: has("--allow-downgrade") });
  assertSetupVersion(has("--allow-downgrade"));
  const url = (/^https?:\/\//.test(raw) ? raw : `https://${raw}`).replace(/\/$/, "");
  const host = new URL(url).host;
  const name = machineName(cfg, os.hostname());
  const before = cfg.sinks.find((x) => x.url.replace(/\/$/, "") === url);
  const tier = connectTier(has("--tier") ? tierArg(args, 0) : undefined, before?.tier);
  out(`  Connecting ${name} to ${host}.`);

  // 1. The hooks, for every agent on this machine (and every Claude Code account).
  const adapters = ADAPTERS.filter((a) => a.detect());
  if (!adapters.length)
    out(
      "  ! No coding agent here yet (Claude Code, Codex, Gemini CLI, Antigravity, Devin, Grok Build): run `sessionpipe install` once you have one.",
    );
  else installHarnesses(adapters, cfg, tier < 1);
  await updateConfig((fresh) => {
    fresh.machine = cfg.machine as string;
    for (const a of adapters)
      fresh.harnesses[a.name] = cfg.harnesses[a.name] as NonNullable<Config["harnesses"][string]>;
    cfg.sinks = fresh.sinks;
    cfg.harnesses = fresh.harnesses;
  });
  await reportClaudeAccounts();
  const rows = collectRows(adapters, 30);

  // 2. One approval on any signed-in device: the machine's control token and its
  //    sessions key together.
  const control = readControl();
  const paired = control?.receivers.find((r) => r.url === url);
  const sinkNow = readConfig().sinks.find((x) => x.url.replace(/\/$/, "") === url);
  if (paired && sinkNow && (sinkNow.token || sinkNow.token_in)) {
    out(`  ✓ Already paired with ${host} as ${paired.machine}: nothing to approve.`);
  } else {
    const recent = rows
      .slice()
      .sort((a, b) => b.row.last_at - a.row.last_at)
      .map((r) => r.row.session.cwd ?? "");
    const choice = connectFolders({
      cwd: process.cwd(),
      home: os.homedir(),
      flags: argsAll("--folder"),
      existing: control?.folders ?? [],
      recent,
      exists: (d) => {
        try {
          return statSync(d).isDirectory();
        } catch {
          return false;
        }
      },
    });
    if (choice.from === "recent")
      out(`  Folders from your recent sessions: ${choice.folders.map((d) => tilde(d)).join(", ")}`);
    if (choice.from === "none")
      out(
        "  ! No folder for sessions you message yet (this ran from your home folder, and no recent session ran anywhere else). Run `sessionpipe control pair` again from a project folder, or with --folder.",
      );
    const mode = parseMode(flag("--mode")) ?? control?.mode ?? "safe";
    await controlMain(
      [
        "control",
        "pair",
        url,
        "--mode",
        mode,
        "--tier",
        String(tier),
        "--name",
        control?.name ?? name,
        ...choice.folders.flatMap((d) => ["--folder", d]),
        ...(has("--no-service") ? ["--no-service"] : []),
      ],
      out,
      distDir,
      { ui, say },
    );
    if (mode === "safe")
      out(
        "  Safe mode: `sessionpipe control mode auto` lets sessions you message work unattended (Claude Code's auto mode).",
      );
  }

  // 3. The sink at the tier asked for, with the receiver's cap and endpoints.
  const after = readConfig();
  const sink = after.sinks.find((x) => x.url.replace(/\/$/, "") === url);
  if (sink) {
    const old = sink.tier;
    const probe: SinkConfig = { ...sink, tier };
    await learnReceiver(probe, tier);
    const releaseCfg = await configLock();
    if (!releaseCfg) return;
    try {
      const latest = readConfig();
      const target = latest.sinks.find((x) => x.url.replace(/\/$/, "") === url);
      if (target) {
        target.tier = tier;
        mergeWellKnown(probe, target);
        writeConfig(latest);
        const eff = Math.min(target.tier, target.max_tier ?? 3) as Tier;
        out(`  ✓ Sink ${target.name}: tier ${eff}${old !== tier ? ` (was ${old})` : ""} — sends ${TIER_TEXT[eff]}`);
      }
    } finally {
      releaseCfg();
    }
  } else out(`  ! No sink for ${host}: \`sessionpipe sink add ${shq(url)} --token <key> --tier ${tier}\``);

  // 4. Keys into the keychain, when this session has one unlocked.
  const store = bestStore();
  if (store !== "file") {
    const a = moveSinkSecrets(store);
    const b = moveControlSecrets(store);
    const kept = [...a.kept, ...b.kept];
    out(`  ✓ Keys: in ${storeLabel(store)}${kept.length ? ` (left in the file: ${kept.join(", ")})` : ""}`);
  } else out(`  Keys: in ${tilde(path.dirname(configFile()))} ${keysFileNote()}`);

  // 5. The last 30 days, now that there is somewhere to send them.
  if (rows.length) queueBackfill(rows, 30, readConfig());
  out("");
  out(`  Done: ${name} reports to ${host} and takes messages you sign on a device it trusts.`);
  out("  Run this again any time; it only fixes what's missing. `sessionpipe doctor` checks everything.");
}

function argsAll(name: string): string[] {
  return args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1] as string] : []));
}

/** Each Claude Code account on this machine, and whether Claude Code says it's signed
 *  in from here (a message's headless run uses this login). */
async function reportClaudeAccounts(): Promise<void> {
  const bin = claudeControl.findClaude();
  if (!bin) return;
  const dirs = claudeDirs();
  const answers = await Promise.all(dirs.map((d) => claudeControl.claudeLogin(bin, d)));
  dirs.forEach((d, i) => {
    const l = answers[i] as claudeControl.Login;
    if (l.loggedIn === true)
      out(
        `  ✓ Claude Code ${tilde(d)}: signed in${l.method ? ` (${[l.method, l.subscription].filter(Boolean).join(", ")})` : ""}`,
      );
    else if (l.loggedIn === false)
      out(
        `  ! Claude Code ${tilde(d)}: not signed in as this shell sees it — \`${loginRun(d)}\`${process.platform === "darwin" && process.env.SSH_CONNECTION ? " (over ssh a Mac's keychain login can't be read; log in at the screen)" : ""}`,
      );
  });
}

/** The command that signs one Claude Code account in, to paste: the account's folder is
 *  a word of it, quoted when a shell would read it as anything else. */
function loginRun(dir: string): string {
  const usual = path.resolve(dir) === path.resolve(os.homedir(), ".claude");
  return usual ? "claude auth login" : `CLAUDE_CONFIG_DIR=${shqPath(dir)} claude auth login`;
}

/** `sessionpipe secrets [move <store>]`: where this machine's keys live. */
function secrets(): void {
  const sub = args[1];
  if (sub === "move") {
    const to = args[2] as StoreName | undefined;
    if (to !== "keychain" && to !== "secret-service" && to !== "file") {
      out("usage: sessionpipe secrets move keychain|secret-service|file");
      return;
    }
    const a = moveSinkSecrets(to);
    const b = moveControlSecrets(to);
    const moved = [...a.moved, ...b.moved];
    const kept = [...a.kept, ...b.kept];
    out(
      moved.length ? `  ✓ moved to ${storeLabel(to)}: ${moved.join(", ")}` : `  nothing to move to ${storeLabel(to)}`,
    );
    if (kept.length)
      out(`  ! left where they are (unreadable here, or ${storeLabel(to)} refused them): ${kept.join(", ")}`);
    return;
  }
  const cfg = readConfig();
  const where = (s: SinkConfig): string =>
    s.token_in
      ? `${storeLabel(s.token_in)}${sinkWithSecrets(s) ? "" : " — can't be read from this session (locked?)"}`
      : sinkHasSecrets(s)
        ? `${tilde(configFile())} (${fileKept()})`
        : "no key";
  for (const s of cfg.sinks) out(`  sink ${s.name.padEnd(20)} ${where(s)}`);
  for (const r of readControl()?.receivers ?? [])
    out(
      `  control ${new URL(r.url).host.padEnd(17)} ${r.token_in ? `${storeLabel(r.token_in)}${r.token ? "" : " — can't be read from this session (locked?)"}` : `control.json (${fileKept()})`}`,
    );
  if (!cfg.sinks.length && !readControl()?.receivers.length) out("  no keys on this machine");
  out(`  best store from this session: ${storeLabel(bestStore())}`);
}

/** The one env var that moves a harness's config off the real home (`antigravity`
 *  lives under Gemini CLI's). A harness with none (null) can never be isolated. */
const AWAY_FROM_HOME: Record<string, string | null> = {
  "claude-code": "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  "gemini-cli": "GEMINI_CLI_HOME",
  antigravity: "GEMINI_CLI_HOME",
  devin: "XDG_CONFIG_HOME",
  "grok-build": "GROK_HOME",
  autopilot: "XDG_CONFIG_HOME",
  cursor: "CURSOR_CONFIG_DIR",
  "copilot-cli": "COPILOT_HOME",
  opencode: "XDG_CONFIG_HOME",
};
/** Harnesses this process would read out of the real home although SESSIONPIPE_CONFIG
 *  or SESSIONPIPE_STATE say "not this machine". Setting those is how a test or an agent
 *  sandboxes sessionpipe — but they only cover sessionpipe's own files, so an
 *  all-harnesses uninstall under them still empties the live hooks files (measured
 *  twice on a reporting machine, 8 Oct 2026: six config files rewritten, every `status`
 *  row `missing`). */
function unisolated(): string[] {
  if (!process.env.SESSIONPIPE_CONFIG && !process.env.SESSIONPIPE_STATE) return [];
  return ADAPTERS.filter((a) => {
    const v = AWAY_FROM_HOME[a.name];
    return v === null || (typeof v === "string" && !process.env[v]);
  }).map((a) => a.name);
}

async function uninstall(): Promise<void> {
  if (strayWord()) return;
  // `install` has had a per-harness selector all along; uninstall taking every harness
  // with no way to say otherwise is how one harness's test strips the other four.
  const named = ADAPTERS.filter((a) => has(`--${a.name}`));
  const all = !named.length;
  if (all && !has("--all")) {
    const exposed = unisolated();
    if (exposed.length) {
      out(
        `  ! Refusing an uninstall of every harness: SESSIONPIPE_CONFIG/SESSIONPIPE_STATE point away from this machine, but ${exposed.join(", ")} still resolve from ${tilde(os.homedir())}.`,
      );
      out(`  Nothing was changed. Name what to remove (${exposed.map((n) => `--${n}`).join(" ")}),`);
      out("  pass --all if you do mean every harness on this machine, or unset SESSIONPIPE_CONFIG/SESSIONPIPE_STATE.");
      process.exitCode = 2;
      return;
    }
  }
  // Before any hook comes out: an unreadable config.json can't say which files were ours.
  assertConfigWritable();
  // The pool's env block goes first (DESIGN §2.4): Claude Code must not be left pointed
  // at a daemon this uninstall is about to take away.
  if (all || named.some((a) => a.name === "claude-code")) await poolOffForUninstall(out);
  const cfg = readConfig();
  const targets = all ? ADAPTERS : named;
  for (const a of targets) {
    const created = cfg.harnesses[a.name]?.created ?? [];
    for (const r of a.uninstall(process.env, { created }))
      if (r.skipped) out(`  ! ${a.name}: ${tilde(r.file)} — ${r.note}`);
      else if (r.changed) out(`  ✓ ${a.name}: ${r.note ?? `hooks removed from ${tilde(r.file)}`}`);
    delete cfg.harnesses[a.name];
  }
  await updateConfig((fresh) => {
    for (const a of targets) delete fresh.harnesses[a.name];
    cfg.harnesses = fresh.harnesses;
  });
  // The launcher is shared: removing it while another harness still has hook entries
  // would leave that harness running a path that is gone.
  if (all && usesLauncher()) removeLauncher();
  if (!all) {
    out(`  Still installed: ${Object.keys(cfg.harnesses).join(", ") || "nothing"}.`);
    return;
  }
  if (!has("--keep-state"))
    out(
      `  Outbox and state kept under ${tilde(state)} (delete it yourself, or pass nothing: it prunes after ${readConfig().keep_days ?? 30} days).`,
    );
  // Not "byte-identical": only our entries go into a JSON config's text and come out
  // again (#205), but an empty `hooks` object or event list they went into goes with them,
  // as uninstall cannot tell it from one install made.
  out("  Done. Only sessionpipe's entries are gone; the rest of each config file holds what it held.");
}

async function sink(): Promise<void> {
  const sub = args[1];
  const cfg = readConfig();
  if (sub === "add" && args[2]) {
    const wasLean = isLean(cfg);
    await sinkAdd(args[2], cfg);
    await rehook(cfg, wasLean);
    return;
  }
  if (sub === "exclude" && args[2]) return sinkExclude(args[2], cfg);
  if (sub === "list") {
    if (has("--json")) {
      out(JSON.stringify({ sinks: sanitizeSinks(cfg.sinks) }, null, 2));
      return;
    }
    if (!cfg.sinks.length) out("  no sinks");
    const filters = compileSinkPolicies(cfg.sinks);
    const rest = (s: SinkConfig, filter: SinkFolderFilter): string => {
      const excludeText =
        filter.kind === "invalid"
          ? ` · INVALID exclude_folders (${filter.reason})`
          : filter.kind === "exclude"
            ? ` · excludes ${(s.exclude_folders as string[]).join(", ")}`
            : "";
      return `tier ${s.tier}${s.max_tier !== undefined && s.max_tier < s.tier ? ` (capped ${s.max_tier})` : ""}${s.pii ? " pii" : ""}${s.control ? " control" : ""}${s.paused ? ` PAUSED ${clean(s.paused)}` : ""}${toolsNote(s.tier, s.max_tier, toolsMode(s))}${excludeText}`;
    };
    // A pipe keeps the line it always had. A terminal gets columns as wide as they need,
    // the last one folded under itself: the old line is over 80 columns before it says much.
    if (ui.width === Number.POSITIVE_INFINITY)
      for (let i = 0; i < cfg.sinks.length; i++) {
        const s = cfg.sinks[i] as SinkConfig;
        out(`  ${s.name.padEnd(16)} ${redactUrl(s.url).padEnd(44)} ${rest(s, filters[i] as SinkFolderFilter)}`);
      }
    else
      for (const l of table(
        ui,
        cfg.sinks.map((s, i) => [s.name, redactUrl(s.url), rest(s, filters[i] as SinkFolderFilter)]),
      ))
        say(l);
    return;
  }
  if (sub === "remove" && args[2]) {
    assertConfigWritable();
    let removed: SinkConfig[] = [];
    let wasLean = false;
    const latest = await updateConfig((fresh) => {
      wasLean = isLean(fresh);
      removed = fresh.sinks.filter((s) => s.name === args[2]);
      if (removed.length) fresh.sinks = fresh.sinks.filter((s) => s.name !== args[2]);
    });
    if (!latest) return;
    for (const s of removed) dropSinkSecrets(s);
    out(removed.length ? `  ✓ removed ${args[2]}` : `  no sink named ${args[2]}`);
    await rehook(latest, wasLean);
    return;
  }
  if (sub === "test" && args[2]) {
    const s = cfg.sinks.find((x) => x.name === args[2]);
    if (!s) return out(`  no sink named ${args[2]}`);
    const [sk] = buildSinks([s]);
    if (!sk) return out("  sink type not supported yet");
    // One heartbeat, then its forget: the receiver sees the round trip and keeps no row.
    const session = { id: `test-${Date.now()}`, machine: machineName(cfg, os.hostname()) };
    const mk = (type: string, seq: number) =>
      makeEvent(
        { type, harnessEvent: "test", data: {} },
        { harness: { name: "sessionpipe" }, session: { ...session, seq } },
      );
    const r = await sk.send([
      filterEvent(mk("session.heartbeat", 0), sk.tier, sk.pii) as Event,
      filterEvent(mk("session.forgotten", 1), sk.tier, sk.pii) as Event,
    ]);
    out(
      r.ok
        ? `  ✓ ${s.name}: ${r.status ?? "ok"} accepted ${r.accepted ?? 2} (a heartbeat and its forget)`
        : `  ✗ ${s.name}: ${r.status ?? ""} ${clean(r.error ?? "")} (${r.action})`,
    );
    return;
  }
  out(`usage: sessionpipe ${usageTable([])["sink add"]} | list | exclude <name> | remove <name> | test <name>`);
}

function validateExistingSinkForAdd(
  sinks: readonly SinkConfig[],
  name: string,
  env: ReturnType<typeof excludeEnv>,
): { ok: true; existing: SinkConfig | undefined } | { ok: false } {
  const key = sinkCursorKey(name, env.platform);
  const matches = sinks.filter((x) => x.name === name || sinkCursorKey(x.name, env.platform) === key);
  if (matches.length > 1) {
    out(`  ! ambiguous duplicate sinks for ${name}; repair config.json first: nothing was changed`);
    process.exitCode = 2;
    return { ok: false };
  }
  const existing = matches[0];
  if (existing && existing.name !== name) {
    out(`  ! sink name "${name}" collides with existing sink "${existing.name}" cursor file: nothing was changed`);
    process.exitCode = 2;
    return { ok: false };
  }
  const existingFilter = existing ? compileSinkFolderFilter(existing.exclude_folders, env) : null;
  if (existingFilter?.kind === "invalid") {
    out(
      `  ! existing sink "${name}" has invalid exclude_folders (${existingFilter.reason}); repair config.json first: nothing was changed`,
    );
    process.exitCode = 2;
    return { ok: false };
  }
  return { ok: true, existing };
}

async function sinkExclude(name: string, cfg: Config): Promise<void> {
  const sinkIdx = cfg.sinks.findIndex((x) => x.name === name);
  const s = sinkIdx >= 0 ? cfg.sinks[sinkIdx] : undefined;
  if (!s) {
    out(`  no sink named ${name}`);
    process.exitCode = 1;
    return;
  }
  const action = args[3];
  const dirs = args.slice(4);
  if (!action) {
    const filter = compileSinkPolicies(cfg.sinks)[sinkIdx] as SinkFolderFilter;
    if (filter.kind === "invalid") {
      out(`  ✗ invalid exclude_folders for ${name}: ${filter.reason}`);
      process.exitCode = 1;
      return;
    }
    if (filter.kind === "none") {
      out(`  no excluded folders for ${name}`);
      return;
    }
    for (const f of s.exclude_folders as string[]) out(`  ${f}`);
    return;
  }
  if (
    (action !== "add" && action !== "remove" && action !== "clear") ||
    ((action === "add" || action === "remove") && dirs.length === 0) ||
    (action === "clear" && dirs.length > 0)
  ) {
    out(`usage: sessionpipe ${usageTable([])["sink exclude"]}`);
    process.exitCode = 2;
    return;
  }
  assertConfigWritable();
  const env = excludeEnv();
  if (action === "add") {
    const releaseLocks = await configAndFlushLock();
    if (!releaseLocks) return;
    const outbox = new Outbox(state);
    try {
      const fresh = readConfig();
      const targetIdx = fresh.sinks.findIndex((x) => x.name === name);
      const target = targetIdx >= 0 ? fresh.sinks[targetIdx] : undefined;
      if (!target) {
        out(`  no sink named ${name}`);
        process.exitCode = 1;
        return;
      }
      const existing = compileSinkPolicies(fresh.sinks, env)[targetIdx] as SinkFolderFilter;
      if (existing.kind === "invalid") {
        out(
          `  ✗ existing exclude_folders is invalid (${existing.reason}); repair config.json first; nothing was changed`,
        );
        process.exitCode = 1;
        return;
      }
      const change = changeExcludeFolders(target.exclude_folders ?? [], "add", dirs, env);
      if (rejectExcludeItems(change.items, "", "")) return;
      if (change.changed) {
        target.exclude_folders = change.folders;
        writeConfig(fresh);
      }
      for (const item of change.items) {
        if (item.status === "added") out(`  ✓ excluded ${item.folder}`);
        if (item.status === "already") out(`  · ${item.folder} is already excluded`);
      }
      reportExcludeWarnings(change.items);
      if (change.changed) out("    (requires sessionpipe >= 0.23.0)");
    } finally {
      releaseLocks();
      await drainIfMarked(readConfig(), outbox);
    }
    return;
  }
  if (
    action === "remove" &&
    Array.isArray(s.exclude_folders) &&
    rejectExcludeItems(changeExcludeFolders(s.exclude_folders, "remove", dirs, env).items, "", "")
  )
    return;
  const releaseLocks = await configAndFlushLock();
  if (!releaseLocks) return;
  const outbox = new Outbox(state);
  let releaseRelax: (() => void) | null = null;
  try {
    const fresh = readConfig();
    const targetIdx = fresh.sinks.findIndex((x) => x.name === name);
    const target = targetIdx >= 0 ? fresh.sinks[targetIdx] : undefined;
    if (!target) {
      out(`  no sink named ${name}`);
      process.exitCode = 1;
      return;
    }
    const oldFilter = compileSinkPolicies(fresh.sinks, env)[targetIdx] as SinkFolderFilter;
    if (oldFilter.kind === "invalid") {
      out(
        `  ✗ existing exclude_folders is invalid (${oldFilter.reason}); repair config.json before relaxing exclusions; nothing was changed`,
      );
      process.exitCode = 1;
      return;
    }
    const prevFolders = target.exclude_folders ?? [];
    const change = changeExcludeFolders(prevFolders, action, dirs, env);
    if (oldFilter.kind === "exclude" && change.changed) {
      releaseRelax = await waitNamedLock(state, "relax", 10_000, 25);
      if (!releaseRelax) {
        out("  ✗ another exclusion relaxation is running (the relax lock is held); nothing was changed");
        process.exitCode = 1;
        return;
      }
      const sweep = await sweepExcludedCursors(outbox, target.name, oldFilter);
      if (!sweep.ok) {
        out(`  ✗ ${sweep.reason}; nothing was changed`);
        process.exitCode = 1;
        return;
      }
      if (change.folders.length) target.exclude_folders = change.folders;
      else delete target.exclude_folders;
      writeConfig(fresh);
    }
    if (action === "clear" && !change.items.length) {
      out(`  · no excluded folders for ${name}`);
    } else {
      for (const item of change.items) {
        if (item.status === "removed") out(`  ✓ removed exclusion ${item.folder}`);
        if (item.status === "absent") out(`  · ${item.folder} wasn't excluded`);
      }
    }
    if (change.changed)
      out(
        `    past excluded sessions stay skipped; run \`sessionpipe replay --sink ${shq(name)} --from-start\` to deliver them`,
      );
  } finally {
    releaseRelax?.();
    releaseLocks();
    await drainIfMarked(readConfig(), outbox);
  }
}

function parseHeaders(raw: string[]): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const h of raw) {
    const res = parseOtlpHeader(h);
    if (!res.ok) return res.error;
    out[res.name] = res.value;
  }
  return out;
}

async function sinkAdd(url: string, cfg: Config): Promise<boolean> {
  // Before the receiver is asked anything: its answer could not be saved.
  assertConfigWritable();
  const tier = Math.max(0, Math.min(3, Number(flag("--tier") ?? 0))) as Tier;
  const isOtlpPrefix = /^otlp[:+]/i.test(url);
  if (isOtlpPrefix && hasOtlpCredentials(url))
    throw new Error("OTLP URL must not contain embedded credentials; pass --token or --header instead");
  const otlp = isOtlpPrefix ? parseOtlpUrl(url) : null;
  if (isOtlpPrefix && !otlp) throw new Error("invalid OTLP URL (use otlp:https://…, otlp+https://… or otlp+http://…)");
  const name =
    flag("--name") ??
    (url === "stdout" ? "stdout" : url.startsWith("file:") ? "file" : otlp ? otlp.host : new URL(url).host);
  // Control is not a property of a sink: it is set up per machine, with keys enrolled
  // at this terminal (spec/CONTROL.md §2, `sessionpipe control pair`). A sink never
  // carries `control: true`.
  if (has("--control"))
    out("  --control is ignored: control is set up per machine (`sessionpipe control pair <url>`, spec/CONTROL.md)");
  const tools = flag("--tools");
  if (tools !== undefined && !isToolsMode(tools)) {
    out(`  ! --tools takes all, main or beat (got ${JSON.stringify(tools)}): nothing was changed`);
    process.exitCode = 2;
    return false;
  }
  const rawHeaders = flags("--header");
  if (rawHeaders.length && !otlp) {
    out("  ! --header is only supported for OTLP sinks (otlp:URL): nothing was changed");
    process.exitCode = 2;
    return false;
  }
  const parsedHeaders = rawHeaders.length ? parseHeaders(rawHeaders) : null;
  if (typeof parsedHeaders === "string") {
    out(`  ! ${parsedHeaders}: nothing was changed`);
    process.exitCode = 2;
    return false;
  }
  const parsedExcludes = strictFlags("--exclude-folder");
  if (!parsedExcludes.ok) {
    out("  ! --exclude-folder needs a folder path: nothing was changed");
    process.exitCode = 2;
    return false;
  }
  const env = excludeEnv();
  const checkedPrev = validateExistingSinkForAdd(cfg.sinks, name, env);
  if (!checkedPrev.ok) return false;
  const prevByName = checkedPrev.existing;
  const excludeChange = changeExcludeFolders(prevByName?.exclude_folders ?? [], "add", parsedExcludes.values, env);
  if (rejectExcludeItems(excludeChange.items, "--exclude-folder ", ": nothing was changed")) return false;
  const s: SinkConfig = { name, url, tier, pii: has("--pii") };
  if (excludeChange.folders.length) s.exclude_folders = excludeChange.folders;
  // Changing a sink's tier keeps the key it has (pairing may have handed it over, and
  // it may live in a keychain): only --token / --secret / --header replace one. Its
  // --tools stays too, unless given again.
  const prev = prevByName?.url === url ? prevByName : undefined;
  const keptTools = tools ?? prev?.tools;
  if (keptTools) s.tools = keptTools;
  const token = flag("--token");
  const secret = flag("--secret");
  let prevToDrop: SinkConfig | undefined;
  if (prev?.token_in && !token && !secret && !parsedHeaders) {
    s.token_in = prev.token_in;
    if (prev.header_names?.length) s.header_names = prev.header_names;
  } else {
    const kept = prev ? sinkWithSecrets(prev) : null;
    const t = token ?? kept?.token;
    const sec = secret ?? kept?.secret;
    const hdrs = parsedHeaders ?? kept?.headers;
    if (t) s.token = t;
    if (sec) s.secret = sec;
    if (hdrs) s.headers = hdrs;
    if (prev?.token_in) prevToDrop = prev;
  }
  await learnReceiver(s, tier);
  const releaseCfg = await configLock();
  if (!releaseCfg) return false;
  let releaseFlush: (() => void) | null = null;
  let finalItems = excludeChange.items;
  let committed = false;
  try {
    const fresh = readConfig();
    const checkedFresh = validateExistingSinkForAdd(fresh.sinks, name, env);
    if (!checkedFresh.ok) return false;
    const freshPrev = checkedFresh.existing;
    if (parsedExcludes.values.length > 0 || freshPrev?.exclude_folders !== undefined) {
      releaseFlush = await flushLock();
      if (!releaseFlush) return false;
    }
    const freshChange = changeExcludeFolders(freshPrev?.exclude_folders ?? [], "add", parsedExcludes.values, env);
    if (rejectExcludeItems(freshChange.items, "--exclude-folder ", ": nothing was changed")) return false;
    finalItems = freshChange.items;
    if (freshChange.folders.length) s.exclude_folders = freshChange.folders;
    else delete s.exclude_folders;
    fresh.sinks = fresh.sinks.filter((x) => x.name !== name).concat([s]);
    writeConfig(fresh);
    cfg.sinks = fresh.sinks;
    committed = true;
  } finally {
    const hadFlush = releaseFlush !== null;
    releaseFlush?.();
    releaseCfg();
    if (hadFlush) await drainIfMarked(readConfig(), new Outbox(state));
  }
  if (committed && prevToDrop) dropSinkSecrets(prevToDrop);
  out(`  ✓ sink ${name}: ${url} at tier ${Math.min(tier, s.max_tier ?? 3)}${s.pii ? ", pii" : ""}`);
  out(`    tier ${tier} sends: ${TIER_TEXT[Math.min(tier, s.max_tier ?? 3) as Tier]}`);
  if (otlp) {
    const hdrNames = sinkHeaderNames(s);
    out(
      `    otlp: ${otlp.signal === "both" ? `${otlp.tracesUrl} + ${otlp.logsUrl}` : otlp.url}${hdrNames.length ? ` (headers: ${hdrNames.join(", ")})` : ""}`,
    );
    if (otlp.isCleartext && !isLoopbackHost(otlp.hostname))
      out(
        `  ! warning: sending OTLP data over unencrypted http:// to ${otlp.host} — use otlp:https:// for remote collectors`,
      );
  }
  if (Math.min(tier, s.max_tier ?? 3) >= 1) out(`    tool events: ${TOOLS_TEXT[toolsMode(s)]}`);
  if (s.exclude_folders?.length) {
    reportExcludeWarnings(finalItems);
    out(`    excluded folders: ${s.exclude_folders.join(", ")} (requires sessionpipe >= 0.23.0)`);
  }
  return true;
}
/** Read the receiver's well-known file onto the sink: its tier cap and endpoints. */
async function learnReceiver(s: SinkConfig, tier: Tier): Promise<void> {
  if (!/^https?:\/\//.test(s.url)) return;
  try {
    for (const note of applyWellKnown(s, await readWellKnown(s.url, 8000), tier)) out(`  ${note}`);
  } catch (e) {
    out(
      `  ! ${s.url} has no readable /.well-known/sessionpipe (${(e as Error).message}); added anyway, at tier ${tier}`,
    );
  }
}

const TIER_TEXT: Record<Tier, string> = {
  0: "session state and timing, machine, folder, repo, branch, model, title, link, the KIND of attention needed — no tool names, no words",
  1: "tier 0 + tool names, durations, ok/error, file paths, the attention message, subagents, compactions, account limits — no prompts",
  2: "tier 1 + your prompts and the assistant's text, secrets removed",
  3: "everything, including tool input and output",
};
/** ` · tools main` on a sink's line, for a sink that is sent tool events at all (tier ≥ 1). */
function toolsNote(tier: number, maxTier: number | null | undefined, mode: ToolsMode): string {
  return Math.min(tier, maxTier ?? 3) >= 1 ? ` · tools ${mode}` : "";
}
const TOOLS_TEXT: Record<ToolsMode, string> = {
  all: "every tool call (--tools main: a subagent's at most one a minute)",
  main: "the main thread's tool calls as they happen; a subagent's at most one a minute per session (--tools all: every one)",
  beat: "at most one tool call a minute per session (--tools all: every one)",
};

/** Each harness's sessions of the last `days` days, as the backfill reads them. */
function collectRows(
  adapters: readonly (typeof ADAPTERS)[number][],
  days: number,
): { harness: string; row: BackfillRow }[] {
  const since = Date.now() - days * 86_400_000;
  const rows: { harness: string; row: BackfillRow }[] = [];
  for (const a of adapters) {
    try {
      for (const row of a.backfill(since)) rows.push({ harness: a.name, row });
    } catch {}
  }
  return rows;
}

async function backfillRows(
  adapters: readonly (typeof ADAPTERS)[number][],
  days: number,
  cfg: Config,
  words = false,
): Promise<void> {
  await queueBackfill(collectRows(adapters, days), days, cfg, false, words);
}

/** A session no hook reports has no turn end to say when its last turn is over. The file
 *  says it (TranscriptRead.ended), but a turn can end and its session go on at once, so
 *  that word counts once the file has also been quiet BACKFILL_QUIET_MS. A file nobody
 *  has written for BACKFILL_OVER_MS is over whatever it says (a terminal killed mid-turn,
 *  a harness whose file cannot say), unless a hook holds a turn open: that turn's own
 *  worker sends it when it ends, a prompt can wait days for its answer, and the half of it
 *  sent now would make two of it. An open turn whose Stop never came goes once the file
 *  says it ended and a day has passed. */
const BACKFILL_QUIET_MS = 10 * 60_000;
const BACKFILL_OVER_MS = 24 * 3_600_000;

/** Tier 2, on `sessionpipe backfill`: the exchanges of a session's transcript that no hook
 *  delivered (a Codex Desktop thread, a session from before the hooks), as turn.transcript,
 *  read from the session's transcript cursor and numbered on from it as a worker numbers
 *  them after a live turn, the cursor moved past them before they reach the outbox. Its
 *  last turn goes only once it is over (above); until then closedTurns keeps it back, as it
 *  does a turn whose end is not in the file yet, so it goes once and whole. A file not
 *  written since a backfill settled it (read it to its end, or found it a day old) is not
 *  read again. */
function backfillTurns(
  adapter: Adapter,
  ref: { harness: string; session: string },
  file: string,
  facts: FactsState,
  stamp: (a: AdapterEvent, now: number) => Event,
): Event[] {
  let mtime: number;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    return [];
  }
  const cur = facts.get(ref.harness, ref.session);
  // Only the same stamp: a file whose time went back (restored, copied in) was written.
  if (mtime === cur.backfill_mtime) return [];
  const read = adapter.readTranscript(file, Number(cur.transcript_line) || 0);
  const quiet = Date.now() - mtime;
  const over = quiet >= BACKFILL_OVER_MS;
  const whole = cur.open_turn == null ? over || (!!read.ended && quiet >= BACKFILL_QUIET_MS) : over && !!read.ended;
  const c = closedTurns(read, { all: whole });
  const base = Number(cur.transcript_turns) || 0;
  const events = c.turns.map((t, i) => stamp(transcriptTurn(t, base + i, "backfill"), t.at));
  facts.save(ref.harness, ref.session, {
    ...(events.length ? cursorPast(read, c.turns, c.line, base + events.length) : {}),
    // Settled: whatever of a day-old file did not go waits for the file to be written.
    ...(whole || over ? { backfill_mtime: mtime } : {}),
  });
  return events;
}

/** Queue each row as session.backfill: every session not backfilled before; or, with
 *  `renames` (`sessionpipe titles on`), only each one already sent, live or backfilled,
 *  under another name than its harness's service now gives it, again, with its next seq,
 *  so a receiver shows that name without waiting for the session's next event. With
 *  remote titles on, a row takes that name first (an adapter's remoteFacts: claude.ai's,
 *  for Claude Code). With `words` (`sessionpipe backfill`, never install or connect) and a
 *  sink at tier 2, a row that names its transcript also sends the words that holds and no
 *  hook sent (backfillTurns), and its session.backfill then carries no `turns`: a
 *  receiver counts the turns it accepts, and would count them twice. Four sessions at a
 *  time, each under its own lock, as the worker takes it: a live session's seq and facts
 *  are the worker's too. One a hook holds right now is left to its own events, which
 *  carry the name as well, and its words to its worker or the next backfill. Every event
 *  is redacted before it is written, as a hook's are. */
async function queueBackfill(
  rows: { harness: string; row: BackfillRow }[],
  days: number,
  cfg: Config,
  renames = false,
  words = false,
): Promise<{ named: number; renamed: number }> {
  const outbox = new Outbox(state);
  const facts = factsState(state);
  const machine = machineName(cfg, os.hostname());
  const sendWords = words && sinkAt(cfg.sinks, 2);
  // A session the control daemon started goes by the id its start command named, and its
  // hooks send its words under that id: read here under the harness's id, they would
  // arrive a second time, as another session.
  const aliases = readAliases(aliasFile(path.join(state, "control")));
  let n = 0;
  let named = 0;
  let renamed = 0;
  let turns = 0;
  let told = 0;
  const one = async ({ harness, row }: { harness: string; row: BackfillRow }): Promise<void> => {
    const rawId = row.session.id;
    const canonicalId = receiverIdOf(aliases, harness, rawId) ?? rawId;
    const ref = { harness, session: canonicalId };
    if (!(await waitRelaxBarrier(state, 5000))) return;
    const release = trySessionLock(state, ref);
    if (!release) return;
    try {
      const adapter = ADAPTERS.find((a) => a.name === harness) as Adapter;
      let remote = false;
      if (cfg.remote_titles && adapter.remoteFacts && row.transcript) {
        const got = await adapter.remoteFacts(row.session, row.session, row.transcript, facts);
        if (got.title) {
          Object.assign(row.session, got);
          remote = true;
          named++;
        }
      }
      const mem = facts.get(harness, canonicalId);
      const known = mem.session as Partial<Session> | undefined;
      const rename = remote && (mem.backfilled || known) && row.session.title !== (known?.title ?? mem.sent_title);
      const meta = renames ? rename : !mem.backfilled;
      const { id: _rawId, ...rest } = row.session;
      // This session's words can go this run.
      const speaks = sendWords && !!row.transcript && canonicalId === rawId;
      const stamp = (a: AdapterEvent, now: number): Event =>
        makeEvent(a, {
          harness: { name: harness },
          session: {
            ...rest,
            id: canonicalId,
            seq: outbox.nextSeq(ref),
            machine,
            ...(rest.cwd ? { cwd: tilde(rest.cwd) } : {}),
          },
          now,
        });
      const events: Event[] = [];
      if (meta)
        events.push(
          stamp(
            {
              type: "session.backfill",
              harnessEvent: "backfill",
              data: {
                started_at: new Date(row.started_at).toISOString(),
                last_at: new Date(row.last_at).toISOString(),
                ...(row.turns !== undefined && !speaks ? { turns: row.turns } : {}),
              },
            },
            row.last_at,
          ),
        );
      const said = speaks ? backfillTurns(adapter, ref, row.transcript as string, facts, stamp) : [];
      events.push(...said);
      if (events.length) {
        const existingOpener = !mem.origin && existsSync(outbox.file(ref)) ? outbox.readHead(ref, 1)[0] : undefined;
        const nextOrigin = captureSessionOrigin(mem.origin, {
          rawId: canonicalId,
          ...(rest.cwd ? { cwd: rest.cwd } : {}),
          ...(rest.parent_id ? { parentId: rest.parent_id } : {}),
          isOpener: true,
          ...(existingOpener ? { existingOpener } : {}),
          env: { home: os.homedir(), platform: process.platform, resolveRealPath },
        });
        if (nextOrigin) facts.save(harness, canonicalId, { origin: nextOrigin });
      }
      outbox.append(ref, events.map(atRest));
      if (said.length) {
        turns += said.length;
        told++;
      }
      if (!meta) return;
      // What was sent is what a later rename compares with; a live session's next light
      // event (which reads no facts) carries it too.
      facts.save(harness, canonicalId, {
        backfilled: true,
        sent_title: row.session.title,
        ...(known ? { session: { ...known, title: row.session.title, title_source: row.session.title_source } } : {}),
      });
      if (rename) renamed++;
      else n++;
    } finally {
      release();
    }
  };
  for (let i = 0; i < rows.length; i += 4) await Promise.all(rows.slice(i, i + 4).map(one));
  if (!renames) {
    out(`  ✓ Backfill: ${n} session${n === 1 ? "" : "s"} from the last ${days} days queued as session.backfill`);
    if (sendWords)
      out(
        `  ✓ Words: ${turns} turn${turns === 1 ? "" : "s"} of ${told} session${told === 1 ? "" : "s"} queued as turn.transcript, secrets removed`,
      );
    else if (!words && sinkAt(cfg.sinks, 2)) {
      // Install and connect send no words: the person who wants them asks. Only a session
      // whose row names its transcript has words a backfill can read.
      const k = rows.filter((r) => r.row.transcript).length;
      if (k)
        out(
          `    Their words stay here: \`sessionpipe backfill --days ${days}\` sends a tier-2 sink the prompts and replies of ${k === rows.length ? "these sessions" : `${k} of them`}, secrets removed.`,
        );
    }
  }
  void drain(state, cfg.sinks, outbox, undefined, { reloadSinks: () => readConfig().sinks });
  return { named, renamed };
}

async function backfill(): Promise<void> {
  if (strayWord(["--days"])) return;
  return backfillRows(selectedAdapters(), Number(flag("--days") ?? 30), readConfig(), true);
}

async function configLock(): Promise<(() => void) | null> {
  const release = await waitNamedLock(state, "config", 10_000);
  if (!release) {
    process.exitCode = 1;
    out("  ✗ another command is updating config (the config lock is held); nothing was changed, try again in a moment");
  }
  return release;
}

async function updateConfig(edit: (fresh: Config) => void): Promise<Config | null> {
  const releaseCfg = await configLock();
  if (!releaseCfg) return null;
  try {
    const fresh = readConfig();
    edit(fresh);
    writeConfig(fresh);
    return fresh;
  } finally {
    releaseCfg();
  }
}

async function configAndFlushLock(): Promise<(() => void) | null> {
  const releaseCfg = await configLock();
  if (!releaseCfg) return null;
  let releaseFlush: (() => void) | null = null;
  try {
    releaseFlush = await flushLock();
  } finally {
    if (!releaseFlush) releaseCfg();
  }
  if (!releaseFlush) return null;
  return () => {
    releaseFlush();
    releaseCfg();
  };
}

/** The drain's `flush` lock, waited for: a drain holds every sink's cursor map and
 *  writes it back, so a command that writes a cursor goes under the same lock, and
 *  takes it before it does anything, so a busy lock changes nothing. A drain takes
 *  seconds; past 10 s the command says so, exits non-zero and gets null. */
async function flushLock(): Promise<(() => void) | null> {
  const release = await waitNamedLock(state, "flush", 10_000);
  if (!release) {
    process.exitCode = 1;
    out("  ✗ a drain is running (the flush lock is held); nothing was changed, try again in a moment");
  }
  return release;
}

/** What `drain` does once it has let the lock go: a worker that found it held left
 *  its events and this mark, and a command that held it sends them before it ends. */
async function drainIfMarked(cfg: Config, outbox: Outbox): Promise<void> {
  if (existsSync(path.join(state, "locks", "flush.more")))
    await drain(state, cfg.sinks, outbox, undefined, { reloadSinks: () => readConfig().sinks });
}

async function forget(): Promise<void> {
  const sendAll = has("--all");
  const [harness, session] = args.slice(1).filter((a) => a !== "--all");
  if (!harness || !session) return out("usage: sessionpipe forget <harness> <session>");
  const outbox = new Outbox(state);
  const rawRef = { harness, session };
  // Under the lock: the session's keys go out of every sink's cursor (Outbox.delete),
  // and nothing is sent or removed when the lock stays held.
  const release = await flushLock();
  if (!release) return;
  try {
    const cfg = readConfig();
    const aliases = readAliases(aliasFile(path.join(state, "control")));
    const resolveAlias = (h: string, id: string) => receiverIdOf(aliases, h, id) ?? undefined;
    const canonicalId = receiverIdOf(aliases, harness, session) ?? session;
    const canonicalRef = { harness, session: canonicalId };
    const facts = factsState(state);
    const factsRes = facts.readChecked(harness, canonicalId);
    if (!factsRes.ok) {
      out(`  ✗ cannot read ${factsRes.file} (${factsRes.code}); nothing was forgotten`);
      process.exitCode = 1;
      return;
    }
    let headEvent: Event | undefined;
    try {
      headEvent = outbox.readHead(canonicalRef, 1)[0];
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code as string;
      out(`  ✗ cannot read ${outbox.file(canonicalRef)} (${code}); nothing was forgotten`);
      process.exitCode = 1;
      return;
    }
    const rawOrigin = factsRes.data.origin;
    const originRawId =
      rawOrigin && typeof rawOrigin === "object" && typeof (rawOrigin as { raw_id?: unknown }).raw_id === "string"
        ? (rawOrigin as { raw_id: string }).raw_id
        : undefined;
    const headRawId = headEvent?.session?.id;
    const collides = (raw: string | undefined): boolean =>
      !!raw && raw !== canonicalId && safeId(raw) === safeId(canonicalId);
    if (collides(originRawId) || collides(headRawId)) {
      out(
        `  ✗ local outbox file for ${harness}:${canonicalId} belongs to a different session (${headRawId ?? originRawId}); refusing to delete an unrelated session`,
      );
      process.exitCode = 1;
      return;
    }
    const origin = resolveSessionRootCwd(outbox, facts, canonicalRef, { resolveAlias, expectedRawId: canonicalId });
    const e = makeEvent(
      { type: "session.forgotten", harnessEvent: "forget", data: {} },
      {
        harness: { name: harness },
        session: { id: canonicalId, seq: outbox.nextSeq(canonicalRef), machine: machineName(cfg, os.hostname()) },
      },
    );
    const filters = compileSinkPolicies(cfg.sinks);
    const toSend: SinkConfig[] = [];
    for (let i = 0; i < cfg.sinks.length; i++) {
      const sc = cfg.sinks[i] as SinkConfig;
      const filter = filters[i] as SinkFolderFilter;
      if (!sendAll && filter.kind !== "none") {
        if (filter.kind === "invalid") {
          out(`  · ${sc.name}: skipped (invalid exclude_folders: ${filter.reason}; pass --all to send delete anyway)`);
          continue;
        }
        if (origin.kind !== "resolved" || isSessionExcluded(filter, origin.cwd, { real: !!origin.real }).excluded) {
          out(`  · ${sc.name}: skipped (folder excluded; pass --all to send delete anyway)`);
          continue;
        }
      }
      toSend.push(sc);
    }
    for (const s of buildSinks(toSend)) {
      const r = await s.send([filterEvent(e, s.tier, s.pii) as Event]);
      out(
        r.ok
          ? `  ✓ ${s.name}: asked to delete ${harness}:${canonicalId}`
          : `  ✗ ${s.name}: ${clean(String(r.error ?? r.status))}`,
      );
    }
    outbox.delete(canonicalRef);
    if (canonicalId !== session && safeId(rawRef.session) !== safeId(canonicalId)) {
      let rawHead: Event | undefined;
      try {
        rawHead = outbox.readHead(rawRef, 1)[0];
      } catch {}
      const rawHeadId = rawHead?.session?.id;
      if (!rawHeadId || rawHeadId === session) outbox.delete(rawRef);
    }
    out("  local outbox for the session removed, and every sink's cursor into it");
  } finally {
    release();
    await drainIfMarked(readConfig(), outbox);
  }
}

export function formatReplayLine(name: string, delivered: number, thinned = 0, excluded = 0): string {
  const parts = [`${delivered} event${delivered === 1 ? "" : "s"} delivered`];
  if (thinned) parts.push(`${thinned} tool event${thinned === 1 ? "" : "s"} thinned (--tools all sends every one)`);
  if (excluded) parts.push(`${excluded} event${excluded === 1 ? "" : "s"} in excluded folders skipped`);
  return `  ${name}: ${parts.join(", ")}`;
}

async function replay(): Promise<void> {
  const name = flag("--sink");
  const tools = flag("--tools");
  if (tools !== undefined && !isToolsMode(tools)) {
    out(`  ! --tools takes all, main or beat (got ${JSON.stringify(tools)}): nothing was sent`);
    process.exitCode = 2;
    return;
  }
  // Under the lock, like a drain: the rewind and the flush both write the cursors.
  const release = await flushLock();
  if (!release) return;
  const outbox = new Outbox(state);
  try {
    const cfg = readConfig();
    const allFilters = compileSinkPolicies(cfg.sinks);
    const selected: { sink: SinkConfig; filter: SinkFolderFilter }[] = [];
    for (let i = 0; i < cfg.sinks.length; i++) {
      const s = cfg.sinks[i] as SinkConfig;
      if (name && s.name !== name) continue;
      // --tools is for this replay only: a receiver rebuilt from the outbox may want every
      // tool event once, and go back to its own setting after.
      selected.push({ sink: tools ? { ...s, tools } : s, filter: allFilters[i] as SinkFolderFilter });
    }
    if (!selected.length) {
      out("  no such sink");
      return;
    }
    const invalid = selected.filter(
      (x): x is { sink: SinkConfig; filter: Extract<SinkFolderFilter, { kind: "invalid" }> } =>
        x.filter.kind === "invalid",
    );
    if (invalid.length) {
      for (const x of invalid)
        out(`  ✗ ${x.sink.name}: invalid exclude_folders (${x.filter.reason}); nothing was rewound or sent`);
      process.exitCode = 2;
      return;
    }
    const sinks = selected.map((x) => x.sink);
    const policies = selected.map((x) => x.filter);
    for (const s of sinks) {
      if (has("--from-start")) {
        new Cursors(state, s.name).write({});
        new ToolClock(state, s.name).write({});
      }
    }
    const thinned: Record<string, number> = {};
    const excluded: Record<string, number> = {};
    const d = await flush(state, sinks, outbox, undefined, { force: true, thinned, excluded, policies });
    for (const [k, v] of Object.entries(d)) out(formatReplayLine(k, v, thinned[k] ?? 0, excluded[k] ?? 0));
  } finally {
    release();
    await drainIfMarked(readConfig(), outbox);
  }
}

type ControlHealth = {
  running: boolean;
  receivers: (Pick<Status["receivers"][number], "url" | "polling" | "last_poll" | "last_error"> & {
    last_poll_age_ms: number | null;
  })[];
};

/** The running background service's own account of itself; null when none answers. */
async function serviceStatus(): Promise<Status | null> {
  const reply = await ask(socketPath(state), { op: "status" }, 1500);
  return reply?.op === "status" ? (reply.status as Status) : null;
}

function controlHealth(status: Status | null): ControlHealth | null {
  if (!pairedCount()) return null;
  if (!status) return { running: false, receivers: [] };
  return {
    running: true,
    receivers: status.receivers.map((r) => ({
      url: r.url,
      polling: r.polling,
      last_poll: r.last_poll,
      last_error: r.last_error,
      // An older daemon has no age field. Its last_poll still exposes a loop
      // that stopped long ago, and polling=false catches the terminal 401.
      last_poll_age_ms: r.last_poll_age_ms ?? (r.last_poll === null ? null : Math.max(0, Date.now() - r.last_poll)),
    })),
  };
}

/** How many of the outbox's session files hold events this sink has not been sent. */
function pendingFor(s: SinkConfig, filter: SinkFolderFilter): number {
  if (filter.kind === "invalid") return 0;
  const c = new Cursors(state, s.name).read();
  const outbox = new Outbox(state);
  const excludeCtx =
    filter.kind === "exclude"
      ? { facts: factsState(state), cache: createOriginCache(), resolveAlias: aliasResolver() }
      : null;
  let pending = 0;
  for (const ref of outbox.sessions()) {
    const cur = c[`${ref.harness}/${ref.session}`] ?? 0;
    try {
      const end = outbox.completeOffset(ref, cur);
      if (end <= cur) continue;
      if (excludeCtx) {
        const origin = resolveSessionRootCwd(outbox, excludeCtx.facts, ref, {
          cache: excludeCtx.cache,
          resolveAlias: excludeCtx.resolveAlias,
        });
        if (origin.kind !== "resolved" || isSessionExcluded(filter, origin.cwd, { real: !!origin.real }).excluded)
          continue;
      }
      pending++;
    } catch {}
  }
  return pending;
}

const HOOK_WORD = {
  current: "hooked",
  stale: "hooks out of date",
  missing: "not hooked",
  misplaced: "hooked in a place the agent never reads",
  inactive: "hooks written, but the agent won't run them",
} as const;

/** Everything `doctor` looks at (and, without `deep`, what `status` does: no hook is
 *  timed, no sign-in asked for, no log read). `report` is doctor's --json, unchanged in
 *  shape; `groups` and `todo` are the same findings for a person. */
async function checkup(deep: boolean): Promise<{ report: Record<string, unknown>; groups: Group[]; todo: Todo[] }> {
  const cfg = readConfig();
  const hc = hookCommand();
  const now = Date.now();
  const report: Record<string, unknown> = {
    version: VERSION,
    node: process.version,
    node_path: stableNode(process.execPath),
    machine: machineName(cfg, os.hostname()),
    state: state,
    config: configFile(),
    harnesses: {},
    sinks: [],
    timing: timing(),
    hook_wall_ms: deep ? hookWall() : null,
    update: updateState(cfg),
    warnings: [] as string[],
  };
  const warnings = report.warnings as string[];
  const todo: Todo[] = [];
  const computer: Group = { title: "This computer", rows: [] };
  const agents: Group = { title: "Agents", rows: [] };
  const reports: Group = { title: "Reports to", rows: [] };
  const messages: Group = { title: "Messages from", rows: [] };
  const accounts: Group = { title: "Accounts", rows: [] };
  const updates: Group = { title: "Updates", rows: [] };
  computer.rows.push({
    mark: "ok",
    label: report.machine as string,
    value: `sessionpipe ${VERSION} · node ${process.version}`,
    brief: `${report.machine} (sessionpipe ${VERSION})`,
  });

  // --- the background service ------------------------------------------------------
  const control = readControl();
  const poolCfg = readPool();
  const live = await serviceStatus();
  const health = controlHealth(live);
  report.control = health;
  const rules = readRules();
  const wanted = !!control?.receivers.length || poolCfg.on || control?.ask === true || !!rulesOf(rules)?.on;
  if (health && !health.running)
    warnings.push("the control daemon is not running or not responding; polling is stopped");
  // The copy the service's file names: the same one a person types, or another install.
  const look = wanted || live ? serviceLook() : null;
  const mine = cliPath(distDir);
  const theirs = look?.argv?.[1] && !samePath(look.argv[1], mine) ? path.dirname(look.argv[1]) : null;
  // What one `sessionpipe update` puts right: a copy or hooks on another version than
  // this command, a service launchd or systemd should be running and isn't.
  const apart: string[] = [];
  let down = false;
  // Two daemons: launchd or systemd has the service, and the daemon that answers is not
  // its process: someone started one by hand, and it holds the socket the service needs.
  // `sessionpipe reinstall` stops it and lets the service take over.
  const two = !!live && look?.loaded === true && twins(look, { pid: live.pid, byHand: await byHand() });
  if (live) {
    // A service from before it said its version is an old one.
    const runs = live.version ?? "an older release";
    const other = runs !== VERSION;
    const where = theirs ? tilde(prefixOf(theirs) ?? theirs) : "";
    computer.rows.push({
      mark: other || two ? "warn" : theirs ? "info" : "ok",
      label: "background service",
      value: two
        ? `a daemon someone started by hand (pid ${live.pid}) answers, and holds the socket the service needs`
        : other
          ? `running sessionpipe ${runs}${theirs ? ` from another copy, in ${where}` : `, and this command is ${VERSION}`}`
          : theirs
            ? `running, from another copy kept at this version, in ${where}`
            : `running${live.busy ? ` · busy with ${live.busy}` : ""}`,
    });
    if (two)
      warnings.push(
        `a daemon started by hand (pid ${live.pid}) holds the socket the background service needs; \`sessionpipe reinstall\` stops it and lets the service take over`,
      );
    if (other) apart.push(`the background service runs ${runs}${theirs ? ` from another copy (in ${where})` : ""}`);
  } else if (wanted) {
    const loaded = look?.loaded === true;
    computer.rows.push({
      mark: "bad",
      label: "background service",
      value: loaded
        ? "started but not answering"
        : look
          ? `not loaded: ${managerName(look.manager as NonNullable<typeof look.manager>)} doesn't have it`
          : "not running",
    });
    if (look && !loaded)
      warnings.push(
        `the background service isn't loaded: ${managerName(look.manager as NonNullable<typeof look.manager>)} doesn't have it`,
      );
    if (loaded)
      todo.push({
        order: 1,
        say: "The background service was started and doesn't answer, so no message reaches this computer. Its log says why:",
        run: `tail -n 20 ${shqPath(path.join(state, "control", "daemon.log"))}`,
      });
    // Where launchd or systemd should have it (its file is there), `update` puts it back.
    // With no file nobody asked for a service here, and with no manager that can be asked
    // there is none: a person runs it, and `update` says the same.
    else if (look?.installed) down = true;
    else
      todo.push({
        order: 1,
        say: "The background service isn't running, so no message reaches this computer. Start it, and leave it running:",
        run: "sessionpipe control run",
      });
  } else
    computer.rows.push({
      mark: "info",
      label: "background service",
      value: "not set up: nothing here needs it yet",
    });

  // --- the person's trigger rules (CONTROL.md §14): a line once there is a rules file ------
  const triggers = triggersRow(rules);
  if (triggers) {
    computer.rows.push(triggers.row);
    report.triggers = triggers.report;
    if (triggers.todo) todo.push(triggers.todo);
  }

  // --- the disk, and what only the service's log knew -------------------------------
  const troubles: Trouble[] = deep ? logTroubles(serviceLog(), now) : [];
  const free = freeBytes(state);
  const full = troubles.find((t) => t.kind === "disk");
  const fullNow = free !== null && free < DISK_FULL_BYTES;
  if (fullNow || full) {
    const said = fullNow
      ? `full: ${Math.floor(free / (1024 * 1024))} MB left`
      : `was full ${span(now - (full as Trouble).last)} ago, by the background service's log`;
    computer.rows.push({ mark: "bad", label: "disk", value: said });
    warnings.push(`this computer's disk ${fullNow ? "is " : ""}${said}`);
    todo.push(
      fullNow
        ? {
            order: 0,
            say: "This computer's disk is full, so events and messages can't be saved. Free some space, then look again:",
            run: "sessionpipe doctor",
          }
        : // It has room again: nothing is left to do, and nothing to type.
          {
            order: 0,
            say: `This computer's disk was full ${span(now - (full as Trouble).last)} ago, and events or messages from then may not have been saved. It has room now: nothing to type.`,
          },
    );
  }

  // --- the hooks' own home -----------------------------------------------------------
  const upd = report.update as ReturnType<typeof updateState>;
  if (upd.failed)
    warnings.push(
      `the control daemon couldn't install sessionpipe ${upd.failed.version}: ${upd.failed.error}. It tries again tomorrow; \`sessionpipe update\` tries now.`,
    );
  if (usesLauncher()) {
    const l = launcherState(VERSION);
    report.launcher = { file: tilde(l.file), node: l.node, node_ok: l.nodeOk, version: l.version };
    if (Object.keys(cfg.harnesses).length) {
      warnings.push(...l.problems);
      computer.rows.push(
        l.problems.length
          ? { mark: "warn", label: "hooks", value: hookTrouble(l) }
          : { mark: "ok", label: "hooks", value: `run sessionpipe ${l.version ?? VERSION}` },
      );
      // `install` from an older copy would put newer hooks back; `update` brings this copy
      // up first, then writes them.
      if (l.version && l.version !== VERSION) apart.push(`the hooks run ${l.version}`);
      else if (l.problems.length)
        todo.push({
          order: 2,
          say: `The hooks ${hookTrouble(l)}. Write them again from this copy:`,
          run: "sessionpipe install",
        });
    }
  }
  // Every copy of sessionpipe on this computer (reinstall/find.ts), read and never run.
  // More than one, one that is not whole, or a link to one that is gone, is what
  // `sessionpipe reinstall` puts right: it also does what `update` does, so where both
  // apply it is the one command named. The service manager is asked nothing more for it:
  // the look above is the one taken. Not on Windows, where `reinstall` does not run yet.
  // It looks where `reinstall` looks, npm's own prefix too: read from the person's npmrc,
  // where a prefix that is not the Node's own is set, with no npm to start for it.
  const around = process.platform === "win32" ? null : copies({ npmPrefix: npmrcPrefix(), service: look });
  // An npx cache entry nothing uses is a cache, not a second copy (plan.ts `idle`).
  const installs = (around?.copies ?? []).filter((c) => c.slot && !idle(c));
  const typedManaged = around?.copies.find((c) => c.dir === around.typed && c.managed !== null) ?? null;
  const managedBroken = !!typedManaged?.wrong;
  const managedFormula =
    typedManaged?.managed === "homebrew"
      ? (homebrewFormula(path.join(typedManaged.dir, "dist")) ?? "sessionpipe")
      : null;
  const dangling = around?.dangling ?? [];
  const collide =
    installs.length > 1 ||
    dangling.length > 0 ||
    installs.some((c) => c.wrong) ||
    (!!typedManaged && (installs.length > 0 || managedBroken));
  // What typing `sessionpipe` starts, where that is known to be no installed copy a shell
  // finds: a finding with nothing to type, said as `reinstall` says it, so the two never
  // disagree about which computer is all good.
  const astray = around ? typing(around, shown) : null;
  const listed = [...(typedManaged ? [typedManaged] : []), ...installs];
  report.copies = listed.map((c) => ({ dir: c.dir, version: c.version, whole: !c.wrong, uses: c.uses }));
  const named = (c: (typeof listed)[number], where: string): string =>
    `${c.aside ? "a leftover" : (c.version ?? "broken")} in ${where}`;
  const describeCopy = (c: (typeof listed)[number]): string =>
    `${named(c, c.where)} (${[
      ...(c.managed ? [c.managed === "standalone" ? "standalone" : "Homebrew"] : []),
      c.wrong ?? usedBy(c),
    ].join("; ")})`;
  // What is typed is not a copy npm installed (a standalone/Homebrew install, a checkout,
  // Volta's copy): nothing to fix by itself, and said as what is so.
  const own = around ? typedAs(around, shown) : null;
  // But not where what is typed is a folder in npm's own place that is no whole install
  // (an install that was cut off): `sessionpipe` may not run at all there, and the repair
  // is started through npx.
  const cut = !!around && cutOff(around);
  if (own && !cut && !collide && !astray)
    computer.rows.push({ mark: "info", label: "copies", value: own.slice(0, -1) });
  if (own && cut) {
    if (!collide && !astray) computer.rows.push({ mark: "warn", label: "copies", value: own.slice(0, -1) });
    warnings.push(own);
  }
  if (collide || astray)
    computer.rows.push({
      mark: "warn",
      label: "copies",
      value: [
        ...(collide
          ? [...listed.map(describeCopy), ...dangling.map((f) => `${shown(f)}, a link to one that is gone`)]
          : []),
        ...(astray ? [astray] : []),
        ...(own && !typedManaged ? [own.slice(0, -1)] : []),
      ].join("; "),
    });
  // Nothing to type for it, and still not all good: it is said among what is to fix.
  if (astray) {
    warnings.push(astray);
    todo.push({ order: 3, say: astray });
  }
  // For a program: how many there are; or, of one (or none), what is not whole about it.
  if (collide)
    warnings.push(
      `${
        listed.length > 1
          ? `${listed.length} copies of sessionpipe are on this computer (${listed.map((c) => named(c, c.dir)).join("; ")})`
          : managedBroken && typedManaged
            ? `the ${typedManaged.managed === "standalone" ? "standalone" : "Homebrew"} copy of sessionpipe on this computer is not whole (${named(typedManaged, typedManaged.dir)}: ${typedManaged.wrong})`
            : typedManaged
              ? `a leftover link to a sessionpipe copy that is gone is on this computer (${dangling.map((f) => `${f} is a link to one that is gone`).join("; ")})`
              : `the copy of sessionpipe on this computer is not whole (${[
                  ...installs.filter((c) => c.wrong).map((c) => `${named(c, c.dir)}: ${c.wrong}`),
                  ...dangling.map((f) => `${f} is a link to one that is gone`),
                ].join("; ")})`
      }; ${
        managedBroken && typedManaged
          ? typedManaged.managed === "standalone"
            ? "re-run the standalone installer to repair it"
            : `\`brew reinstall ${managedFormula}\` repairs it`
          : "`sessionpipe reinstall` leaves one clean copy"
      }`,
    );
  const blocked = !!own && !cut && !typedManaged && (collide || two);
  if (down || apart.length || collide || two || cut)
    todo.push({
      order: 1,
      // Which release runs where is in the rows above: with copies to clear away the fix
      // is said by their number alone.
      say: `${cut ? "What you type is no whole install of sessionpipe (an install that was cut off?). " : ""}${
        down ? "The background service isn't running, so no message reaches this computer. " : ""
      }${two ? "A daemon someone started by hand holds the socket the background service needs. " : ""}${
        collide
          ? managedBroken && typedManaged
            ? `The ${typedManaged.managed === "standalone" ? "standalone" : "Homebrew"} copy of sessionpipe on this computer is not whole. `
            : typedManaged
              ? installs.length > 0
                ? `${installs.length === 1 ? "A leftover npm copy" : `${installs.length} leftover npm copies`} of sessionpipe ${installs.length === 1 ? "is" : "are"} on this computer beside your ${typedManaged.managed === "standalone" ? "standalone" : "Homebrew"} install. `
                : "A link to a sessionpipe copy that is gone is left on this computer. "
              : installs.length > 1
                ? `${installs.length} copies of sessionpipe are on this computer, and one is enough. `
                : "The copy of sessionpipe on this computer is not whole. "
          : apart.length
            ? `This command is sessionpipe ${VERSION}, and ${apart.join(", and ")}. `
            : ""
      }${
        // `reinstall` leaves what is typed alone where npm did not install it (a checkout,
        // Volta's copy), and so refuses: it is not named as the way out there.
        blocked
          ? "What you type is not a copy npm installed, so `sessionpipe reinstall` leaves it alone and can't put this right from here."
          : "One command puts it right:"
      }`,
      // Where what is typed is not whole, `sessionpipe` may not run: the repair goes through npx
      // (or the standalone installer / Homebrew for managed installs).
      ...(blocked
        ? {}
        : {
            run:
              managedBroken && typedManaged
                ? typedManaged.managed === "standalone"
                  ? "curl -fsSL https://sessionpipe.org/install.sh | sh"
                  : `brew reinstall ${managedFormula}`
                : cut
                  ? "npx -y sessionpipe@latest reinstall"
                  : collide || two
                    ? "sessionpipe reinstall"
                    : "sessionpipe update",
          }),
    });
  const w = report.hook_wall_ms as { p50: number; p95: number; n: number } | null;
  if (w)
    computer.rows.push({
      mark: w.p50 > 150 ? "warn" : "ok",
      label: "hook speed",
      value: `${w.p50} ms each (95 in 100 under ${w.p95} ms)`,
    });
  else if (deep) {
    computer.rows.push({ mark: "warn", label: "hook speed", value: "the hook could not be started" });
    todo.push({
      order: 2,
      say: "The hook that agents run could not be started from this copy. Write the hooks again:",
      run: "sessionpipe install",
    });
  }

  // Where each key lives, and whether this session can read it.
  const keys: { what: string; where: string; readable: boolean }[] = [];
  for (const s of cfg.sinks)
    if (sinkHasSecrets(s))
      keys.push({ what: `sink ${s.name}`, where: s.token_in ?? "file", readable: !!sinkWithSecrets(s) });
  for (const r of control?.receivers ?? [])
    keys.push({ what: `control ${new URL(r.url).host}`, where: r.token_in ?? "file", readable: !!r.token });
  report.keys = keys;
  for (const k of keys)
    if (!k.readable)
      warnings.push(
        `${k.what}: its key is in ${storeLabel(k.where as StoreName)}, which this session can't read (locked, or an ssh shell). Events wait; the control daemon sends them from your own session.`,
      );

  // --- accounts: each Claude Code sign-in, as the service sees it where it can be asked
  const claudeBin = deep ? claudeControl.findClaude() : null;
  const seen: Health | null = deep && live ? await askHealth(socketPath(state)) : null;
  if (claudeBin) {
    const dirs = claudeDirs();
    const logins = await Promise.all(
      dirs.map(async (d) => {
        const its = seen?.accounts.find((a) => a.dir === d)?.signed_in;
        return typeof its === "boolean"
          ? { service: true, signedIn: its as boolean | null }
          : { service: false, signedIn: (await claudeControl.claudeLogin(claudeBin, d)).loggedIn };
      }),
    );
    report.claude_accounts = dirs.map((d, i) => ({ dir: tilde(d), signed_in: logins[i]?.signedIn ?? null }));
    dirs.forEach((d, i) => {
      const l = logins[i] as (typeof logins)[number];
      const label = `Claude Code ${tilde(d)}`;
      const login = loginRun(d);
      if (l.signedIn === false && control?.receivers.length)
        warnings.push(`Claude Code ${tilde(d)} isn't signed in from here: ${claudeControl.loginCommand(d)}`);
      if (l.signedIn === true) accounts.rows.push({ mark: "ok", label, value: "signed in" });
      else if (l.signedIn === null)
        accounts.rows.push({ mark: "info", label, value: "couldn't tell: `claude auth status` gave no answer" });
      else if (l.service) {
        accounts.rows.push({ mark: "bad", label, value: "not signed in, as the background service sees it" });
        todo.push({
          order: 4,
          say:
            process.platform === "darwin"
              ? `${label} isn't signed in where the background service runs, so a message can't start a session with it. A Mac keeps the sign-in in the login keychain: log in at this computer's screen, then:`
              : `${label} isn't signed in, so a message can't start a session with it. Sign in:`,
          run: login,
        });
      } else if (process.platform === "darwin" && process.env.SSH_CONNECTION)
        // A Mac's login keychain can't be read over ssh: this shell's "no" says nothing.
        accounts.rows.push({
          mark: "info",
          label,
          value: "can't tell over ssh: a Mac keeps the sign-in in its login keychain",
        });
      else if (!control?.receivers.length)
        // Only a session started by a message needs it; this computer takes none.
        accounts.rows.push({ mark: "info", label, value: "not signed in, as this shell sees it" });
      else {
        accounts.rows.push({ mark: "warn", label, value: "not signed in, as this shell sees it" });
        todo.push({
          order: 4,
          say: `${label} isn't signed in, so a message can't start a session with it. Sign in:`,
          run: login,
        });
      }
    });
  }
  if (poolCfg.on || poolCfg.accounts.length) {
    const p = live?.pool;
    const none = poolCfg.on && !!p && p.accounts > 0 && p.with_room === 0;
    const refused = troubles.find((t) => t.kind === "pool");
    /** Accounts that need a person: no wait brings them back. */
    const signIn = (poolCfg.on && p?.sign_in) || 0;
    accounts.rows.push({
      mark: none || refused || signIn ? "warn" : poolCfg.on ? "ok" : "info",
      label: "pool",
      value: `${poolCfg.on ? "on" : "off"} · ${poolCfg.accounts.length} account${poolCfg.accounts.length === 1 ? "" : "s"}${
        p && poolCfg.on ? ` · ${p.with_room} with room left` : ""
      }${signIn ? ` · ${signIn} to sign in again` : ""}${
        refused ? ` · had none to try ${refused.times} time${refused.times === 1 ? "" : "s"} in the last hour` : ""
      }`,
    });
    if (none || refused)
      warnings.push("the pool has no account with room left: Claude Code sessions here are being refused");
    // A sign-in is the one thing here only a person can do, so it is said by its command;
    // accounts at their limit come back by themselves, and `sessionpipe pool` says when.
    if (signIn)
      todo.push({
        order: 5,
        say: `${signIn === 1 ? "A pooled Claude account needs" : `${signIn} pooled Claude accounts need`} signing in again${
          none ? ", and no other has room, so Claude Code sessions here are refused" : ""
        }. Sign in:`,
        run: SIGN_IN,
      });
    else if (none || refused)
      todo.push({
        order: 5,
        say: "Every pooled Claude account is at its limit or signed out, so Claude Code sessions here were refused. See which, and when each has room again:",
        run: "sessionpipe pool",
      });
  }

  // A systemd user service stops at logout unless the user lingers.
  if (deep && process.platform === "linux" && control?.receivers.length) {
    let linger: boolean | null = null;
    try {
      linger = /^Linger=yes/m.test(
        execFileSync("loginctl", ["show-user", os.userInfo().username, "--property=Linger"], {
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "ignore"],
        }),
      );
    } catch {}
    report.linger = linger;
    if (linger === false) {
      warnings.push(
        `the control daemon stops when you log out: \`loginctl enable-linger ${os.userInfo().username}\` (with sudo if refused) keeps it running`,
      );
      computer.rows.push({ mark: "warn", label: "after you log out", value: "the background service stops" });
      todo.push({
        order: 3,
        say: "The background service stops when you log out of this computer. Keep it running (with sudo if refused):",
        run: `loginctl enable-linger ${shq(os.userInfo().username)}`,
      });
    }
  }
  if (/\/Cellar\/node(?:@\d+)?\/[^/]+\//.test(distDir)) {
    warnings.push(
      "sessionpipe is installed inside Homebrew's versioned node folder; `brew upgrade node` will delete it. Install with `npm install -g --prefix ~/.local sessionpipe`.",
    );
    computer.rows.push({
      mark: "warn",
      label: "installed in",
      value: "Homebrew's node folder, which `brew upgrade node` deletes",
    });
    todo.push({
      order: 1,
      say: "sessionpipe is installed inside Homebrew's node folder, and `brew upgrade node` will delete it. Install it where it stays:",
      run: "npm install -g --prefix ~/.local sessionpipe",
    });
  }

  // --- agents ------------------------------------------------------------------------
  const rehook: string[] = [];
  for (const a of ADAPTERS) {
    if (!a.detect()) continue;
    const lean = isLean(cfg);
    const st = a.installed(hc, process.env, { lean });
    (report.harnesses as Record<string, unknown>)[a.name] = st.map((r) => ({
      file: tilde(r.file),
      state: r.state,
      ...(r.note ? { note: r.note } : {}),
    }));
    for (const r of st) {
      agents.rows.push({
        mark: r.state === "current" ? "ok" : r.state === "missing" && !cfg.harnesses[a.name] ? "info" : "warn",
        label: a.name,
        value: `${HOOK_WORD[r.state]} · ${tilde(r.file)}`,
      });
      // Hooks the agent itself won't run are not mended by writing them again: its own
      // setting has to change, and the note says which.
      if (r.state === "inactive")
        todo.push({
          order: 2,
          say: `${a.name} has its hooks and won't run them, so its sessions aren't reported: ${r.note ?? "its own settings turn hooks off"}.`,
        });
      else if (r.state === "missing" ? cfg.harnesses[a.name] : r.state !== "current") rehook.push(a.name);
    }
    for (const r of st)
      if (r.state === "inactive")
        warnings.push(`${a.name}: hooks are written but the harness will not run them — ${r.note ?? ""}`);
    for (const r of st)
      if (r.state === "stale") {
        // The same file read against the other hook set: stale only because a sink crossed
        // tier 0 since the hooks were written, not because a path moved.
        const otherSet =
          a.installed(hc, process.env, { lean: !lean }).find((x) => x.file === r.file)?.state === "current";
        warnings.push(
          otherSet
            ? `${a.name}: the hooks in ${tilde(r.file)} are the ${lean ? "full" : "lean"} set, but ${lean ? "no sink is above tier 0 now" : "a sink is above tier 0 now"}; run \`sessionpipe install\` again.`
            : `${a.name}: the hook in ${tilde(r.file)} points at an old node or script path; run \`sessionpipe install\` again.`,
        );
      }
    for (const r of st)
      if (r.state === "misplaced")
        warnings.push(
          `${a.name}: the notify line in ${tilde(r.file)} sits inside a [table], where Codex never reads it; run \`sessionpipe install\` again.`,
        );
  }
  // An agent that was hooked here and is no longer found (uninstalled, or its folder moved).
  for (const name of Object.keys(cfg.harnesses))
    if (!ADAPTERS.some((a) => a.name === name && a.detect()))
      agents.rows.push({
        mark: "info",
        label: name,
        value: "was hooked here, and is no longer found on this computer",
      });
  if (!agents.rows.length)
    agents.rows.push({ mark: "info", label: "none", value: "no coding agent was found on this computer" });
  if (rehook.length) {
    const names = [...new Set(rehook)];
    todo.push({
      order: 2,
      say: `The hooks for ${names.join(", ")} are missing or out of date, so not every session is reported. Write them again:`,
      run: "sessionpipe install",
    });
  }

  // --- where it reports ----------------------------------------------------------------
  const sinkFilters = compileSinkPolicies(cfg.sinks);
  for (let i = 0; i < cfg.sinks.length; i++) {
    const s = cfg.sinks[i] as SinkConfig;
    const filter = sinkFilters[i] as SinkFolderFilter;
    const hdrNames = sinkHeaderNames(s);
    const otlpEp = parseOtlpUrl(s.url);
    (report.sinks as unknown[]).push({
      name: s.name,
      url: redactUrl(s.url),
      tier: s.tier,
      max_tier: s.max_tier ?? null,
      pii: !!s.pii,
      tools: toolsMode(s),
      control: !!s.control,
      paused: s.paused ?? null,
      token: s.token_in ? `in ${s.token_in}` : s.token ? "inline" : null,
      ...(hdrNames.length ? { headers: hdrNames } : {}),
      ...(Array.isArray(s.exclude_folders) && s.exclude_folders.length
        ? { exclude_folders: [...s.exclude_folders] }
        : {}),
      ...(filter.kind === "invalid" ? { exclude_folders_error: filter.reason } : {}),
    });
    if (otlpEp?.isCleartext && !isLoopbackHost(otlpEp.hostname))
      warnings.push(
        `sink ${s.name}: sends OTLP data over unencrypted http:// to ${otlpEp.host}; use otlp:https:// for remote collectors`,
      );
    const pending = pendingFor(s, filter);
    // A key this shell can't read (a keychain, over ssh) is the service's to send with.
    const locked = sinkHasSecrets(s) && !sinkWithSecrets(s) ? " · its key can't be read from this shell" : "";
    const excludedCount =
      filter.kind === "exclude"
        ? `${(s.exclude_folders as string[]).length} folder${(s.exclude_folders as string[]).length === 1 ? "" : "s"} excluded`
        : "";
    const excluded = excludedCount ? ` · ${excludedCount}` : "";
    const tier = `tier ${Math.min(s.tier, s.max_tier ?? 3)}${locked}`;
    if (filter.kind === "invalid") {
      warnings.push(`sink ${s.name}: invalid exclude_folders (${filter.reason}); delivery held`);
      reports.rows.push({
        mark: "bad",
        label: s.name,
        value: `${tier} · INVALID exclude_folders (${filter.reason})`,
      });
    } else {
      reports.rows.push(
        s.paused
          ? { mark: "bad", label: s.name, value: `${tier} · stopped: ${s.paused}${excluded}` }
          : {
              mark: "ok",
              label: s.name,
              value: `${tier} · ${pending ? `${pending} session${pending === 1 ? "" : "s"} waiting to be sent` : "up to date"}${excluded}`,
              ...(excludedCount ? { brief: `${s.name} (${excludedCount})` } : {}),
            },
      );
    }
    if (s.paused)
      todo.push({
        order: 3,
        say: `${s.name} stopped taking events (${s.paused}); they wait on this computer. See what it answers now:`,
        run: `sessionpipe sink test ${shq(s.name)}`,
      });
  }
  if (!cfg.sinks.length)
    reports.rows.push({ mark: "info", label: "nowhere", value: "events stay on this computer until you add a sink" });
  const jobs = waitingJobs();
  if (jobs.count)
    reports.rows.push({
      mark: "info",
      label: "still to handle",
      value: `${jobs.count}${jobs.over ? " or more" : ""} hook event${jobs.count === 1 ? "" : "s"} waiting on this computer`,
    });

  // --- who can message it, and whether that is live --------------------------------------
  // Every receiver this computer is paired with, and any the service still asks that
  // control.json no longer lists (it reads the file again within seconds).
  const paired = control?.receivers ?? [];
  const asked = health?.receivers ?? [];
  for (const url of new Set([...paired.map((r) => r.url), ...asked.map((r) => r.url)])) {
    const r = { url, keys: paired.find((x) => x.url === url)?.keys ?? [] };
    const p = asked.find((x) => x.url === url);
    const label = hostOf(r.url);
    const trusted = `${r.keys.length} key${r.keys.length === 1 ? "" : "s"} trusted`;
    if (!p) {
      messages.rows.push({
        mark: live ? "info" : "bad",
        label,
        value: live
          ? `the background service is taking it up · ${trusted}`
          : "not live: the background service isn't running",
      });
      continue;
    }
    // A normal long-poll takes 25 s (35 s deadline). Allow one minute at startup
    // and between responses, but report a stopped/backing-off loop immediately.
    if (isLive(p)) {
      messages.rows.push({
        mark: "ok",
        label,
        value: `live · ${p.last_poll === null ? "just connected" : `heard ${heardAgo(p.last_poll_age_ms as number)}`} · ${trusted}`,
      });
      continue;
    }
    const age =
      p.last_poll_age_ms === null
        ? "never polled"
        : `not polled for ${Math.floor(p.last_poll_age_ms / 60_000)} minutes`;
    warnings.push(
      `${r.url}: the daemon has ${age}: ${p.last_error ?? (p.polling ? "no successful poll response" : "polling stopped")}`,
    );
    const forSpan = p.last_poll_age_ms === null ? "" : ` for ${span(p.last_poll_age_ms)}`;
    const err = p.last_error ?? "";
    if (/\(401\)/.test(err)) {
      messages.rows.push({ mark: "bad", label, value: "not live: it no longer knows this computer" });
      todo.push({
        order: 3,
        say: `${label} no longer knows this computer, so its messages can't arrive. Pair with it again:`,
        run: `sessionpipe control pair ${shq(r.url)}`,
      });
    } else if (err.startsWith("can't read this machine's token")) {
      messages.rows.push({
        mark: "bad",
        label,
        value: `not live${forSpan}: the background service can't read this computer's key`,
      });
      todo.push({
        order: 3,
        say: `The background service can't read this computer's key for ${label}: the keychain it is in is locked, or nobody is logged in at this computer's screen. Log in there once, or keep the keys in a file it can always read:`,
        run: "sessionpipe secrets move file",
      });
    } else {
      messages.rows.push({
        mark: "bad",
        label,
        value: `not live${forSpan}: ${err || "no answer"}`,
      });
      todo.push({
        order: 6,
        say: `${label} hasn't answered${forSpan}. Messages wait there, and the background service keeps trying: nothing to type unless it stays this way.`,
      });
    }
  }
  if (control?.receivers.length)
    messages.rows.push({
      mark: "info",
      label: "sessions you message",
      value: `run in ${control.mode} mode, in ${control.folders.length} folder${control.folders.length === 1 ? "" : "s"}`,
    });
  else messages.rows.push({ mark: "info", label: "nobody", value: "this computer takes no messages" });

  // --- updates ---------------------------------------------------------------------------
  updates.rows.push(
    upd.auto
      ? {
          mark: "ok",
          label: "automatic",
          value: upd.last_check
            ? upd.last_error
              ? `the check ${ago(upd.last_check, now)} failed: ${upd.last_error}`
              : `checked ${ago(upd.last_check, now)}: ${upd.latest ?? "?"} is the newest`
            : "once a day; not checked yet",
        }
      : // Why is a --json value too and keeps its old words there; a person reads this page's.
        { mark: "info", label: "by hand", value: `${upd.off}`.replace("the control daemon", "the background service") },
  );
  if (upd.pending)
    updates.rows.push({
      mark: "info",
      label: "waiting",
      value: `${upd.pending} is installed once the background service is idle`,
    });
  if (upd.failed) {
    updates.rows.push({
      mark: "warn",
      label: "failed",
      value: `installing ${upd.failed.version} ${ago(upd.failed.at, now)}: ${upd.failed.error}`,
    });
    todo.push({
      order: 1,
      say: `The background service couldn't install sessionpipe ${upd.failed.version} by itself. Do it now:`,
      run: "sessionpipe update",
    });
  } else if (upd.updated)
    updates.rows.push({
      mark: "info",
      label: "last update",
      value: `${upd.updated.from} → ${upd.updated.to}, ${ago(upd.updated.at, now)}`,
    });

  if (w && w.p50 > 150) {
    warnings.push(
      `the harness waits ${w.p50} ms per hook (p50, target < 150): that is Node's own startup on this machine. A lean install (no sink above tier 0) hooks fewer events.`,
    );
    todo.push({
      order: 6,
      say: `Each hook takes ${w.p50} ms, which is Node starting up on this computer; agents wait that long many times a turn. With no sink above tier 0, fewer events are hooked.`,
    });
  }
  return { report, groups: [computer, agents, reports, messages, accounts, updates], todo };
}

/** The triggers in one row: on or off, how many rules, how many paused (by the person or by this
 *  computer); nothing at all until there is a rules file. */
function triggersRow(rules: RulesRead): { row: Row; report: Record<string, unknown>; todo?: Todo } | null {
  if (rules.state === "none") return null;
  if (rules.state === "refused")
    return {
      row: { mark: "warn", label: "triggers", value: `off: the rules file can't be read (${rules.problems[0]})` },
      report: { on: false, readable: false },
      todo: {
        order: 5,
        say: "The trigger rules file can't be read, so no rule runs. Fix it, or move it away and add the rules again. `sessionpipe trigger list` says what is wrong:",
        run: "sessionpipe trigger list",
      },
    };
  const machinePaused = readRecord(process.env).rules;
  const n = rules.file.rules.length;
  const paused = rules.file.rules.filter((r) => r.paused || machinePaused[r.name]?.paused).length;
  const count = `${n} rule${n === 1 ? "" : "s"}${paused ? `, ${paused} paused` : ""}`;
  return {
    row: rules.file.on
      ? { mark: "ok", label: "triggers", value: `on · ${count}`, brief: `triggers on (${count})` }
      : { mark: "info", label: "triggers", value: `off · ${count} · \`sessionpipe triggers on\` turns them on` },
    report: { on: rules.file.on, readable: true, rules: n, paused },
  };
}

/** As far as doctor counts the jobs folder: past this it says "or more", and stays quick. */
const WAITING_MAX = 1000;

/** Hook events written down and not yet handled by a worker, counted up to WAITING_MAX
 *  names of the folder (run.ts jobNames: a folder is never listed whole). */
function waitingJobs(): { count: number; over: boolean } {
  const names = jobNames(state, WAITING_MAX + 1);
  return {
    count: names.slice(0, WAITING_MAX).filter((n) => n.endsWith(".json")).length,
    over: names.length > WAITING_MAX,
  };
}

/** What is wrong with the hooks' own copy, in a few words. */
function hookTrouble(l: ReturnType<typeof launcherState>): string {
  if (!l.present) return "have no launcher to run";
  if (l.version && l.version !== VERSION) return `run sessionpipe ${l.version}, and this command is ${VERSION}`;
  if (!l.nodeOk) return `name a node that is gone (${l.node ?? "?"})`;
  return "are missing a file";
}

async function statusReport(): Promise<Record<string, unknown>> {
  const cfg = readConfig();
  const hc = hookCommand();
  const harnesses: Record<string, { file: string; state: string; note?: string }[]> = {};
  const sinks = [];
  for (const a of ADAPTERS) {
    if (!a.detect() && !cfg.harnesses[a.name]) continue;
    const installed = a.installed(hc, process.env, { lean: isLean(cfg) });
    harnesses[a.name] = installed.map((r) => ({
      file: tilde(r.file),
      state: r.state,
      ...(r.note ? { note: r.note } : {}),
    }));
  }
  const statusFilters = compileSinkPolicies(cfg.sinks);
  for (let i = 0; i < cfg.sinks.length; i++) {
    const s = cfg.sinks[i] as SinkConfig;
    const filter = statusFilters[i] as SinkFolderFilter;
    const hdrNames = sinkHeaderNames(s);
    sinks.push({
      name: s.name,
      url: redactUrl(s.url),
      tier: s.tier,
      max_tier: s.max_tier ?? null,
      pii: !!s.pii,
      tools: toolsMode(s),
      control: !!s.control,
      paused: s.paused ?? null,
      pending_sessions: pendingFor(s, filter),
      ...(hdrNames.length ? { headers: hdrNames } : {}),
      ...(Array.isArray(s.exclude_folders) && s.exclude_folders.length
        ? { exclude_folders: [...s.exclude_folders] }
        : {}),
      ...(filter.kind === "invalid" ? { exclude_folders_error: filter.reason } : {}),
    });
  }
  const control = controlHealth(await serviceStatus());
  // The account pool, from its file alone (`sessionpipe pool` asks the daemon for the rest).
  const poolCfg = readPool();
  const pool =
    poolCfg.on || poolCfg.accounts.length
      ? { on: poolCfg.on, port: poolCfg.port, accounts: poolCfg.accounts.length }
      : null;
  return {
    version: VERSION,
    machine: machineName(cfg, os.hostname()),
    state,
    config: configFile(),
    harnesses,
    sinks,
    timing: timing(),
    control,
    pool,
    update: updateState(cfg),
    jobs: waitingJobs().count,
  };
}

async function status(): Promise<void> {
  if (!has("--json")) {
    const c = await checkup(false);
    say(verdict(ui, inOrder(c.todo).length));
    say("");
    for (const l of brief(ui, c.groups)) say(l);
    say("");
    for (const l of fold(
      ui,
      "  ",
      c.todo.length ? "`sessionpipe doctor` says what to do about it." : "`sessionpipe doctor` looks closer.",
    ))
      say(commands(ui, l));
    return;
  }
  out(JSON.stringify(await statusReport(), null, 2));
}

/** Spawn the hook the way a harness does and time the whole process (issue #12:
 *  the in-process clock misses Node's startup, ~200 ms on an older Intel Mac). */
function hookWall(runs = 8): { n: number; p50: number; p95: number } | null {
  const hook = path.join(distDir, "hook.js");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sessionpipe-doctor-"));
  const env = {
    ...process.env,
    SESSIONPIPE_STATE: tmp,
    SESSIONPIPE_CONFIG: path.join(tmp, "config.json"),
    SESSIONPIPE_NO_WORKER: "1",
  };
  const input = JSON.stringify({
    session_id: "doctor",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    cwd: process.cwd(),
  });
  const times: number[] = [];
  try {
    for (let i = 0; i < runs; i++) {
      const t0 = process.hrtime.bigint();
      const r = spawnSync(process.execPath, [hook, "claude-code", "PostToolUse"], { input, env, encoding: "utf8" });
      if (r.status !== 0) return null;
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
  } catch {
    return null;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  times.sort((a, b) => a - b);
  // `?? 0` satisfies noUncheckedIndexedAccess: the index is clamped to the last of `runs` entries.
  const q = (p: number) =>
    Math.round(/* v8 ignore next */ times[Math.min(times.length - 1, Math.floor(p * times.length))] ?? 0);
  return { n: times.length, p50: q(0.5), p95: q(0.95) };
}

function timing(): { n: number; p50: number; p95: number } | null {
  try {
    const lines = readFileSync(path.join(state, "timing.jsonl"), "utf8").trim().split("\n").slice(-100);
    const ms = lines
      .map((l) => (JSON.parse(l) as { ms: number }).ms)
      .filter((x) => x >= 0)
      .sort((a, b) => a - b);
    if (!ms.length) return null;
    // `?? 0` satisfies noUncheckedIndexedAccess: the index is clamped to the last of a non-empty list.
    const q = (p: number) =>
      Math.round(/* v8 ignore next */ ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] ?? 0);
    return { n: ms.length, p50: q(0.5), p95: q(0.95) };
  } catch {
    return null;
  }
}

async function doctor(): Promise<void> {
  const c = await checkup(true);
  // For a program: it exits 0 whatever was found, as it always has. What was found is
  // in `warnings`.
  if (has("--json")) return out(JSON.stringify(c.report, null, 2));
  for (const l of page(ui, c)) say(l);
  if (c.todo.length) {
    say("");
    out("  If `sessionpipe` itself stops working, this repairs it from scratch: `npx -y sessionpipe@latest reinstall`");
  }
  // The exit code says whether there is a command for the person to run. A finding with
  // nothing to type (a slow hook, a receiver that hasn't answered yet, a disk that was
  // full) is on the page and counted in the verdict, and leaves the code alone: it
  // comes and goes with this computer's load and the network, and a script that reads
  // the code must not fail on that.
  if (c.todo.some((t) => t.run)) process.exitCode = 1;
}

/** Follow the local outbox: one event per line, filtered to a tier. The zero-server demo. */
async function tail(): Promise<void> {
  const tier: Tier = tierArg(args, 1);
  const onlySession = flag("--session");
  const onlyHarness = flag("--harness");
  const outbox = new Outbox(state);
  const offsets = new Map<string, number>();
  const fmt = (e: Event): string => {
    const t = e.time.slice(11, 19);
    const d = e.data as Record<string, unknown>;
    let detail = "";
    switch (e.type) {
      case "session.started":
        detail = `source=${d.source}  ${e.session.cwd ?? ""} ${e.session.branch ?? ""}`;
        break;
      case "turn.started":
        detail = [
          d.submitted_by !== undefined ? `submitted_by=${d.submitted_by}` : "",
          d.injected ? "injected" : "",
          d.prompt_chars !== undefined ? `prompt_chars=${d.prompt_chars}` : "",
        ]
          .filter(Boolean)
          .join(" ");
        break;
      case "tool.started":
        detail = String(d.tool ?? "");
        break;
      case "tool.ended":
        detail = `${d.tool} ${d.ok ? "ok" : "error"}${d.ms !== undefined ? ` ${d.ms}ms` : ""}`;
        break;
      case "attention.needed":
        detail = `${d.kind}${d.tool ? ` ${d.tool}` : ""}${d.message ? ` "${String(d.message).slice(0, 60)}"` : ""}`;
        break;
      case "turn.ended":
        detail = String(d.reason ?? "");
        break;
      case "session.ended":
        detail = `reason=${d.reason}`;
        break;
      case "turn.transcript":
        detail = `#${d.turn} "${String(d.user).slice(0, 50).replace(/\s+/g, " ")}"`;
        break;
      case "turn.progress":
        detail = `#${d.turn} ${String(d.assistant ?? "").length} chars so far`;
        break;
      case "session.backfill":
        detail = `${e.session.title ?? ""}`;
        break;
      default:
        detail = JSON.stringify(d).slice(0, 80);
    }
    return `${t} ${e.harness.name.padEnd(11)} ${e.session.id.slice(0, 4)}…  ${e.type.padEnd(17)} ${detail}`;
  };
  out(`sessionpipe tail · tier ${tier} · ${tilde(path.join(state, "outbox"))} (Ctrl-C to stop)`);
  // Start at the end of each file unless --all.
  for (const ref of outbox.sessions()) {
    try {
      offsets.set(`${ref.harness}/${ref.session}`, has("--all") ? 0 : statSync(outbox.file(ref)).size);
    } catch {}
  }
  for (;;) {
    for (const ref of outbox.sessions()) {
      if (onlyHarness && ref.harness !== onlyHarness) continue;
      if (onlySession && !ref.session.startsWith(onlySession)) continue;
      const k = `${ref.harness}/${ref.session}`;
      const from = offsets.get(k) ?? 0;
      const { events, offset } = outbox.read(ref, from, 200);
      offsets.set(k, offset);
      for (const e of events) {
        const f = filterEvent(e, tier, false);
        if (f) out(has("--json") ? JSON.stringify(f) : fmt(f));
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function workerFromArgv(): Promise<void> {
  const f = args[1];
  if (!f) return;
  const job = JSON.parse(readFileSync(f, "utf8"));
  try {
    unlinkSync(f);
  } catch {}
  await runJob(job);
}

/** Whether the daemon updates this copy by itself, and what it last found. */
function updateState(cfg: Config) {
  return updateSummary({
    // The shell's own SESSIONPIPE_NO_UPDATE_CHECK says nothing about the daemon's
    // environment; the daemon records that one itself.
    off: autoUpdateOff({ env: {}, config: cfg, distDir }),
    paired: pairedCount() > 0,
    rec: readUpdate(updateFile()),
  });
}

const SIGN = { ok: "✓", warn: "!", bad: "✗", info: "·", same: "=" } as const;

/** `sessionpipe update`: leave this whole computer current, in one step (current.ts): the
 *  copy typed, the copy the background service runs and the hooks all on the newest
 *  release, the service running it and hearing from its receivers. `update off|on`
 *  switches the service's own daily update (config.json `update_check`; it reads that
 *  every ten minutes). With SESSIONPIPE_NO_UPDATE_CHECK set it changes nothing and says
 *  so. Exit 0: everything is current (a receiver that hasn't answered the service is
 *  said in the last line, in yellow, and is still 0). 3: the service finishes by itself
 *  when what it holds is done. 1: what is wrong is said, with the one command to run
 *  next. */
async function update(): Promise<void> {
  const sub = args[1];
  if (sub === "off" || sub === "on") {
    if (
      !(await updateConfig((c) => {
        c.update_check = sub === "on";
      }))
    )
      return;
    return out(
      sub === "off"
        ? "  ✓ The background service no longer checks npm or updates by itself. `sessionpipe update` still updates this computer; `sessionpipe update on` undoes this."
        : "  ✓ The background service checks npm once a day and updates this computer by itself.",
    );
  }
  // `update OFF` or `update of` is someone switching updates off: never install for them.
  if (sub !== undefined) {
    process.exitCode = 2;
    return out("usage: sessionpipe update [off|on]");
  }
  // Updating is switched off for whoever set this: nothing is asked, installed, written
  // or restarted, as before 0.15. One line says so, and how to update once all the same.
  if (process.env.SESSIONPIPE_NO_UPDATE_CHECK)
    return out(
      `  Updating is off, because SESSIONPIPE_NO_UPDATE_CHECK is set: nothing was changed. To update once without it: \`${
        process.platform === "win32"
          ? 'cmd /c "set SESSIONPIPE_NO_UPDATE_CHECK=&& sessionpipe update"'
          : "env -u SESSIONPIPE_NO_UPDATE_CHECK sessionpipe update"
      }\``,
    );
  // From the npx cache there is nothing to update in place: the persistent copy is
  // installed (or found) and takes over, as for `install` and `connect`.
  if (viaNpx(distDir)) return rerunGlobally(args, out);
  const r = await bringCurrent(onCopy({ version: VERSION, dist: distDir }));
  if (r.state === "failed") throw new Refusal(r.error, r.next, true);
  // Green only when nothing is left to say: the service finishing by itself, and a
  // receiver that hasn't answered it, are yellow. The second is still exit 0: this
  // computer is up to date, and a receiver that is down is not this command's failure.
  const waiting = r.state === "waiting";
  const warn = r.state === "current" ? r.warn : undefined;
  lastLine(warn ? `${r.said} ${warn}` : r.said, waiting || !!warn);
  if (waiting) process.exitCode = 3;
}

/** npm's newest release, with why in plain words where it can't be asked. */
async function newest(): Promise<string> {
  try {
    return await latestVersion();
  } catch (e) {
    // fetch says only "fetch failed"; why is in its cause (ENOTFOUND, ECONNREFUSED).
    const cause = (e as { cause?: { code?: string; message?: string; errors?: { code?: string }[] } }).cause;
    const why = cause?.code ?? cause?.errors?.[0]?.code ?? cause?.message ?? (e as Error).message;
    throw new Error(`${hostOf(registryLatest())} can't be reached (${why})`);
  }
}

/** Something on this computer needs the background service: a receiver, the pool, asking, or
 *  the person's trigger rules (CONTROL.md §14). */
function serviceWanted(): boolean {
  const control = readControl();
  return !!control?.receivers.length || readPool().on || control?.ask === true || !!rulesOf(readRules())?.on;
}

/** What `update` and `reinstall` hand `bringCurrent` for the copy in one dist folder: this
 *  command's own for an update, the fresh one for a reinstall. */
function onCopy(o: { version: string; dist: string }): CurrentDeps {
  const harnesses = enabledHarnesses(readConfig().harnesses);
  const prefix = globalPrefix(o.dist);
  const brew = homebrewFormula(o.dist);
  const standalone = standaloneRoot(o.dist);
  const node = stableNode(process.execPath);
  const cli = cliPath(o.dist);
  const sock = socketPath(state);
  return {
    version: o.version,
    distDir: o.dist,
    node,
    cli,
    prefix,
    brew,
    standalone,
    unwritable: standalone ? standaloneUnwritable(standalone) : prefix ? unwritable(prefix) : null,
    platform: process.platform,
    latest: newest,
    install: (v, others) => installEverywhere(v, { node: process.execPath, distDir: o.dist, others, harnesses }),
    rearm: () => rearmHooks({ node: process.execPath, distDir: o.dist, harnesses }),
    hooks: () => (usesLauncher() ? launcherState(VERSION).version : null),
    harnesses,
    wanted: serviceWanted(),
    status: serviceStatus,
    health: () => askHealth(sock, 5000),
    restart: async () => (await ask(sock, { op: "restart" }, 2000))?.op === "ok",
    look: () => serviceLook(),
    apart: noService(),
    place: () => placeService({ node, cli }),
    quiesce: async () => {
      const said = (await ask(sock, { op: "quiesce" }, 2000))?.op;
      return said === "ok" ? true : said === "none" ? false : null;
    },
    seed: (sessions) => writeTurnsSeed(controlState(), sessions),
    versionAt,
    globalPrefix,
    same: samePath,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: () => Date.now(),
    say: (step) => out(`  ${SIGN[step.mark]} ${step.text}`),
  };
}

/** The last line of a command that changed this computer: green when nothing is left to
 *  say, yellow when something is. */
function lastLine(said: string, yellow: boolean): void {
  say("");
  closing(said, yellow);
}

/** A sentence that says how a command ended, under its mark: green, or yellow for what a
 *  person should still look at. */
function closing(said: string, yellow: boolean): void {
  for (const l of fold(ui, `${plain(mark(ui, yellow ? "warn" : "ok"))} `, said))
    say(tint(ui, yellow ? "yellow" : "green", tint(ui, "bold", l)));
}

/** What is wrong with the hooks' own files (launcher.ts `launcherState`), without its
 *  advice to run another command: `reinstall` says it on the screen of the command that
 *  is about to put it right. */
const finding = (problem: string): string => problem.split(/; run `|\. `sessionpipe install`/)[0] as string;

/** A daemon's own word on who started it: someone by hand (true), a service manager or
 *  a supervisor (false); null where it doesn't say (one from before 0.15) or doesn't
 *  answer in time. */
async function byHand(): Promise<boolean | null> {
  const copy = (await askHealth(socketPath(state), 5000))?.copy;
  return copy ? copy.via === null : null;
}

/** What `--version` prints when a copy's cli.js is run by this node; null when it prints
 *  no version (it is broken, or is not there). */
function versionRun(cli: string): string | null {
  const r = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8", timeout: 20_000 });
  const v = (r.stdout ?? "").trim();
  return r.status === 0 && /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(v) ? v : null;
}

/** A path as a person reads it, with nothing in it a terminal acts on: a folder's name
 *  is a word from the disk. */
const shown = (p: string): string => {
  // The look spells a folder by where it really is: a home that is a link reads `~` too.
  const real = spelled(os.homedir());
  return clean(tilde(p === real || p.startsWith(`${real}${path.sep}`) ? `${os.homedir()}${p.slice(real.length)}` : p));
};

/** npm's global prefix as the person's own npmrc sets it (`prefix=…`); null where it sets
 *  none. `doctor` reads it rather than start npm for it. */
function npmrcPrefix(): string | null {
  let text: string;
  try {
    text = readFileSync(process.env.npm_config_userconfig || path.join(os.homedir(), ".npmrc"), "utf8");
  } catch {
    return null;
  }
  // Line by line, and no line longer than a folder's name can be: a `prefix=` with
  // nothing after it names no folder.
  let said: string | undefined;
  for (const line of text.split("\n")) {
    if (line.length > 4096) continue;
    const m = /^\s*prefix\s*=\s*(\S.*)$/.exec(line.trimEnd());
    if (m) {
      said = (m[1] as string).replace(/^(["'])(.*)\1$/, "$2");
      break;
    }
  }
  if (!said) return null;
  // npm's own two ways to say the home folder.
  return said.replace(/^~(?=$|[\\/])/, os.homedir()).replace(/\$\{HOME\}/g, os.homedir());
}

/** The look `reinstall` and `doctor` take at every copy of sessionpipe on this computer
 *  (reinstall/find.ts). It reads, and runs nothing it finds: `runs` is how the one copy
 *  that typing starts may be asked for its version, and only `reinstall` hands it in.
 *  `service`: what is known of the service, where it was looked at (doctor looks only
 *  when something here needs the service). */
function copies(o: {
  npmPrefix: string | null;
  runs?: (cli: string) => string | null;
  service: ReturnType<typeof serviceSeen>;
}): Inventory {
  return look({
    env: process.env,
    home: os.homedir(),
    reach: reach(),
    execPath: process.execPath,
    distDir,
    started: process.argv[1] ?? "",
    npmPrefix: o.npmPrefix,
    serviceCli: (o.service?.installed && o.service.argv?.[1]) || null,
    hooksVersion: launcherState(VERSION).version,
    ...(o.runs ? { runs: o.runs } : {}),
    tilde: shown,
  });
}

/** `sessionpipe reinstall [--dry-run] [--yes]`: the repair. Whatever state this computer's
 *  sessionpipe is in (several copies, several versions, a copy that was cut off half-way,
 *  hooks or a service that name what is gone), it leaves one clean copy of the newest
 *  release, in use everywhere, and removes the rest; pairings and settings are never
 *  touched. It looks (reinstall/find.ts), decides (plan.ts), shows what it found and what
 *  will happen, asks once at a terminal, and carries the plan out (run.ts). It does the
 *  whole job in this process, whichever copy that is: `npx -y sessionpipe@latest
 *  reinstall` is the way in when the installed command is the thing that is broken.
 *  Exit 0: one copy (or nothing to repair). 3: the background service finishes by itself.
 *  1: it stopped, with the one command to run next. 2: a wrong argument. */
async function reinstall(): Promise<void> {
  if (args.slice(1).some((a) => !["--dry-run", "--yes", "-y"].includes(a))) {
    process.exitCode = 2;
    return out("usage: sessionpipe reinstall [--dry-run] [--yes]");
  }
  // It removes folders, and on Windows that has never run: one folder has many names
  // there (case, short names, drive letters). Until it has, it does nothing there.
  if (process.platform === "win32")
    throw new Refusal(
      "`sessionpipe reinstall` does not run on Windows yet: it removes folders, and that is not proven there. Nothing was changed. This brings this computer up to date",
      "sessionpipe update",
      true,
    );
  // What says whether this computer needs the service and which agents are hooked must
  // be readable before anything is decided from it.
  assertConfigWritable();
  if (existsSync(controlFile()) && !readControl())
    throw new Refusal(
      `${tilde(controlFile())} can't be read, and it says whether this computer needs the background service. Nothing was changed`,
      "sessionpipe doctor",
      true,
    );
  const node = process.execPath;
  const cfg = readConfig();
  const harnesses = enabledHarnesses(cfg.harnesses);
  // A service file is read even where its manager can't be asked (a `su -` shell): the
  // copy it names is in use. But the service can't be moved from such a shell, and a
  // repair that leaves it on a copy it then removes is none.
  const seen = serviceSeen();
  if (seen?.installed && !seen.manager)
    throw new Refusal(
      `the background service's file is there (${shown(seen.file as string)}), and ${
        process.platform === "darwin" ? "launchd" : "systemd"
      } can't be asked from this shell (a \`su\` or \`sudo -u\` shell, or no session of yours on this computer), so the service could not be moved. Nothing was changed. Run \`sessionpipe reinstall\` from a terminal in your own session on this computer. Where there is none to open, the service can't run here at all: remove that file, then run it again. This says whether a shell reaches it`,
      // Not this command again: from the same shell it would say the same.
      process.platform === "darwin" ? "launchctl print gui/$(id -u)" : "systemctl --user status",
      true,
    );
  const service = seen?.manager ? seen : null;
  const asked = await execCapture([...npmArgv(node), "prefix", "-g"], { env: process.env, timeoutMs: 20_000 });
  const npmPrefix = asked.code === 0 ? asked.stdout.trim() || null : null;
  const inv = copies({ npmPrefix, runs: versionRun, service });
  const launcher = launcherState(VERSION);
  const hc = hookCommand();
  const hooked = ADAPTERS.filter((a) => harnesses.includes(a.name));
  const live = await serviceStatus();
  const away = elsewhere();
  let latest: Facts["latest"];
  try {
    latest = { version: await newest() };
  } catch (e) {
    latest = { error: (e as Error).message };
  }
  // A sentence that comes from somewhere else (the launcher's own look, `update`'s steps,
  // npm, a refusal) names whole paths: a folder under the home is `~/…` where it starts
  // a word, before the line is folded. Inside the quotes of a command it stays whole (a
  // shell leaves `~` in quotes as it is), and so does a longer path that only has the
  // home's in it.
  const tilded = (s: string, under: string): string =>
    s.split(under).reduce((done, rest) => `${done}${/(?:^|[\s(])$/.test(done) ? `~${path.sep}` : under}${rest}`);
  // The home by its own name and by where it really is (the look's spelling).
  const short = (s: string): string =>
    clean([...new Set([os.homedir(), spelled(os.homedir())])].reduce((t, h) => tilded(t, `${h}${path.sep}`), s));
  const facts: Facts = {
    latest,
    npm: asked.code === 0,
    harnesses,
    hooks: {
      version: launcher.version,
      wrong: [
        // Another release having written them is no fault of theirs: the table says which.
        // Where no agent is hooked there are no hooks to be wrong.
        ...(harnesses.length ? launcher.problems : [])
          .filter((p) => !p.startsWith("the hooks run sessionpipe "))
          .map((p) => short(finding(p))),
        ...hooked.flatMap((a) =>
          a
            .installed(hc, process.env, { lean: isLean(cfg) })
            .filter((r) => r.state !== "current")
            .map((r) => `${a.name}: ${HOOK_WORD[r.state]} (${shown(r.file)})`),
        ),
      ],
    },
    hookFiles: [launcher.file, ...hooked.flatMap((a) => a.configFiles())],
    wanted: serviceWanted(),
    service: service?.installed
      ? {
          file: service.file as string,
          loaded: service.loaded,
          pid: service.pid,
          node: service.argv?.[0] ?? null,
          nodeOk: !!service.argv?.[0] && existsSync(service.argv[0]),
          cliOk: !!service.argv?.[1] && existsSync(service.argv[1]),
        }
      : null,
    staleSocket: !live && existsSync(socketPath(state)),
    daemon: live ? { pid: live.pid, version: live.version, byHand: await byHand() } : null,
    apart: away
      ? {
          said: `This sessionpipe keeps its files in ${shown(away.now)}, not in this computer's usual place (${shown(away.usual)})`,
          // Without what moved them: every variable that does and is set, so the line
          // can't bring the same refusal back; and the label, which names the service of
          // the sessionpipe that keeps its files there, not this computer's usual one.
          line: `env ${APART.filter((v) => process.env[v] !== undefined)
            .map((v) => `-u ${v}`)
            .join(" ")} sessionpipe reinstall`,
        }
      : null,
  };
  // The plan and the page say a path in a sentence as a person reads it (`~/…`); what a
  // step touches and a command to paste keep the whole path.
  const p = plan(inv, facts, shown);
  // A look that may reach nothing found nothing: "no copy" is not said of a computer
  // that was not looked at, only why (the plan's refusal).
  if (inv.reach !== null) for (const l of found(ui, inv, facts, shown)) say(l);
  if (p.refuse) throw new Refusal(p.refuse.error, p.refuse.next, true);
  // What works is said first, in green; then what is left to say, a yellow line each.
  const ending = (works: string, more: string[]): void => {
    lastLine(works, false);
    for (const m of more) closing(m, true);
  };
  if (p.nothing) {
    const left = leftAlone(ui, p.left);
    for (const l of left.length ? ["", ...left] : []) say(l);
    return ending(p.nothing, p.notes);
  }
  say("");
  for (const l of planned(ui, p)) say(l);
  say("");
  if (has("--dry-run")) return out("Dry run: nothing was changed. `sessionpipe reinstall` does it.");
  if (!has("--yes") && !has("-y")) {
    // It removes folders, so it asks once, where there is someone to ask.
    if (!ui.tty || !process.stdin.isTTY)
      throw new Refusal(
        "nothing was changed: this is not a terminal, and it asks before it removes anything",
        "sessionpipe reinstall --yes",
        true,
      );
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    // Enter is yes: the command was typed to do this, the screen above is all of it, and
    // npm can put back anything it removes.
    const a = (await rl.question("Go ahead? [Y/n] ").finally(() => rl.close())).trim().toLowerCase();
    if (a !== "" && a !== "y" && a !== "yes") return out("  Nothing was changed.");
    say("");
  }
  const home = p.home?.prefix ?? null;
  const slot = home ? slotIn(home) : (p.managed as NonNullable<typeof p.managed>).dir;
  const dist = path.join(slot, "dist");
  const sock = socketPath(state);
  // The copy in the home is never removed, by whatever name it is asked for.
  // And the folders this run has npm install into are its own to remove again.
  const made: string[] = [];
  const proving = { reach: inv.reach, prefixes: inv.prefixes, npx: inv.npx, keep: [slot], made };
  // Does npm's link at this path lead to this package folder? No link there is a no.
  const leads = (file: string, to: string): boolean => {
    const dir = binTarget(file);
    return dir !== null && same(dir, to);
  };
  const done = await carryOut(p, {
    say: (step) => out(`  ${SIGN[step.mark]} ${short(step.text)}`),
    tilde: shown,
    fetch: (v) => npmDo(["cache", "add", `sessionpipe@${v}`], { node }),
    // npm installs into a prefix of its own beside the slot, and the copy is asked for its
    // version there: the only sessionpipe this command runs but itself.
    install: async (stage, v) => {
      made.push(stage);
      const r = await installInto(stage, v, { node, distDir: path.join(slotIn(stage), "dist"), harnesses: [] });
      return r.ok ? null : r.error;
    },
    exists: existsSync,
    rename: renameSync,
    id: () => randomBytes(4).toString("hex"),
    status: serviceStatus,
    health: () => askHealth(sock, 5000),
    quiesce: async () => {
      const said = (await ask(sock, { op: "quiesce" }, 2000))?.op;
      return said === "ok" ? true : said === "none" ? false : null;
    },
    seed: (sessions) => writeTurnsSeed(controlState(), sessions),
    stop: (pid) => {
      // One that is gone already has stopped; one that can't be signalled still answers,
      // and that is what is said.
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    },
    use: (version, serve) =>
      bringCurrent(
        {
          ...onCopy({ version, dist }),
          // With no service file and no daemon there is nothing here to move or start. Where
          // this computer wants one all the same, the plan's own note says how to start it,
          // and `update`'s "isn't set up" would not be true.
          ...(serve ? {} : { wanted: false }),
          say: (step) => {
            if (serve || !facts.wanted || !step.text.startsWith("the background service isn't set up"))
              out(`  ${SIGN[step.mark]} ${short(step.text)}`);
          },
          // The hooks are written again whatever release they say they are: a launcher
          // that names a node that is gone, or settings that call an old path, say the same.
          hooks: () => null,
          stale: facts.service && !(facts.service.nodeOk && facts.service.cliOk) ? "what it names is gone" : null,
        },
        { installed: true },
      ),
    // The copy a daemon runs from: its own word (0.15 and later), else the service file's.
    runningFrom: async () => {
      const cli = (await askHealth(sock, 5000))?.copy?.cli ?? serviceSeen()?.argv?.[1];
      return cli ? path.dirname(path.dirname(cli)) : null;
    },
    same,
    remove: async (what) => remove(what, proving),
    relink: (prefix) => {
      const link = path.join(prefix, "bin", "sessionpipe");
      // npm's own link, made where it is not there: the same words npm writes.
      if (!binTarget(link))
        try {
          mkdirSync(path.dirname(link), { recursive: true });
          symlinkSync(path.join("..", "lib", "node_modules", "sessionpipe", "dist", "cli.js"), link);
        } catch {}
      return leads(link, slotIn(prefix));
    },
    prove: async (removed) => {
      const served = serviceSeen();
      // The same look as before the run, running nothing: what typing starts now.
      const now = copies({ npmPrefix, service: served });
      const text = (file: string): string => {
        try {
          return readFileSync(file, "utf8");
        } catch {
          return "";
        }
      };
      const files = [served?.file, ...facts.hookFiles].filter((x): x is string => !!x);
      const launcher = home ? null : (now.onPath.find((e) => e.dir !== null && same(e.dir, slot))?.file ?? null);
      return {
        // The copy in the home runs, through the link npm made for it (or through the
        // standalone/Homebrew launcher): a shell can start the file that link/launcher
        // leads to (node, asked next, reads one of any mode).
        runs: (
          home
            ? leads(path.join(home, "bin", "sessionpipe"), slot) && startable(path.join(dist, "cli.js"))
            : launcher !== null && startable(launcher) && existsSync(path.join(dist, "cli.js"))
        )
          ? versionRun(path.join(dist, "cli.js"))
          : null,
        typed: now.typed !== null && same(now.typed, slot),
        onPath: now.onPath.map((e) => e.file),
        named: files.flatMap((file) => removed.filter((r) => text(file).includes(r)).map((r) => ({ file, path: r }))),
      };
    },
    sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    now: () => Date.now(),
  });
  if (done.state === "failed") throw new Refusal(short(done.error), done.next, true);
  if (done.state === "waiting") {
    process.exitCode = 3;
    return lastLine(short(done.said), true);
  }
  ending(short(done.said), [...done.warn, ...p.notes].map(short));
  // A copy that is still there is no failure of this command's, and the job is not done:
  // it ends as every refusal does (exit 1, the one line to run, one line in a pipe), said
  // at a terminal as what is left to do, not as an error.
  if (done.state === "left") throw new Refusal(short(done.still).replace(/\.$/, ""), done.next, true, true);
}

/** The variables that move where a sessionpipe keeps its files, or name its service. */
const APART = [
  "SESSIONPIPE_STATE",
  "SESSIONPIPE_CONFIG",
  "SESSIONPIPE_DATA",
  "SESSIONPIPE_SERVICE_LABEL",
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
] as const;

/** `sessionpipe titles [on|off]`: whether the worker asks a harness's own service for a
 *  session's name (config.json `remote_titles`, off by default). For Claude Code that is
 *  claude.ai, which names the sessions the Claude app starts and never tells the machine;
 *  asking means reading the sign-in token Claude Code keeps here. */
async function titles(): Promise<void> {
  const sub = args[1];
  const set = sub === "on" || sub === "off";
  let cfg = readConfig();
  if (set) {
    const saved = await updateConfig((c) => {
      c.remote_titles = sub === "on";
    });
    if (!saved) return;
    cfg = saved;
  }
  const done = set ? "✓ " : "";
  out(
    cfg.remote_titles
      ? `  ${done}Claude Code sessions with a claude.ai link take claude.ai's name, as the Claude app shows it, unless you named them here. To ask, sessionpipe reads Claude Code's sign-in token on this machine and sends it to api.anthropic.com only; it never stores or forwards it. \`sessionpipe titles off\` stops this.`
      : `  ${done}Session names come from this machine's files only, and no sign-in token is read. A session the Claude app started has a name there that never reaches this machine; \`sessionpipe titles on\` asks claude.ai for it.`,
  );
  if (!cfg.remote_titles || (sub !== "on" && sub !== "refresh")) return;
  // Sessions already sent under another name take claude.ai's now, not at their next event.
  const days = Number(flag("--days") ?? 30);
  const { named, renamed } = await queueBackfill(
    collectRows(
      ADAPTERS.filter((a) => a.remoteFacts && a.detect()),
      days,
    ),
    days,
    cfg,
    true,
  );
  out(
    named
      ? `  Asked claude.ai about the last ${days} days' sessions: ${named} named there, ${renamed} sent again under that name.`
      : `  None of the last ${days} days' sessions has a name on claude.ai that could be read here: none was started from the Claude app or has a claude.ai link, or Claude Code's sign-in is missing or about to expire (run \`claude\` once, then \`sessionpipe titles refresh\`).`,
  );
}

// The process entrypoint (`node dist/cli.js`, or npm's bin link to it) runs the command;
// an import of this module runs nothing.
if (isEntrypoint(process.argv[1], import.meta.url)) {
  process.stdout.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EPIPE") process.exit(0);
  });
  void main(process.argv.slice(2));
}
