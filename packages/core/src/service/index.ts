// SPDX-License-Identifier: Apache-2.0
/** sessionpipe-core/service — a per-user background service for a sessionpipe process:
 *  a launchd agent on macOS, a systemd user unit on Linux, a scheduled task at the
 *  user's logon on Windows (windows.ts). The control daemon runs under it
 *  (`org.sessionpipe.control`), and so can a receiver of the person's own (a board on
 *  their machine), with the same files and the same commands. Node only: it writes files
 *  and runs launchctl, systemctl and loginctl (on Windows schtasks, taskkill and
 *  PowerShell), so it is never part of the root export, which stays Worker- and
 *  browser-safe.
 *
 *  Each of the three restarts the process when it exits non-zero, and when it exits
 *  UPDATE_EXIT (75, sessionpipe-core/version) to come back on new code. The process is
 *  told which manager that is in SESSIONPIPE_SERVICE (`launchd`, `systemd`; on Windows
 *  `schtasks:<pid>`, the pid being the launcher's, its parent). Nothing here needs root
 *  or an administrator, and a dry run touches nothing: it answers the files it would
 *  write and the commands it would run.
 *
 *  Installing over a service that is there replaces it, and one that is running runs the
 *  new file afterwards. Where the manager refuses the new one, the file that was there
 *  before is put back and that service started again, so a refusal never leaves the
 *  machine with the old one stopped and a file that names something else. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  envVar,
  folderRemoveScript,
  launched,
  launcherText,
  lookScript,
  parseProcs,
  system32,
  TASK_RUNNING,
  taskName,
  taskProcs,
  taskXml,
  taskXmlBytes,
  unsafeWord,
} from "./windows.js";

export { taskName } from "./windows.js";

/** One service, as each manager needs it. */
export interface ServiceSpec {
  /** The launchd label, also the plist's name: `org.sessionpipe.control`. On Windows the
   *  task's name under `\sessionpipe\`, and the launcher's file name. */
  label: string;
  /** The systemd user unit's file name: `sessionpipe-control.service`. */
  unit: string;
  /** The unit's Description line. */
  description: string;
  /** The program and its arguments, each one argument (never through a shell). */
  argv: string[];
  /** More environment for the process, beside SESSIONPIPE_SERVICE. */
  env?: Record<string, string>;
  /** Where launchd writes its stdout and stderr, and the Windows launcher appends them
   *  (journald keeps a unit's). */
  logPath: string;
  /** The home the files go under; the user's own by default. */
  home?: string;
  /** Windows: the node that runs the launcher; the one running this by default. */
  node?: string;
}

/** A file the service writes, and what is in it. */
export interface ServiceFile {
  path: string;
  text: string;
}

/** Runs one command and answers its stdout; throws when it fails. */
export type Exec = (cmd: string, args: string[]) => string;

const execQuiet: Exec = (cmd, args) =>
  execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    windowsHide: true,
  });

/** Whether a command ran and said yes: a look that never throws. */
const answers = (exec: Exec, cmd: string, args: string[]): boolean => {
  try {
    exec(cmd, args);
    return true;
  } catch {
    return false;
  }
};

