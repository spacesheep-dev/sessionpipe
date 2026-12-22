// SPDX-License-Identifier: Apache-2.0
// `sessionpipe control pair | mode | folders | keys | off | run | status` and `sessionpipe wait`.
import { existsSync, mkdirSync, realpathSync, statSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acpControl,
  antigravityControl,
  assertConfigWritable,
  claudeControl,
  claudeDirs,
  codexControl,
  drivableHarnesses,
  machineName,
  Outbox,
  readConfig,
  stateDir,
  type Tier,
  writeConfig,
} from "@sessionpipe/core";

const { claudeLogin, detectCaps, findClaude, isUuid, runClaude } = claudeControl;

import { isBroad, tierArg } from "../connect.js";
import { openPool, readPool } from "../pool/index.js";
import { appendObserved, drain, VERSION } from "../run.js";
import { cliPath, rerunGlobally, stableNode, viaNpx } from "../runtime.js";
import { controlAccount, secretGet, sinkWithSecrets } from "../secrets.js";
import { shq } from "../shell.js";
import { clean, PLAIN, table, tint, type Ui } from "../style.js";
import { copyOnPath, installEverywhere, installedVersion, latestVersion } from "../update.js";
import {
  AutoUpdater,
  autoUpdateOff,
  restartedBy,
  restartVia,
  supervise,
  UPDATE_EXIT,
  updateFile,
} from "./autoupdate.js";
import { namedAsChannel, parentArgv, runChannel } from "./channel.js";
import { ControlDaemon, DaemonRunning, type Status } from "./daemon.js";
import { ask, socketPath } from "./local.js";
import { installService, off, pair, removeKey, uninstallService, withoutInherit } from "./pair.js";
import { CLAUDE_NOT_FOUND } from "./route.js";
import { readRules, rulesOf, rulesStamp, triggersFile } from "./rules-file.js";
import { loadSdk } from "./sdk.js";
import {
  askOn,
  type ControlConfig,
  type ControlMode,
  controlFile,
  controlState,
  deliverOf,
  parseMode,
  readControl,
  writeControl,
} from "./store.js";
import { statusView } from "./view.js";
import { waitForMessage, waitSession } from "./wait.js";

export const CONTROL_HELP = `  sessionpipe control pair <receiver> [--folder DIR]… [--mode safe|auto|inherit] [--tier 0-3] [--token T] [--name N] [--no-service]
  sessionpipe control mode auto|safe|inherit        (how sessions run when you message them)
  sessionpipe control deliver own|any               (own: a message is always a prompt of its own, never read beside a turn)
  sessionpipe control folders [add|remove DIR…]     (where sessions you message may run)
  sessionpipe control status | keys [remove <id>] | off [<receiver>] | run
  sessionpipe wait [--session <harness>:<id>]      (a session runs this in the background)
  sessionpipe channel [--session claude-code:<id>] [--name N]  (Claude Code runs this as a channel)`;

/** What each mode lets a messaged session do. A terminal gets each one folded under
 *  itself; a pipe gets each on one line. */
const MODES: readonly (readonly [ControlMode, string])[] = [
  [
    "auto",
    "Claude Code's auto mode: the session reads, edits and runs commands, and Claude Code's own safety check stops what looks dangerous. Pick this to get work done from your phone. (Codex runs with --approve-for-me, Antigravity with --mode accept-edits.) Where Claude Code's settings turn auto mode off (permissions.disableAutoMode), Claude Code runs these sessions in its default mode instead, which refuses whatever needs approval; inherit runs them as your own sessions run.",
  ],
  [
    "safe",
    "Only what each folder's Claude Code settings already allow: with no allow rules, a session can't even read a file. Pick this if this machine holds things no agent should touch unattended. (Codex runs in its workspace-write sandbox and never escalates; Antigravity is denied every tool call that would need approval.)",
  ],
  [
    "inherit",
    "As your own sessions here run: no permission flag, so each harness starts in its own default on this machine. Claude Code takes permissions.defaultMode from its settings, whatever you set there, bypassPermissions included. Pick this if sessions you message should run the way you run them. (Codex follows the approval_policy and sandbox_mode in its config.toml; Antigravity gets no flag, as in safe.)",
  ],
];
const modeText = (ui: Ui): string =>
  table(
    ui,
    MODES.map(([m, about]) => [tint(ui, "bold", m), about]),
  ).join("\n");