/** A file's text; null when there is none, or it can't be read. */
function textOf(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** One systemd argument, quoted: backslashes and quotes escaped, `%` doubled (a specifier otherwise). */
const sd = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

/** The plist, the unit and the Windows launcher for a service, and where each goes. */
export function serviceFiles(s: ServiceSpec): { plist: ServiceFile; unit: ServiceFile; launcher: ServiceFile } {
  const home = s.home ?? os.homedir();
  const env = (manager: string) => ({ SESSIONPIPE_SERVICE: manager, ...s.env });
  const plistEnv = Object.entries(env("launchd"))
    .map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join("");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(s.label)}</string>
  <key>ProgramArguments</key>
  <array>${s.argv.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict>${plistEnv}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(s.logPath)}</string>
  <key>StandardErrorPath</key><string>${xml(s.logPath)}</string>
</dict>
</plist>
`;
  const unitEnv = Object.entries(env("systemd"))
    .map(([k, v]) => `Environment=${k === "SESSIONPIPE_SERVICE" ? `${k}=${v}` : sd(`${k}=${v}`)}`)
    .join("\n");
  const unit = `[Unit]
Description=${s.description.replace(/\n/g, " ")}
After=network-online.target

[Service]
ExecStart=${s.argv.map(sd).join(" ")}
${unitEnv}
Restart=on-failure
RestartForceExitStatus=75
RestartSec=5

[Install]
WantedBy=default.target
`;
  return {
    plist: { path: path.join(home, "Library", "LaunchAgents", `${s.label}.plist`), text: plist },
    unit: { path: path.join(home, ".config", "systemd", "user", s.unit), text: unit },
    launcher: {
      path: path.join(home, "AppData", "Local", "sessionpipe", "service", `${s.label}.cjs`),
      text: launcherText({
        description: s.description,
        label: s.label,
        node: s.node ?? process.execPath,
        argv: s.argv,
        env: s.env ?? {},
        log: s.logPath,
      }),
    },
  };
}

/** A systemd user service stops when its person's last login ends — closing the ssh
 *  session to a lab workstation or a cloud machine stopped the daemon with it — unless
 *  the user lingers. `loginctl enable-linger` for yourself needs no root on systemd's
 *  default policy; where it does, say the one command that does it. */
export function ensureLinger(user: string, exec: Exec = execQuiet): { on: boolean; note: string } {
  const lingering = () => {
    try {
      return /^Linger=yes/m.test(exec("loginctl", ["show-user", user, "--property=Linger"]));
    } catch {
      return false;
    }
  };
  if (lingering()) return { on: true, note: "it keeps running after you log out (linger was already on)" };
  try {
    exec("loginctl", ["enable-linger", user]);
  } catch {}
  if (lingering()) return { on: true, note: "it keeps running after you log out (turned linger on)" };
  return {
    on: false,
    note: `it stops when you log out: run \`sudo loginctl enable-linger ${user}\` once to keep it running`,
  };
}

/** What an install did, or would do in a dry run. */
export interface ServicePlan {
  /** The files written (or that would be). */
  files: ServiceFile[];
  /** The commands run (or that would be), one string each, in order; launchd's looks
   *  at what it has (`launchctl print`) between them aren't among them. */
  commands: string[];
  /** Which manager runs it now: null on a platform with none, or where it isn't reachable. */
  manager: "launchd" | "systemd" | "schtasks" | null;
  /** launchd: `gui` when someone is at the screen, else `user` (it starts again at the next login there). */
  domain?: "gui" | "user";
  /** systemd: whether it outlives the login, in words. */
  linger?: { on: boolean; note: string };
  /** The file that was written for a manager that couldn't be reached, or that refused
   *  to start it. */
  unreachable?: string;
  /** That file is again the one that was there before: the new one was taken back. */
  restored?: true;
  /** Windows: why nothing was written at all, in a sentence. */
  why?: string;
}

/** launchd would not start a service. `message` names the launchctl commands that do it
 *  by hand; `why` is the same in a sentence without them, for a caller with its own
 *  words. `back` is what became of a service that was there before: `running` (still
 *  loaded, or started again from its own file, which is back in place), `stopped` (its
 *  file is back and launchd would not start that one either), null (there was none, or
 *  it was the same file). */
export class ServiceRefused extends Error {
  constructor(
    message: string,
    readonly why: string,
    readonly back: "running" | "stopped" | null,
  ) {
    super(message);
  }
}

export interface InstallOptions extends ServiceSpec {
  /** Answer the plan and touch nothing. */
  dryRun?: boolean;
  exec?: Exec;
  platform?: NodeJS.Platform;
  /** The user's id (launchd's domains) and name (linger); this process's by default. */
  uid?: string;
  user?: string;
  /** How a wait for launchd passes; this thread sleeps by default. */
  sleep?: (ms: number) => void;
  /** Windows: the environment of the shell this runs in, which says where Windows is
   *  (%SystemRoot%) and whose logon starts the task (USERDOMAIN, USERNAME); this
   *  process's own by default. */
  shell?: NodeJS.ProcessEnv;
}

const line = (cmd: string, args: string[]) => [cmd, ...args].join(" ");

const sleepSync = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** How long launchd is given to let go of a service it was told to boot out. It signals
 *  the process and removes the service when that exits, killing it after 5 s by default. */
const LET_GO_MS = 10_000;
const LOOK_MS = 100;

const POWERSHELL = ["-NoProfile", "-NonInteractive", "-Command"];