/** What each mode means, in a few words: after pairing, and after `control mode` changes it. */
const MODE_IS: Record<ControlMode, string> = {
  safe: "nothing that needs approval runs unattended",
  auto: "Claude Code's auto mode",
  inherit: "each harness's own default mode on this machine",
};
const MODE_NOW: Record<ControlMode, string> = {
  safe: "only what each folder's settings already allow",
  auto: "Claude Code's auto mode decides what's safe",
  inherit: "as your own sessions here run: each harness's own default",
};

/** Ask the person at this machine, once: auto, safe or inherit. Inherit only by its whole
 *  name, never by a stray letter: it runs whatever the settings say, bypass included. Not
 *  a terminal (an agent ran the pair command): safe, and say how to change it. */
async function askMode(out: (s?: string) => void, view: View): Promise<ControlMode> {
  if (!process.stdin.isTTY) {
    out("  Mode: safe for now. Run `sessionpipe control mode auto` to let sessions you message work unattended.");
    return "safe";
  }
  out("");
  out("  When you message a session on this machine from your phone, how may it run?");
  view.say(modeText(view.ui));
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const a = (await rl.question("  auto, safe or inherit? [auto] ")).trim().toLowerCase();
      if (a === "" || a === "a" || a === "auto") return "auto";
      if (a === "s" || a === "safe") return "safe";
      if (a === "inherit") return "inherit";
    }
  } finally {
    rl.close();
  }
}

/** `control folders add|remove`: the new list, and a line per folder saying what became
 *  of it. A folder to add must exist and be a project, never the home folder or above
 *  it (pair's rule); folders are compared as real paths, as the daemon compares them. */
export function changeFolders(
  folders: string[],
  op: "add" | "remove",
  dirs: string[],
  home = os.homedir(),
): { folders: string[]; said: string[] } {
  const real = (d: string) => {
    try {
      return realpathSync.native(d);
    } catch {
      return path.resolve(d);
    }
  };
  const next = [...folders];
  const said: string[] = [];
  for (const d of dirs) {
    const abs = path.resolve(d);
    const at = next.findIndex((f) => real(f) === real(abs));
    if (op === "remove") {
      if (at < 0) said.push(`  · ${abs} wasn't allowed`);
      else said.push(`  ✓ No longer allowed: ${next.splice(at, 1)[0]}`);
      continue;
    }
    let dir = false;
    try {
      dir = statSync(abs).isDirectory();
    } catch {}
    if (!dir) said.push(`  ✗ ${abs} isn't a folder on this machine`);
    else if (isBroad(abs, home))
      said.push(
        `  ✗ Not allowing all of ${abs}: name a project folder inside it, so a message can't run anywhere you own`,
      );
    else if (at >= 0) said.push(`  · ${abs} is already allowed`);
    else {
      next.push(abs);
      said.push(`  ✓ Allowed ${abs}`);
    }
  }
  return { folders: next, said };
}

/** How a command's own pages reach a terminal: `ui` is its colour and width, `say`
 *  writes a line already set for it (`out` is for the lines every command has always
 *  written, which the caller sets). Left out: a pipe. */
export interface View {
  ui: Ui;
  say: (s?: string) => void;
}