/** The programs the Windows half runs, each by its full path (windows.ts `system32`). */
const tools = (shell: NodeJS.ProcessEnv) => ({
  schtasks: system32(shell, "schtasks.exe"),
  taskkill: system32(shell, "taskkill.exe"),
  powershell: system32(shell, "WindowsPowerShell", "v1.0", "powershell.exe"),
});

/** What Task Scheduler has under a label, and what runs for it. */
interface TaskLook {
  /** The task's state as Task Scheduler numbers it; null when no task has the label. */
  state: number | null;
  /** The processes a task of ours started: what stopping it ends, each with its tree. */
  roots: number[];
  /** Headless conhost processes for this task. */
  conhosts: number[];
  /** Node launcher processes for this task. */
  launchers: number[];
  /** The process the launcher runs now. */
  daemon: number | null;
}

const taskMissing = (e: unknown): boolean => {
  const o = Object(e) as { message?: unknown; stderr?: unknown; stdout?: unknown };
  return /cannot find the file specified|cannot find the path specified|does not exist/i.test(
    [e, o.message, o.stderr, o.stdout].map(String).join("\n"),
  );
};

/** A look at the task and at the processes it started (windows.ts `lookScript`); throws
 *  where PowerShell can't be run, or doesn't answer as the script does. */
function taskLook(exec: Exec, shell: NodeJS.ProcessEnv, label: string, launcher: string): TaskLook {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sessionpipe-service-"));
  const file = path.join(tmp, "processes.json");
  try {
    const said = exec(tools(shell).powershell, [...POWERSHELL, lookScript(label, file)]).trim();
    if (said !== "none" && !/^\d+$/.test(said)) throw new Error(`unexpected answer: ${said.slice(0, 80)}`);
    const node = launched(textOf(launcher) ?? "")?.node ?? null;
    return {
      state: said === "none" ? null : Number(said),
      ...taskProcs(parseProcs(readFileSync(file, "utf8")), launcher, node),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Write the service for this platform and start it now. A service already there is
 *  replaced, and runs the new file afterwards (launchd: booted out first, and started
 *  once the old one is gone; systemd: restarted where the unit was active, since
 *  `enable --now` leaves a running unit on the file it was started from; Windows: the
 *  task ended and what it started stopped, then the task registered again and run).
 *  Where the manager will not have the new one, the file from before is put back and
 *  that service started again. */
export function installService(o: InstallOptions): ServicePlan {
  const f = serviceFiles(o);
  const platform = o.platform ?? process.platform;
  const uid = o.uid ?? String(process.getuid?.() ?? "");
  const commands: string[] = [];
  const real = o.exec ?? execQuiet;
  const run: Exec = (cmd, args) => {
    commands.push(line(cmd, args));
    return o.dryRun ? "" : real(cmd, args);
  };
  const write = (file: ServiceFile) => {
    if (o.dryRun) return;
    mkdirSync(path.dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.text);
  };
  /** The file as it was before this install, where that was another one: what is put
   *  back when the new one is refused. A dry run changes nothing, so has none. */
  const before = (file: ServiceFile): string | null => {
    const old = o.dryRun ? null : textOf(file.path);
    return old === file.text ? null : old;
  };
  if (platform === "darwin") {
    const old = before(f.plist);
    write(f.plist);
    for (const d of ["gui", "user"])
      try {
        run("launchctl", ["bootout", `${d}/${uid}/${o.label}`]);
      } catch {}
    let refusal: unknown;
    const gui = (): boolean => {
      try {
        run("launchctl", ["bootstrap", `gui/${uid}`, f.plist.path]);
        return true;
      } catch (e) {
        refusal = e;
        return false;
      }
    };
    const started: ServicePlan = { files: [f.plist], commands, manager: "launchd", domain: "gui" };
    if (gui()) return started;
    // `launchctl print` exits non-zero for a domain or a service launchd doesn't have.
    // A look, not a step: it isn't one of the plan's commands.
    const has = (target: string): boolean => answers(real, "launchctl", ["print", target]);
    const atScreen = has(`gui/${uid}`);
    // A service is in one domain, and a look at the other doesn't see it.
    const there = () => has(`gui/${uid}/${o.label}`) || has(`user/${uid}/${o.label}`);
    if (atScreen) {
      // The gui domain is there, so the refusal is about the service: `bootout` answers
      // at once, and the service it booted out stays until its process has exited. A
      // bootstrap in between is refused (5, or 37 "Operation already in progress"), in
      // the user domain too, and the machine is left with no service at all. So: wait
      // for the old one to be gone, then start the new one.
      const sleep = o.sleep ?? sleepSync;
      for (let waited = 0; waited < LET_GO_MS && there(); waited += LOOK_MS) sleep(LOOK_MS);
      if (gui()) return started;
    }
    // No one logged in at the screen (an ssh session to a Mac mini): the gui domain
    // doesn't exist. The user domain runs it now; after a restart it starts again at
    // the next login at the screen.
    try {
      run("launchctl", ["bootstrap", `user/${uid}`, f.plist.path]);
    } catch {
      const code = (refusal as { status?: unknown }).status;
      const said = typeof code === "number" ? ` (launchctl answered ${code})` : "";
      const by = `\`launchctl bootstrap gui/${uid} ${f.plist.path}\``;
      const still = atScreen && there();
      // Refused in both domains. A service that was here before is not left booted out
      // beside a file that names something else: its file goes back, and where launchd
      // has let go of it, it is started again from that file.
      let back: ServiceRefused["back"] = null;
      if (old !== null) {
        writeFileSync(f.plist.path, old);
        back =
          still || ["gui", "user"].some((d) => answers(run, "launchctl", ["bootstrap", `${d}/${uid}`, f.plist.path]))
            ? "running"
            : "stopped";
      }
      const file = old === null ? "its file is written" : "the file that was there before is back in its place";
      throw new ServiceRefused(
        !atScreen
          ? `launchd didn't start ${o.label}${said}: no login at this Mac's screen can be seen from here (nobody is logged in there, or launchctl is blocked). From a login at the screen, ${by} starts it (${file})`
          : still
            ? `launchd didn't start the new ${o.label}${said}: the one that was running is still loaded. \`launchctl bootout gui/${uid}/${o.label}\`, then ${by} (${file})`
            : back === "running"
              ? `launchd didn't start the new ${o.label}${said}; the one that was there before is started again (${file})`
              : `launchd didn't start ${o.label}${said}, and nothing runs it now: ${by} starts it (${file})`,
        !atScreen
          ? `launchd can't be asked from here${said}: nobody is logged in at this Mac's screen, or this shell isn't allowed to ask it`
          : still
            ? `launchd has not let go of the one that was running${said}`
            : `launchd refused it${said}`,
        back,
      );
    }
    return { files: [f.plist], commands, manager: "launchd", domain: "user" };
  }
  if (platform === "linux") {
    const old = before(f.unit);
    // A look, not a step: a unit that is running goes on running the file it was started
    // from, whatever `enable --now` is told, so that one is restarted.
    const active = !o.dryRun && answers(real, "systemctl", ["--user", "is-active", o.unit]);
    write(f.unit);
    try {
      run("systemctl", ["--user", "daemon-reload"]);
      run("systemctl", ["--user", "enable", "--now", o.unit]);
      if (active) run("systemctl", ["--user", "restart", o.unit]);
    } catch {
      if (old === null) return { files: [f.unit], commands, manager: null, unreachable: f.unit.path };
      // The unit that was there before goes back, and is started again where systemd
      // answers at all.
      writeFileSync(f.unit.path, old);
      if (answers(run, "systemctl", ["--user", "daemon-reload"]))
        answers(run, "systemctl", ["--user", "enable", "--now", o.unit]);
      return { files: [f.unit], commands, manager: null, unreachable: f.unit.path, restored: true };
    }
    const user = o.user ?? os.userInfo().username;
    if (o.dryRun) {
      commands.push(line("loginctl", ["enable-linger", user]));
      return { files: [f.unit], commands, manager: "systemd", linger: { on: false, note: "dry run" } };
    }
    return { files: [f.unit], commands, manager: "systemd", linger: ensureLinger(user, run) };
  }
  if (platform === "win32") {
    const shell = o.shell ?? process.env;
    const t = tools(shell);
    const name = taskName(o.label);
    const node = o.node ?? process.execPath;
    // The two paths on the task's own command line are all that conhost reads.
    const bad = unsafeWord([node, f.launcher.path]);
    if (bad !== undefined)
      return {
        files: [],
        commands,
        manager: null,
        why: `a scheduled task can't carry ${JSON.stringify(bad)} on its command line (a quote, a % or a line end)`,
      };
    const prev = o.dryRun ? null : textOf(f.launcher.path);
    const old = prev === f.launcher.text ? null : prev;
    // A look, not a step: what runs for the task now is what replacing it stops. Where
    // PowerShell can't be asked, schtasks is still told to end the task.
    let was: TaskLook = { state: TASK_RUNNING, roots: [], conhosts: [], launchers: [], daemon: null };
    if (!o.dryRun)
      try {
        was = taskLook(real, shell, o.label, f.launcher.path);
      } catch {}
    // `schtasks /Create /XML` takes the definition from a file, which goes again after.
    const definition = path.join(path.dirname(f.launcher.path), `${o.label}.xml`);
    const domain = envVar(shell, "USERDOMAIN");
    const username = envVar(shell, "USERNAME");
    const user = o.user ?? (domain && username ? `${domain}\\${username}` : username || os.userInfo().username);
    const conhost = system32(shell, "conhost.exe");
    let created = false;
    let wroteDef = false;
    try {
      write(f.launcher);
      if (!o.dryRun) {
        writeFileSync(
          definition,
          taskXmlBytes(taskXml({ description: o.description, user, node, launcher: f.launcher.path, conhost })),
        );
        wroteDef = true;
      }
      // Stop the launcher and its tree first (minimizing PID-reuse risk after `/End`),
      // then ask Task Scheduler to end the task; only kill conhost directly if `/End`
      // failed and no launcher PID was known.
      for (const pid of was.launchers) answers(run, t.taskkill, ["/PID", String(pid), "/T", "/F"]);
      const ended = !o.dryRun && was.state !== null ? answers(run, t.schtasks, ["/End", "/TN", name]) : true;
      if (!ended && !was.launchers.length)
        for (const pid of was.conhosts) answers(run, t.taskkill, ["/PID", String(pid), "/T", "/F"]);
      run(t.schtasks, ["/Create", "/TN", name, "/XML", definition, "/F"]);
      created = true;
      run(t.schtasks, ["/Run", "/TN", name]);
    } catch {
      if (old === null) {
        if (prev !== null && was.state === TASK_RUNNING) answers(run, t.schtasks, ["/Run", "/TN", name]);
        return { files: [f.launcher], commands, manager: null, unreachable: f.launcher.path };
      }
      // Restore the previous launcher and, if `/Create /F` already replaced the task
      // definition, re-register the previous task XML before running it again so the
      // task definition and launcher file never drift out of sync.
      writeFileSync(f.launcher.path, old);
      if (created) {
        const prevNode = launched(old)?.node;
        if (prevNode && unsafeWord([prevNode]) === undefined) {
          writeFileSync(
            definition,
            taskXmlBytes(
              taskXml({ description: o.description, user, node: prevNode, launcher: f.launcher.path, conhost }),
            ),
          );
          answers(run, t.schtasks, ["/Create", "/TN", name, "/XML", definition, "/F"]);
        }
      }
      answers(run, t.schtasks, ["/Run", "/TN", name]);
      return { files: [f.launcher], commands, manager: null, unreachable: f.launcher.path, restored: true };
    } finally {
      if (wroteDef) rmSync(definition, { force: true });
    }
    return { files: [f.launcher], commands, manager: "schtasks" };
  }
  return { files: [], commands, manager: null };
}

/** What a look at the service finds. */
export interface ServiceState {
  /** The manager that can be asked here; null where this platform has none, and where
   *  the one it has can't be asked from this process (no `launchctl` to run; no systemd
   *  user manager to reach: a container, WSL without systemd, a shell with no session;
   *  no PowerShell that answers about Task Scheduler). */
  manager: "launchd" | "systemd" | "schtasks" | null;
  /** Where its file is, or would be. */
  file: string | null;
  /** The file is there. */
  installed: boolean;
  /** The manager has the service now (launchd: in either domain; systemd: active;
   *  Task Scheduler: the task is running). */
  loaded: boolean;
  /** The program and arguments the file names; null when there is no file or it has none. */
  argv: string[] | null;
  /** The process the manager runs for it now; null when it runs none (or won't say). */
  pid: number | null;
}

const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** One systemd argument as `sd` quoted it, back. */
const unsd = (s: string) => s.replace(/\\(.)/g, "$1").replace(/%%/g, "%");

/** The program and its arguments a service file names, as `serviceFiles` wrote them: a
 *  plist's ProgramArguments, a unit's ExecStart, what a Windows launcher runs. Null when
 *  the text has none of them. */
export function serviceArgv(text: string): string[] | null {
  const plist = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  if (plist !== undefined)
    return [...plist.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unxml(m[1] as string));
  const launcher = launched(text);
  if (launcher) return launcher.argv;
  const unit = /^ExecStart=(.*)$/m.exec(text)?.[1];
  if (unit === undefined) return null;
  return [...unit.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => unsd(m[1] as string));
}

/** The environment a service file gives its process, as `serviceFiles` wrote it and as
 *  a person may have added to it by hand: a plist's EnvironmentVariables, a unit's
 *  `Environment=` lines (each assignment quoted or bare), a Windows launcher's `env`.
 *  SESSIONPIPE_SERVICE is among them. Null when the text is none of those files. */
export function serviceEnvironment(text: string): Record<string, string> | null {
  const plist = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1];
  if (plist !== undefined)
    return Object.fromEntries(
      [...plist.matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)].map((m) => [
        unxml(m[1] as string),
        unxml(m[2] as string),
      ]),
    );
  const launcher = launched(text);
  if (launcher) return { SESSIONPIPE_SERVICE: "schtasks", ...launcher.env };
  if (!/^ExecStart=/m.test(text)) return null;
  const env: Record<string, string> = {};
  // One line may hold several assignments, and systemd lets the quotes go round all of
  // one or only its value: `"A=x y"`, `A="x y"`, `A=x`.
  for (const l of text.matchAll(/^Environment=(.*)$/gm))
    for (const word of (l[1] as string).matchAll(/(?:"(?:[^"\\]|\\.)*"|[^\s"])+/g)) {
      const pair = word[0]
        .replace(/"((?:[^"\\]|\\.)*)"/g, (_quoted, inner: string) => inner.replace(/\\(.)/g, "$1"))
        .replace(/%%/g, "%");
      const eq = pair.indexOf("=");
      if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  return env;
}