export async function controlMain(
  argv: string[],
  out: (s?: string) => void,
  distDir: string,
  view: View = { ui: PLAIN, say: out },
): Promise<void> {
  const flag = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const flags = (n: string) => argv.flatMap((a, i) => (a === n && argv[i + 1] ? [argv[i + 1] as string] : []));
  const sub = argv[1];
  switch (sub) {
    case "pair": {
      // `spacesheep.dev` is enough: a bare host means https.
      const raw = argv[2];
      if (!raw || raw.startsWith("-")) return out(`usage:\n${CONTROL_HELP}`);
      // Before the npx hand-off, as install does: the global copy would stop on it anyway.
      assertConfigWritable();
      if (viaNpx(distDir)) return rerunGlobally(argv, out);
      const url = (/^https?:\/\//.test(raw) ? raw : `https://${raw}`).replace(/\/$/, "");
      const cfg = readConfig();
      const sink = cfg.sinks.find((s) => s.url.replace(/\/$/, "") === url);
      // No token is fine where the receiver offers open pairing: the person approves the
      // link signed in, and that is the whole setup.
      const token = flag("--token") ?? (sink ? sinkWithSecrets(sink)?.token : undefined) ?? null;
      if (token !== null && !/^[\x21-\x7e]+$/.test(token))
        return out(
          "  That token has a character a key never has (a placeholder like ss_… pasted as is?). Leave --token out to pair with a link instead.",
        );
      const folders = flags("--folder");
      const existing = readControl();
      // The folder this ran in — unless that is the home folder or above it, which
      // would let a message start a session anywhere you own.
      if (!folders.length && !existing?.folders.length) {
        if (!isBroad(process.cwd(), os.homedir())) folders.push(process.cwd());
        else
          out(
            `  ! Not allowing all of ${process.cwd()}: sessions you message may run only in folders you name. Pass --folder <project>, or run this from inside one.`,
          );
      }
      // How sessions run when a message arrives is the person's call, asked once here at
      // the machine — never a default they find out about when a session can't read a file.
      const mode =
        parseMode(flag("--mode")) ??
        (existing?.mode && existing.receivers.length ? existing.mode : await askMode(out, view));
      const tier: Tier = tierArg(argv, 0);
      await pair({
        url,
        token,
        // The key the receiver handed over at pairing becomes this machine's sink for it,
        // at --tier (0 — session state only — unless given), unless one is configured.
        addSink: (t) => {
          const r = adoptSinkToken(url, t, tier);
          if (r === "kept") return;
          out(
            r === "filled"
              ? `  ✓ Sink ${new URL(url).host} now carries the key the receiver handed over.`
              : tier >= 2
                ? `  ✓ Sink ${new URL(url).host} added at tier ${tier}.`
                : `  ✓ Sink ${new URL(url).host} added (tier ${tier}: ${tier ? "tool activity" : "session state"}, no conversation text). \`sessionpipe sink add ${shq(url)} --tier 2\` sends transcripts too.`,
          );
        },
        folders,
        mode,
        name: flag("--name") ?? existing?.name ?? machineName(cfg, os.hostname()),
        out,
        ui: view.ui,
        say: view.say,
      });
      const c = readControl()!;
      out(`  Folders sessions may run in: ${c.folders.join(", ")}`);
      out(`  Mode: ${c.mode} (${MODE_IS[c.mode]})`);
      let cli = path.join(distDir, "cli.js");
      try {
        cli = realpathSync(cli);
      } catch {}
      // A program that started this pairing reads its lines (sessionpipe-gui's setup page
      // does), so not at a terminal this one too is the line it always was.
      const service = view.ui.tty ? "Background service" : "Daemon";
      if (argv.includes("--no-service"))
        out(`  ${service}: not installed as a service (--no-service); run \`sessionpipe control run\` yourself`);
      else out(`  ${service}: ${installService({ node: stableNode(process.execPath), cli })}`);
      return;
    }
    case "mode": {
      const want = parseMode(argv[2]);
      if (!want) {
        const c = readControl();
        out(`  mode: ${c?.mode ?? "not set up"}\n  usage: sessionpipe control mode auto|safe|inherit`);
        return view.say(modeText(view.ui));
      }
      const c = readControl();
      if (!c) return out("  control isn't set up on this machine: run `sessionpipe control pair <receiver>` first");
      // A receiver that doesn't know inherit would show this machine as safe (CONTROL.md §2).
      if (want === "inherit" && c.mode !== "inherit") {
        const no = await withoutInherit(c.receivers.map((r) => r.url));
        if (no.length) {
          // Why may end in the receiver's own words (what it sent for a well-known file).
          for (const why of no) out(`  ✗ ${clean(why)}.`);
          out(`  Mode stays ${c.mode}. Inherit works once every receiver this machine is paired with knows it.`);
          process.exitCode = 1;
          return;
        }
      }
      c.mode = want;
      writeControl(c);
      // The running daemon reads control.json again within seconds; the next run uses it.
      return out(`  ✓ Sessions you message now run in ${want} mode (${MODE_NOW[want]}).`);
    }
    case "deliver": {
      // The machine's own choice, made at its keyboard like its mode (CONTROL.md §6).
      const want = argv[2];
      const c = readControl();
      if (want !== "own" && want !== "any") {
        out(`  deliver: ${c ? deliverOf(c) : "not set up"}\n  usage: sessionpipe control deliver own|any`);
        out("  any: a message for a session that is open or mid-turn is handed to it where it is (the default).");
        out("  own: a message always runs as a prompt of its own; an open Claude Code session answers in a copy.");
        return;
      }
      if (!c) return out("  control isn't set up on this machine: run `sessionpipe control pair <receiver>` first");
      if (want === "own") c.deliver = "own";
      else delete c.deliver;
      writeControl(c);
      // The running daemon reads control.json again within seconds; the next message uses it.
      return out(
        want === "own"
          ? "  ✓ A message now always runs as a prompt of its own. An open Claude Code session answers in a copy; its window is not told."
          : "  ✓ A message for an open session is handed to it where it is again.",
      );
    }
    case "folders": {
      // The folders are the machine's own list, so they change here, at its keyboard, as
      // at pairing: no new pairing and no passkey. A message to a session in any other
      // folder is refused ("that session's folder isn't one this machine allows").
      const op = argv[2];
      const usage = "  usage: sessionpipe control folders [add|remove <folder>…]";
      if (op !== undefined && op !== "add" && op !== "remove") return out(usage);
      const c = readControl();
      if (!c) return out("  control isn't set up on this machine: run `sessionpipe control pair <receiver>` first");
      if (op) {
        const dirs = argv.slice(3);
        if (!dirs.length) return out(usage);
        const r = changeFolders(c.folders, op, dirs);
        for (const l of r.said) out(l);
        if (r.folders.join("\n") !== c.folders.join("\n")) {
          c.folders = r.folders;
          writeControl(c);
          // The running daemon reads control.json again within seconds and tells the
          // receiver the new list in a hello then.
          out("  The background service uses the new list within seconds.");
        }
      }
      return out(
        c.folders.length
          ? `  Sessions you message may run in:\n${c.folders.map((f) => `    ${f}`).join("\n")}`
          : "  No folder is allowed: a message to a session here is refused until you add one.",
      );
    }
    case "keys": {
      const c = readControl();
      if (argv[2] === "remove" && argv[3]) {
        const n = removeKey(argv[3]);
        return out(n ? `  removed ${n} key(s)` : "  no such key");
      }
      if (!c?.receivers.length)
        return out("  control isn't paired on this machine (`sessionpipe control pair <receiver>`)");
      for (const r of c.receivers) {
        out(`  ${r.url} · machine ${r.machine}`);
        for (const k of r.keys)
          out(
            `    ${k.id.slice(0, 16)}…  ${k.type === "device" ? "device " : "passkey"}  ${k.alg === -7 ? "ES256" : "RS256"}  added ${k.added_at.slice(0, 10)}${k.name ? `  ${clean(k.name)}` : ""}`,
          );
      }
      return;
    }
    case "off": {
      const c = await off({ out, ...(argv[2] ? { url: argv[2] } : {}) });
      // The service runs the pool too (while the pool is on, Claude Code here depends on it),
      // and asking turned on by hand keeps the daemon for its socket (CONTROL.md §13).
      if (c && !c.receivers.length) {
        if (readPool().on)
          out("  The daemon's service stays: the pool is on (`sessionpipe pool off` first to remove it).");
        else if (c.ask === true)
          out("  The daemon stays: sessions here may still ask another agent (`sessionpipe ask off` removes it).");
        // Clock rules run in it with no receiver at all (CONTROL.md §14.6).
        else if (rulesOf(readRules())?.on)
          out("  The daemon stays: your trigger rules run in it (`sessionpipe triggers off` stops them).");
        else uninstallService();
      }
      return;
    }
    case "status": {
      const r = await ask(socketPath(stateDir()), { op: "status" }, 2000);
      // A script reads this: a pipe, and --json anywhere, get the JSON it always printed.
      const json = !view.ui.tty || argv.includes("--json");
      if (r?.op !== "status")
        return json
          ? out("  the control daemon isn't running")
          : out("  ✗ The background service isn't running. `sessionpipe doctor` says why, and what to do.");
      if (json) return out(JSON.stringify(r.status, null, 2));
      for (const l of statusView(view.ui, r.status as Status, Date.now())) view.say(l);
      return;
    }
    case "run":
      return runDaemon(out, distDir);
    default:
      return out(CONTROL_HELP);
  }
}

/** The harnesses set up on this machine, whose hooks an update re-arms. */
export function enabledHarnesses(harnesses: Record<string, { enabled?: boolean | undefined }>): string[] {
  return Object.entries(harnesses)
    .filter(([, h]) => h?.enabled !== false)
    .map(([n]) => n)
    .filter((n) => /^[a-z][a-z0-9-]{0,40}$/.test(n));
}

/** How long a `claude --help` that couldn't be read stands before it is asked again. */
const UNREAD_RETRY_MS = 60_000;

async function runDaemon(out: (s?: string) => void, distDir: string): Promise<void> {
  const paired = readControl();
  // With no receiver the daemon still serves `sessionpipe ask` on the local socket
  // (CONTROL.md §13), and the pool; only with both off is there nothing for it to do.
  const asking = !!paired && askOn(paired);
  // The person's trigger rules run here too, on a clock with no receiver at all (§14.6).
  const triggering = !!rulesOf(readRules())?.on;
  const log = (s: string) => out(`${new Date().toISOString()} ${s}`);
  let d: ControlDaemon | null = null;
  const upstream = testUpstream(process.env);
  // The account pool (pool/index.ts) lives in this process: its listener, its pins,
  // its credentials. Opened first, since whether it is on decides whether there is a
  // daemon to run at all.
  const pool = openPool({
    log,
    env: process.env,
    onChange: () => d?.poolChanged(),
    // An account's numbers, read off a request a Claude Code session made: a tier-1
    // `limits.observed` on that session, through the outbox like a hook's, naming the
    // account. An idle poll names no session; its numbers stay in the hello.
    onLimits: (uuid, session, limits) => {
      if (!session || !isUuid(session) || !limits.windows.length) return;
      void appendObserved(stateDir(), "claude-code", session, { windows: limits.windows, account_id: uuid }).catch(
        (e: unknown) =>
          log(`limits.observed for ${session.slice(0, 8)} not written: ${String((e as Error)?.message || e)}`),
      );
    },
    ...(upstream ? { upstream } : {}),
  });
  if (upstream) log(`pool requests go to ${upstream} (SESSIONPIPE_POOL_UPSTREAM, tests only)`);
  if (!paired?.receivers.length && !asking && !triggering) {
    if (!pool.config.on) {
      out(
        paired
          ? "control isn't paired on this machine and asking is off; nothing to do (`sessionpipe control pair <receiver>` or `sessionpipe ask on`)"
          : "control isn't paired on this machine; nothing to do (`sessionpipe control pair <receiver>`)",
      );
      return;
    }
    log("the pool is on; control isn't paired (`sessionpipe control pair <receiver>` adds messages)");
  }
  const cfg: ControlConfig = paired ?? {
    name: machineName(readConfig(), os.hostname()),
    folders: [],
    mode: "safe",
    receivers: [],
  };
  // What `claude --help` lists, read once per binary. A --help that couldn't be read (a
  // machine still starting up) is asked again a minute later: kept, it would refuse every
  // message until a restart.
  let claude: { bin: string; caps: ReturnType<typeof detectCaps>; sig: string; at: number } | null = null;
  const claudeNow = () => {
    const bin = findClaude();
    if (!bin) return null;
    const sig = `${bin}:${existsSync(bin) ? realpathSync(bin) : ""}`;
    if (claude?.sig !== sig || (claude.caps.unread && Date.now() - claude.at >= UNREAD_RETRY_MS)) {
      const caps = detectCaps(bin);
      if (caps.unread) log(`${caps.unread}; asking again in a minute`);
      claude = { bin, caps, sig, at: Date.now() };
    }
    return claude;
  };
  if (!findClaude()) log(CLAUDE_NOT_FOUND);
  const sdk = await loadSdk({ claudeBin: findClaude(), env: process.env, log });
  let updater: AutoUpdater | null = null;
  let unwedge: ((why: string) => Promise<void>) | null = null;
  d = new ControlDaemon(cfg, controlState(), socketPath(stateDir()), {
    now: Date.now,
    fetch,
    log,
    claudeDirs: () => claudeDirs(),
    claude: claudeNow,
    codex: () => codexControl.findCodex(),
    agy: () => antigravityControl.findAgy(),
    codexLogin: (bin) => codexControl.codexLogin(bin),
    acp: (harness) => acpControl.findAcpAgent(harness),
    harnesses: () => drivableHarnesses(),
    run: runClaude,
    sdk,
    login: async (configDir) => {
      const c = claudeNow();
      return c ? claudeLogin(c.bin, configDir) : { loggedIn: null };
    },
    token: (r) => (r.token_in ? secretGet(r.token_in, controlAccount(r.machine)) : null),
    onRestart: () => updater?.restartWhenIdle() ?? false,
    onWedged: (why) =>
      void unwedge?.(why).catch((e) => log(`restarting for polls that never end failed: ${(e as Error).message}`)),
    updateStatus: () => (updater ? updater.record() : null),
    copy: () => ({
      cli: cliPath(distDir),
      via: restartVia({ env: process.env, platform: process.platform, pid: process.pid, ppid: process.ppid }),
    }),
    // Two daemons started at once and the other one holds the socket: leave it to it.
    onLostSocket: () => process.exit(0),
    pool,
    rules: () => rulesOf(readRules()),
    rulesStamp: () => rulesStamp(),
  });
  try {
    await d.start();
  } catch (e) {
    if (!(e instanceof DaemonRunning)) throw e;
    // Exit 0: no service manager restarts a daemon that stepped aside on purpose.
    log(`${e.message}; this one exits`);
    process.exit(0);
  }
  // Running for the pool alone, and another daemon already serves it: the same as a
  // taken socket — nothing left for this one to do.
  if (!cfg.receivers.length && pool.status().another_daemon) {
    log("control isn't paired and the pool is another daemon's; this one exits");
    await d.stop();
    process.exit(0);
  }
  // Retry pending events even when a session has no more hooks. This also drains
  // what workers with a locked keychain left. The shared drain honours each sink's
  // wait and the machine-wide delivery lock, wherever its token lives.
  const drainTimer = setInterval(() => {
    const sinks = readConfig().sinks.filter((s) => !s.paused);
    if (sinks.length) void drain(stateDir(), sinks, new Outbox(stateDir())).catch(() => {});
  }, 60_000);
  drainTimer.unref();
  watchFile(controlFile(), { interval: 5000 }, () => {
    const next = readControl();
    if (next) d.reload(next);
  });
  // The rules file, as the control file is: the CLI writes it whole, so a change is read whole.
  watchFile(triggersFile(), { interval: 5000 }, () => d.reloadRules());
  let stopping = false;
  const bye = async () => {
    if (stopping) return;
    stopping = true;
    updater?.stop();
    await d.stop();
    process.exit(0);
  };
  const signals = ["SIGTERM", "SIGINT"] as const;
  for (const sig of signals) process.on(sig, bye);

  // Restart onto the code now on disk. The daemon is stopped first (its socket closed,
  // its long-polls ended), so two never poll at once.
  const restart = async (_from: string, to: string): Promise<void> => {
    stopping = true;
    updater?.stop();
    clearInterval(drainTimer);
    unwatchFile(controlFile());
    unwatchFile(triggersFile());
    for (const sig of signals) process.off(sig, bye);
    await d.stop();
    const via = restartVia({ env: process.env, platform: process.platform, pid: process.pid, ppid: process.ppid });
    if (via) {
      log(`exiting ${UPDATE_EXIT} so ${restartedBy(via)} starts ${to}`);
      process.exit(UPDATE_EXIT);
    }
    // Nobody restarts this process: it stays, as the new daemon's parent.
    let cli = path.join(distDir, "cli.js");
    try {
      cli = realpathSync(cli);
    } catch {}
    log(`no service manager restarts this daemon: pid ${process.pid} now runs ${to} as its child`);
    const sup = supervise({ node: process.execPath, args: [cli, "control", "run"], env: process.env, log });
    for (const sig of [...signals, "SIGHUP"] as const) process.on(sig, () => sup.stop(sig));
  };
  // A daemon whose polls of a receiver go on never ending is restarted: on 2026-11-11
  // a new process was what ended it, and nothing else is known to. When nothing is in
  // hand, like an update; and not within an hour of the last such restart (the mark's
  // date says when), so a machine where it goes on happening is restarted once an
  // hour, not round and round.
  const mark = path.join(controlState(), "wedged");
  let unwedging = false;
  let saidHeld = false;
  unwedge = async (why) => {
    if (unwedging || stopping) return;
    let last = 0;
    try {
      last = statSync(mark).mtimeMs;
    } catch {}
    // A mark dated ahead of now (the clock was set back since) says nothing about when.
    const ago = Date.now() - last;
    if (ago >= 0 && ago < WEDGED_RESTART_EVERY_MS) {
      if (!saidHeld)
        log(
          `${why}; this daemon was restarted for that ${Math.round(ago / 60_000)} min ago, so not again within the hour`,
        );
      saidHeld = true;
      return;
    }
    unwedging = true;
    log(`${why}; restarting this daemon as soon as nothing is in hand`);
    // Idle, and not while an update is being installed: the updater waits for the same
    // idle moment, pauses intake and runs npm, with nothing in hand; a restart then
    // would end npm with this process and could leave the package half installed.
    while (d.busy() || d.intakePaused()) {
      await new Promise((r) => setTimeout(r, 5000).unref());
      if (stopping) return;
    }
    // No mark, no restart: with nothing to say when the last one was (a full disk),
    // this would restart every few minutes for as long as the polls never end.
    try {
      mkdirSync(path.dirname(mark), { recursive: true, mode: 0o700 });
      writeFileSync(mark, `${new Date().toISOString()} ${why}\n`, { mode: 0o600 });
    } catch (e) {
      log(`not restarting: ${mark} can't be written (${(e as Error).message})`);
      return;
    }
    await restart(VERSION, VERSION);
  };
  updater = new AutoUpdater({
    now: Date.now,
    log,
    version: VERSION,
    file: updateFile(),
    off: () => autoUpdateOff({ env: process.env, config: readConfig(), distDir }),
    latest: () => latestVersion(fetch),
    installed: () => installedVersion({ node: process.execPath, distDir }),
    // The same steps `sessionpipe update` takes (current.ts): every copy that matters,
    // then the hooks. The copy a person types is the one on the PATH this service was
    // given; when that is another install than this one, it is brought along.
    install: (v) =>
      installEverywhere(v, {
        node: process.execPath,
        distDir,
        others: [copyOnPath(process.env)].filter((d): d is string => !!d),
        harnesses: enabledHarnesses(readConfig().harnesses),
      }),
    daemon: d,
    restart,
  });
  updater.start();
}

/** A daemon restarted because its polls never ended is not restarted for that again
 *  within this long. */
const WEDGED_RESTART_EVERY_MS = 60 * 60_000;

/** The pool's fake upstream for tests, and only there: honoured under vitest and only
 *  when it is a loopback address, so no plist, shell profile or .envrc in the daemon's
 *  real environment can send pooled requests (bearers included) anywhere else. */
export function testUpstream(env: NodeJS.ProcessEnv): string | null {
  const u = env.SESSIONPIPE_POOL_UPSTREAM;
  if (!u || !env.VITEST) return null;
  try {
    const host = new URL(u).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" ? u : null;
  } catch {
    return null;
  }
}

export async function waitMain(argv: string[], out: (s?: string) => void): Promise<void> {
  const i = argv.indexOf("--session");
  const session = waitSession(i >= 0 ? argv[i + 1] : undefined);
  if (!session) {
    out("sessionpipe wait: which session? Pass --session <harness>:<id> (Claude Code sets CLAUDE_CODE_SESSION_ID).");
    process.exitCode = 2;
    return;
  }
  out(await waitForMessage(session));
}

/** The process as `sessionpipe channel` uses it. Stdout is the MCP connection, so
 *  anything said to the person goes to stderr. */
export const channelIo = {
  input: (): NodeJS.ReadableStream => process.stdin,
  write: (s: string): void => void process.stdout.write(s),
  err: (s: string): void => void process.stderr.write(s),
  exit: (code: number): void => process.exit(code),
};

/** `sessionpipe channel`. `--name` is the name the server was added under, if not
 *  `sessionpipe`: the session's `--channels` list names it so. It ends when Claude Code
 *  closes the server, whether or not a wait is parked on the daemon. */
export async function channelMain(
  argv: string[],
  io: typeof channelIo,
  parent: () => string[] = parentArgv,
): Promise<void> {
  const i = argv.indexOf("--session");
  const session = waitSession(i >= 0 ? argv[i + 1] : undefined);
  if (!session) {
    io.err("sessionpipe channel: which session? Claude Code sets CLAUDE_CODE_SESSION_ID for the servers it runs.\n");
    return io.exit(2);
  }
  const n = argv.indexOf("--name");
  const name = (n >= 0 && argv[n + 1]) || "sessionpipe";
  await runChannel(session, io.input(), io.write, {
    version: VERSION,
    registered: () => namedAsChannel(parent(), name),
    log: (line) => io.err(`${line}\n`),
  });
  io.exit(0);
}

/** Give a sink the key a receiver handed over at pairing. A sink for the receiver that
 *  has a key keeps it ("kept"); one without a key gets this one ("filled"); otherwise a
 *  new sink at `tier` ("added"). */
export function adoptSinkToken(url: string, token: string, tier: Tier, file?: string): "kept" | "filled" | "added" {
  const now = file ? readConfig(file) : readConfig();
  const same = now.sinks.find((x) => x.url.replace(/\/$/, "") === url);
  if (same && (same.token || same.token_in)) return "kept";
  if (same) same.token = token;
  else now.sinks.push({ name: new URL(url).host, url, tier, pii: false, token });
  if (file) writeConfig(now, file);
  else writeConfig(now);
  return same ? "filled" : "added";
}