/** A service file's ProgramArguments or ExecStart, read from disk; null when it can't be. */
function argvOf(file: string): string[] | null {
  const text = textOf(file);
  return text === null ? null : serviceArgv(text);
}

/** A command that could not be started at all (no such program, not allowed), as
 *  `execFileSync` says it: an error with a code, where one that ran and said no has an
 *  exit status. */
const notRun = (e: unknown): boolean => typeof (e as { code?: unknown } | null)?.code === "string";

/** Whether this platform's manager has the service now. A look only: nothing is
 *  written, started or stopped (`launchctl print`; `systemctl --user is-active`, and
 *  where that says no, `systemctl --user show` to learn whether systemd answered at all;
 *  on Windows one PowerShell script that reads the task and the process list). */
export function serviceState(o: UninstallOptions): ServiceState {
  const f = serviceFiles({ ...o, description: "", argv: [], logPath: "" });
  const platform = o.platform ?? process.platform;
  const uid = o.uid ?? String(process.getuid?.() ?? "");
  const exec = o.exec ?? execQuiet;
  if (platform === "darwin") {
    // "Not loaded" is launchctl's answer; a launchctl that can't be run answers nothing.
    let asked = true;
    // What launchd prints of a service it has; null for one it doesn't.
    const has = (target: string): string | null => {
      try {
        return exec("launchctl", ["print", target]);
      } catch (e) {
        if (notRun(e)) asked = false;
        return null;
      }
    };
    const said = has(`gui/${uid}/${o.label}`) ?? has(`user/${uid}/${o.label}`);
    return {
      manager: asked ? "launchd" : null,
      file: f.plist.path,
      installed: existsSync(f.plist.path),
      loaded: said !== null,
      argv: argvOf(f.plist.path),
      // launchd prints `pid = <n>` only for a service whose process is running.
      pid: pidIn(/^\s*pid = (\d+)$/m.exec(said ?? "")?.[1]),
    };
  }
  if (platform === "linux") {
    const loaded = answers(exec, "systemctl", ["--user", "is-active", o.unit]);
    // `is-active` fails alike for a unit that isn't running and for a user manager that
    // can't be reached; the manager's own version is something only a reachable one says.
    const reachable = loaded || answers(exec, "systemctl", ["--user", "show", "--property=Version"]);
    let main: string | undefined;
    if (loaded)
      try {
        main = exec("systemctl", ["--user", "show", o.unit, "--property=MainPID", "--value"]).trim();
      } catch {}
    return {
      manager: reachable ? "systemd" : null,
      file: f.unit.path,
      installed: existsSync(f.unit.path),
      loaded,
      argv: argvOf(f.unit.path),
      pid: pidIn(main),
    };
  }
  if (platform === "win32") {
    let seen: TaskLook | null = null;
    try {
      seen = taskLook(exec, o.shell ?? process.env, o.label, f.launcher.path);
    } catch {}
    return {
      manager: seen ? "schtasks" : null,
      file: f.launcher.path,
      installed: existsSync(f.launcher.path) || (seen !== null && seen.state !== null),
      loaded: seen?.state === TASK_RUNNING,
      argv: argvOf(f.launcher.path),
      pid: seen?.daemon ?? null,
    };
  }
  return { manager: null, file: null, installed: false, loaded: false, argv: null, pid: null };
}

/** A process id as a manager printed it; null for none (systemd prints 0) or anything else. */
const pidIn = (s: string | undefined): number | null => (s && /^[1-9]\d*$/.test(s) ? Number(s) : null);

export interface UninstallOptions {
  label: string;
  unit: string;
  home?: string;
  dryRun?: boolean;
  exec?: Exec;
  platform?: NodeJS.Platform;
  uid?: string;
  /** Windows: the environment that says where Windows is; this process's own by default. */
  shell?: NodeJS.ProcessEnv;
}

/** Stop the service and remove its file, where this platform has one; nothing where
 *  there is none. A manager that says it wasn't loaded is no failure. */
export function uninstallService(o: UninstallOptions): { files: string[]; commands: string[] } {
  const f = serviceFiles({ ...o, description: "", argv: [], logPath: "" });
  const platform = o.platform ?? process.platform;
  const uid = o.uid ?? String(process.getuid?.() ?? "");
  const commands: string[] = [];
  const files: string[] = [];
  const real = o.exec ?? execQuiet;
  const run = (cmd: string, args: string[]) => {
    commands.push(line(cmd, args));
    if (o.dryRun) return;
    try {
      real(cmd, args);
    } catch {}
  };
  const remove = (file: string) => {
    files.push(file);
    if (!o.dryRun) unlinkSync(file);
  };
  if (platform === "darwin" && existsSync(f.plist.path)) {
    run("launchctl", ["bootout", `gui/${uid}/${o.label}`]);
    run("launchctl", ["bootout", `user/${uid}/${o.label}`]);
    remove(f.plist.path);
  }
  if (platform === "linux" && existsSync(f.unit.path)) {
    run("systemctl", ["--user", "disable", "--now", o.unit]);
    remove(f.unit.path);
    run("systemctl", ["--user", "daemon-reload"]);
  }
  if (platform === "win32" && existsSync(f.launcher.path)) {
    const shell = o.shell ?? process.env;
    const t = tools(shell);
    let seen: TaskLook | null = null;
    if (!o.dryRun)
      try {
        seen = taskLook(real, shell, o.label, f.launcher.path);
      } catch {}
    const launchers = seen?.launchers ?? [];
    for (const pid of launchers) run(t.taskkill, ["/PID", String(pid), "/T", "/F"]);
    const endArgs = ["/End", "/TN", taskName(o.label)];
    commands.push(line(t.schtasks, endArgs));
    let ended = true;
    if (!o.dryRun) {
      try {
        real(t.schtasks, endArgs);
      } catch {
        ended = false;
      }
    }
    if (!ended && seen && !launchers.length)
      for (const pid of seen.conhosts) run(t.taskkill, ["/PID", String(pid), "/T", "/F"]);
    const delArgs = ["/Delete", "/TN", taskName(o.label), "/F"];
    commands.push(line(t.schtasks, delArgs));
    if (!o.dryRun) {
      try {
        real(t.schtasks, delArgs);
      } catch (e) {
        if (seen?.state !== null && !taskMissing(e)) throw e;
      }
    }
    remove(f.launcher.path);
    if (!o.dryRun) rmSync(path.join(path.dirname(f.launcher.path), `${o.label}.xml`), { force: true });
    // Best-effort (windows.ts): where the folder can't be removed it stays, empty.
    run(t.powershell, [...POWERSHELL, folderRemoveScript()]);
  }
  return { files, commands };
}
