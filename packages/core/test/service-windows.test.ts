// SPDX-License-Identifier: Apache-2.0
// sessionpipe-core/service on Windows: the scheduled task and its launcher, as text (the
// snapshots below are the whole file), and installing, looking at and removing them with a
// stand-in for schtasks, taskkill and PowerShell, in a temp home. Nothing here runs Task
// Scheduler. The launcher is a Node script, so it is run for real, on whatever this is.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installService,
  serviceArgv,
  serviceEnvironment,
  serviceFiles,
  serviceState,
  taskName,
  uninstallService,
} from "../src/service/index.js";
import {
  folderRemoveScript,
  launched,
  launcherText,
  lookScript,
  parseProcs,
  system32,
  taskArguments,
  taskProcs,
  taskXml,
  taskXmlBytes,
  unsafeWord,
} from "../src/service/windows.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "sp-task-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const NODE = "C:\\Program Files\\nodejs\\node.exe";
const SPEC = {
  label: "org.sessionpipe.gui",
  unit: "sessionpipe-gui.service",
  description: "sessionpipe board",
  argv: [NODE, "C:\\gui\\server.js", "--port", "7373"],
  env: { NODE_ENV: "production", SP_NOTE: 'a "quoted" 100% & more' },
  logPath: "C:\\logs\\a&b.log",
  node: NODE,
};
const NAMES = { label: SPEC.label, unit: SPEC.unit };
const SYS = "C:\\Windows\\System32";
const launcher = () => path.join(home, "AppData", "Local", "sessionpipe", "service", "org.sessionpipe.gui.cjs");

/** Task Scheduler and the process list, stood in: `state` is what the look prints, `procs`
 *  what it writes (a string: as it is, a file cut short); `refuse` names the schtasks verbs that fail. Remembers what was run,
 *  each program by its file name and each script by which one it is. */
function windows(o: { state?: number | string; procs?: unknown; refuse?: string[]; noPowerShell?: boolean } = {}) {
  const ran: string[] = [];
  const written: Record<string, Buffer> = {};
  const exec = (cmd: string, args: string[]): string => {
    const script = args.at(-1) as string;
    if (cmd === `${SYS}\\WindowsPowerShell\\v1.0\\powershell.exe`) {
      expect(args.slice(0, -1)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
      const file = /-LiteralPath '([^']+)'/.exec(script)?.[1];
      ran.push(file ? "powershell <look>" : "powershell <folder>");
      if (o.noPowerShell) throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      if (!file) return "";
      writeFileSync(file, `\uFEFF${typeof o.procs === "string" ? o.procs : JSON.stringify(o.procs ?? [])}\r\n`);
      return `${o.state ?? "none"}\r\n`;
    }
    expect(path.win32.dirname(cmd)).toBe(SYS);
    ran.push([path.win32.basename(cmd), ...args].join(" "));
    const xml = args[args.indexOf("/XML") + 1] as string;
    if (args.includes("/XML")) written[xml] = readFileSync(xml);
    if (o.refuse?.includes(args[0] as string)) throw new Error("ERROR: Access is denied.");
    return "";
  };
  return { ran, written, exec, shell: { USERDOMAIN: "DESK", USERNAME: "misha" } };
}

describe("the launcher", () => {
  it("is a script with the service on one line, and reads back as it was written", () => {
    const f = serviceFiles({ ...SPEC, home }).launcher;
    expect(f.path).toBe(launcher());
    expect(f.text).toBe(`// sessionpipe board
// Written by sessionpipe; Task Scheduler runs it at logon as \\sessionpipe\\org.sessionpipe.gui, with no
// window. It runs the service below, appends its output to the log (rotating at 5 MiB),
// starts it again at once on an update (75) and with backoff (5 s to 60 s) on rapid
// failures or repeated 75s, and ends when it exits 0.
const service = {"label":"org.sessionpipe.gui","node":"C:\\\\Program Files\\\\nodejs\\\\node.exe","argv":["C:\\\\Program Files\\\\nodejs\\\\node.exe","C:\\\\gui\\\\server.js","--port","7373"],"env":{"NODE_ENV":"production","SP_NOTE":"a \\"quoted\\" 100% & more"},"log":"C:\\\\logs\\\\a&b.log"};
const { spawn } = require("node:child_process");
const { closeSync, openSync, renameSync, statSync } = require("node:fs");
const BASE_MS = 5000;
const HEALTHY_MS = 60000;
const MAX_LOG = 5242880;
let child = null;
let timer = null;
let stopping = false;
let fails = 0;
let rapid75 = 0;
const stop = () => {
  stopping = true;
  if (timer) clearTimeout(timer);
  if (child) try { child.kill(); } catch {}
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
const buildEnv = () => {
  const env = { ...process.env };
  const extra = { ...service.env, SESSIONPIPE_SERVICE: "schtasks:" + process.pid };
  for (const [k, v] of Object.entries(extra)) {
    if (process.platform === "win32") {
      const low = k.toLowerCase();
      for (const ek of Object.keys(env)) if (ek.toLowerCase() === low) delete env[ek];
    }
    env[k] = v;
  }
  return env;
};
const start = () => {
  timer = null;
  let log = "ignore";
  try {
    if (statSync(service.log).size >= MAX_LOG) renameSync(service.log, service.log + ".1");
  } catch {}
  try {
    log = openSync(service.log, "a", 0o600);
  } catch {}
  const startedAt = Date.now();
  let c;
  try {
    c = spawn(service.argv[0], service.argv.slice(1), {
      env: buildEnv(),
      stdio: ["ignore", log, log],
      windowsHide: true,
    });
  } catch {
    if (log !== "ignore") try { closeSync(log); } catch {}
    fails = Math.min(fails + 1, 5);
    timer = setTimeout(start, Math.min(BASE_MS * (1 << (fails - 1)), BASE_MS * 12));
    return;
  }
  if (log !== "ignore") try { closeSync(log); } catch {}
  child = c;
  let done = false;
  const ended = (code) => {
    if (done) return;
    done = true;
    if (child === c) child = null;
    if (stopping) return;
    if (Date.now() - startedAt >= HEALTHY_MS) {
      fails = 0;
      rapid75 = 0;
    }
    if (code === 0) process.exit(0);
    if (code === 75 && rapid75 === 0) {
      rapid75 = 1;
      fails = 0;
      timer = setTimeout(start, 0);
      return;
    }
    fails = Math.min(fails + 1, 5);
    timer = setTimeout(start, Math.min(BASE_MS * (1 << (fails - 1)), BASE_MS * 12));
  };
  c.once("exit", ended);
  c.once("error", () => ended(1));
};
start();
`);
    expect(serviceArgv(f.text)).toEqual(SPEC.argv);
    expect(serviceEnvironment(f.text)).toEqual({ SESSIONPIPE_SERVICE: "schtasks", ...SPEC.env });
    expect(launched(f.text)).toEqual({
      label: SPEC.label,
      node: NODE,
      argv: SPEC.argv,
      env: SPEC.env,
      log: SPEC.logPath,
    });
    // The node that runs this, where none is named; no environment where none is given.
    const plain = serviceFiles({ ...NAMES, description: "two\nlines", argv: ["x"], logPath: "l", home }).launcher;
    expect(plain.text.startsWith("// two lines\n")).toBe(true);
    expect(launched(plain.text)).toMatchObject({ node: process.execPath, env: {} });
  });

  it("a text that isn't one reads as none", () => {
    const line = (service: unknown) => `const service = ${JSON.stringify(service)};\n`;
    const good = { label: "l", node: "n", argv: ["a"], log: "x" };
    expect(launched(line(good))).toEqual({ ...good, env: {} });
    // A variable that isn't text is left out; a person's own edit of the rest reads as none.
    expect(launched(line({ ...good, env: { A: "1", B: 2 } }))?.env).toEqual({ A: "1" });
    expect(launched("")).toBeNull();
    expect(launched("const service = {not json};\n")).toBeNull();
    expect(launched(line({ ...good, label: 1 }))).toBeNull();
    expect(launched(line({ ...good, node: null }))).toBeNull();
    expect(launched(line({ ...good, log: [] }))).toBeNull();
    expect(launched(line({ ...good, argv: "a" }))).toBeNull();
    expect(launched(line({ ...good, argv: ["a", 1] }))).toBeNull();
    expect(serviceArgv(line({ ...good, argv: "a" }))).toBeNull();
    expect(serviceEnvironment(line({ ...good, argv: "a" }))).toBeNull();
  });

  /** A stand-in service: writes who started it, then exits with the next code in `codes`. */
  const standIn = (dir: string) => {
    const script = path.join(dir, "service.js");
    writeFileSync(
      script,
      `const fs = require("node:fs");
const codes = fs.readFileSync(${JSON.stringify(path.join(dir, "codes"))}, "utf8").trim().split(" ");
fs.writeFileSync(${JSON.stringify(path.join(dir, "codes"))}, codes.slice(1).join(" "));
console.log(JSON.stringify({ via: process.env.SESSIONPIPE_SERVICE, ppid: process.ppid, note: process.env.SP_NOTE, home: process.env.SP_KEPT, argv: process.argv.slice(2) }));
console.error("exits " + codes[0]);
process.exit(Number(codes[0]));
`,
    );
    return script;
  };
  const run = (file: string, env: NodeJS.ProcessEnv = {}) =>
    new Promise<{ code: number | null; pid: number }>((resolve) => {
      const child = spawn(process.execPath, [file], { env: { ...process.env, ...env }, stdio: "ignore" });
      child.on("exit", (code) => resolve({ code, pid: child.pid as number }));
    });

  it("runs the service with its environment, appends its output, and starts it again on 75 and on a failure", async () => {
    const script = standIn(home);
    writeFileSync(path.join(home, "codes"), "75 3 0");
    const log = path.join(home, "service.log");
    writeFileSync(log, "kept\n");
    const file = path.join(home, "launcher.cjs");
    writeFileSync(
      file,
      launcherText({
        description: "a test",
        label: "org.sessionpipe.test",
        node: process.execPath,
        argv: [process.execPath, script, "a b", "100%"],
        env: { SP_NOTE: 'a "quoted" 100% & more' },
        log,
      }).replace("5000", "50"),
    );
    const { code, pid } = await run(file, { SP_KEPT: "the task's own", SP_NOTE: "replaced" });
    expect(code).toBe(0);
    const lines = readFileSync(log, "utf8").trim().split(/\r?\n/);
    expect(lines[0]).toBe("kept");
    expect(lines.filter((l) => l.startsWith("exits"))).toEqual(["exits 75", "exits 3", "exits 0"]);
    const starts = lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    expect(starts).toHaveLength(3);
    // The launcher names itself by its pid, which is the parent of what it runs.
    for (const s of starts)
      expect(s).toEqual({
        via: `schtasks:${pid}`,
        ppid: pid,
        note: 'a "quoted" 100% & more',
        home: "the task's own",
        argv: ["a b", "100%"],
      });
  }, 30_000);

  it("a log that can't be opened loses the output and nothing else; a program that can't be started is tried again", async () => {
    const script = standIn(home);
    writeFileSync(path.join(home, "codes"), "0");
    const text = (program: string) =>
      launcherText({
        description: "a test",
        label: "org.sessionpipe.test",
        node: process.execPath,
        argv: [program, script],
        env: {},
        log: path.join(home, "no-such-folder", "service.log"),
      }).replace("5000", "50");
    const file = path.join(home, "launcher.cjs");
    writeFileSync(file, text(process.execPath));
    expect((await run(file)).code).toBe(0);
    expect(readFileSync(path.join(home, "codes"), "utf8")).toBe("");
    expect(existsSync(path.join(home, "no-such-folder"))).toBe(false);
    // No such program: several rounds later it is still trying, and has not ended.
    writeFileSync(file, text(path.join(home, "no-such-program")));
    const child = spawn(process.execPath, [file], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 500));
    expect(child.exitCode).toBeNull();
    child.kill();
  }, 30_000);

  it("backs off on rapid failures and repeated rapid exit 75s, and rotates an oversized log", async () => {
    const script = path.join(home, "stamp.js");
    writeFileSync(
      script,
      `const fs = require("node:fs");
const codes = fs.readFileSync(${JSON.stringify(path.join(home, "codes"))}, "utf8").trim().split(" ");
fs.writeFileSync(${JSON.stringify(path.join(home, "codes"))}, codes.slice(1).join(" "));
console.log(Date.now());
process.exit(Number(codes[0]));
`,
    );
    // Two rapid 75s followed by a failure and then 0: first 75 is immediate, second 75
    // backs off by BASE_MS (80 ms), then the failure backs off by 2*BASE_MS (160 ms).
    writeFileSync(path.join(home, "codes"), "75 75 1 0");
    const log = path.join(home, "rotate.log");
    const big = `${"x".repeat(120)}\n`;
    writeFileSync(log, big);
    const file = path.join(home, "launcher.cjs");
    writeFileSync(
      file,
      launcherText({
        description: "backoff test",
        label: "org.sessionpipe.test",
        node: process.execPath,
        argv: [process.execPath, script],
        env: {},
        log,
      })
        .replace("BASE_MS = 5000", "BASE_MS = 80")
        .replace("MAX_LOG = 5242880", "MAX_LOG = 100"),
    );
    const { code } = await run(file);
    expect(code).toBe(0);
    // Oversized log was rotated to .1 on first start, and the fresh log holds all 4 runs.
    expect(readFileSync(`${log}.1`, "utf8")).toBe(big);
    const times = readFileSync(log, "utf8").trim().split(/\r?\n/).map(Number);
    expect(times).toHaveLength(4);
    // Repeated rapid exit 75 backed off by ~BASE_MS; subsequent failure doubled to ~2*BASE_MS.
    expect((times[2] as number) - (times[1] as number)).toBeGreaterThanOrEqual(60);
    expect((times[3] as number) - (times[2] as number)).toBeGreaterThanOrEqual(130);
  }, 30_000);

  it("neutralizes Unicode line terminators in label comments and round-trips U+2028/U+2029 in service JSON", async () => {
    const script = standIn(home);
    writeFileSync(path.join(home, "codes"), "0");
    const maliciousLabel = "org.sessionpipe.x\u2028process.exit(42)";
    const text = launcherText({
      description: "line\u2028break\u2029desc",
      label: maliciousLabel,
      node: process.execPath,
      argv: [process.execPath, script, "arg\u2028one\u2029two"],
      env: { SP_NOTE: "env\u2028val\u2029end" },
      log: path.join(home, "u2028.log"),
    });
    // The comment header must not contain raw U+2028/U+2029 line terminators.
    const commentLines = text.split("\n").slice(0, 5).join("\n");
    expect(commentLines).not.toMatch(/[\u2028\u2029]/);
    // The JSON line escapes U+2028/U+2029 so launched(), serviceArgv(), and serviceEnvironment() round-trip cleanly.
    expect(launched(text)).toEqual({
      label: maliciousLabel,
      node: process.execPath,
      argv: [process.execPath, script, "arg\u2028one\u2029two"],
      env: { SP_NOTE: "env\u2028val\u2029end" },
      log: path.join(home, "u2028.log"),
    });
    expect(serviceArgv(text)).toEqual([process.execPath, script, "arg\u2028one\u2029two"]);
    expect(serviceEnvironment(text)).toEqual({ SESSIONPIPE_SERVICE: "schtasks", SP_NOTE: "env\u2028val\u2029end" });
    // Executing the generated launcher does NOT run injected `process.exit(42)` — it runs the service and exits 0.
    const file = path.join(home, "safe-u2028.cjs");
    writeFileSync(file, text);
    expect((await run(file)).code).toBe(0);
  }, 30_000);
});

describe("the task", () => {
  it("its name, and the definition schtasks takes, whole", () => {
    expect(taskName("org.sessionpipe.gui")).toBe("\\sessionpipe\\org.sessionpipe.gui");
    const file = "C:\\Users\\Misha K\\AppData\\Local\\sessionpipe\\service\\org.sessionpipe.gui.cjs";
    expect(taskArguments("C:\\node\\node.exe", "C:\\s\\l.cjs")).toBe("--headless C:\\node\\node.exe C:\\s\\l.cjs");
    expect(taskArguments("C:\\Program Files\\node\\", "C:\\s\\l.cjs")).toBe(
      '--headless "C:\\Program Files\\node\\\\" C:\\s\\l.cjs',
    );
    expect(taskArguments("C:\\Program Files\\node\\\\", "C:\\s\\l.cjs")).toBe(
      '--headless "C:\\Program Files\\node\\\\\\\\" C:\\s\\l.cjs',
    );
    // Linear-time trailing-backslash quoting: no ReDoS on pathological inputs.
    const t0 = performance.now();
    expect(taskArguments(` ${"\\".repeat(10_000)}a`, "C:\\s\\l.cjs")).toContain('a"');
    expect(performance.now() - t0).toBeLessThan(20);
    const xml = taskXml({ description: 'a <board> & "more"\nhere', user: "DESK\\misha", node: NODE, launcher: file });
    expect(xml).toBe(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>a &lt;board&gt; &amp; &quot;more&quot; here</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>DESK\\misha</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>DESK\\misha</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>C:\\Windows\\System32\\conhost.exe</Command>
      <Arguments>--headless &quot;C:\\Program Files\\nodejs\\node.exe&quot; &quot;C:\\Users\\Misha K\\AppData\\Local\\sessionpipe\\service\\org.sessionpipe.gui.cjs&quot;</Arguments>
      <WorkingDirectory>C:\\Users\\Misha K\\AppData\\Local\\sessionpipe\\service</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`);
    expect(
      taskXml({ description: "d", user: "u", node: NODE, launcher: file, conhost: "D:\\Win\\System32\\conhost.exe" }),
    ).toContain("<Command>D:\\Win\\System32\\conhost.exe</Command>");
    // UTF-16 with a byte-order mark, and Windows line ends (CRLF-idempotent).
    const bytes = taskXmlBytes("a\nb");
    expect([...bytes]).toEqual([0xff, 0xfe, 0x61, 0, 0x0d, 0, 0x0a, 0, 0x62, 0]);
    expect([...taskXmlBytes("a\r\nb")]).toEqual([...bytes]);
  });

  it("a path the command line can't carry is named", () => {
    expect(unsafeWord(["C:\\node.exe", "C:\\a b\\l.cjs", "C:\\R&D\\x^y"])).toBeUndefined();
    expect(unsafeWord(["C:\\node.exe", 'C:\\a"b'])).toBe('C:\\a"b');
    expect(unsafeWord(["C:\\100%\\node.exe"])).toBe("C:\\100%\\node.exe");
    expect(unsafeWord(["a", "b\nc"])).toBe("b\nc");
    expect(unsafeWord(["a", "b\0c"])).toBe("b\0c");
    expect(unsafeWord(["a", "b\tc"])).toBe("b\tc");
    expect(unsafeWord(["a", "b\u2028c"])).toBe("b\u2028c");
    expect(unsafeWord(["a", "b\u2029c"])).toBe("b\u2029c");
    expect(unsafeWord(["a", ""])).toBe("");
  });

  it("Windows' own programs are named in full, under the system root the shell names", () => {
    expect(system32({}, "schtasks.exe")).toBe("C:\\Windows\\System32\\schtasks.exe");
    expect(system32({ SystemRoot: "D:\\WINNT" }, "a", "b.exe")).toBe("D:\\WINNT\\System32\\a\\b.exe");
    // Whatever the case of the name; a value that is no full path on a drive doesn't count.
    expect(system32({ SYSTEMROOT: "E:/Win" }, "x.exe")).toBe("E:\\Win\\System32\\x.exe");
    expect(system32({ SystemRoot: "Windows", windir: "F:\\W" }, "x.exe")).toBe("F:\\W\\System32\\x.exe");
    expect(system32({ SystemRoot: undefined, windir: "..\\W" }, "x.exe")).toBe("C:\\Windows\\System32\\x.exe");
  });

  it("the scripts PowerShell is given", () => {
    expect(lookScript("org.sessionpipe.o'k", "C:\\t\\it's.json")).toBe(
      "$ErrorActionPreference='Stop';" +
        "try{$t=Get-ScheduledTask -TaskPath '\\sessionpipe\\'|Where-Object{$_.TaskName -eq 'org.sessionpipe.o''k'}}catch{if($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*'){throw};$t=$null};" +
        "Get-CimInstance Win32_Process|Select-Object ProcessId,ParentProcessId,Name,CommandLine|ConvertTo-Json -Compress|Out-File -Encoding utf8 -LiteralPath 'C:\\t\\it''s.json';" +
        "if($t){[int]$t.State}else{'none'}",
    );
    // PowerShell metacharacters ($, `, &, (), [], spaces) stay literal inside single quotes,
    // and PowerShell 5.1 curly single quotes (U+2018..U+201B) are doubled so they cannot break out.
    const tricky = lookScript("org.sessionpipe.a\u2019b$c`d&e(1)", "C:\\Users\\O\u2018Brien & Co (1)\\[t]\\$p.json");
    expect(tricky).toContain("-eq 'org.sessionpipe.a\u2019\u2019b$c`d&e(1)'");
    expect(tricky).toContain("-LiteralPath 'C:\\Users\\O\u2018\u2018Brien & Co (1)\\[t]\\$p.json'");
    expect(folderRemoveScript()).toBe(
      "$ErrorActionPreference='Stop';" +
        "try{$t=Get-ScheduledTask -TaskPath '\\sessionpipe\\'}catch{if($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*'){throw};$t=$null};" +
        "if($t){exit 0};" +
        "$s=New-Object -ComObject Schedule.Service;$s.Connect();$s.GetFolder('\\').DeleteFolder('sessionpipe',0)",
    );
  });
});

const L = "C:\\Users\\Misha K\\AppData\\Local\\sessionpipe\\service\\org.sessionpipe.gui.cjs";
/** The processes of a task that is running, as PowerShell writes them. */
const RUNNING = [
  { ProcessId: 4, ParentProcessId: 0, Name: "System", CommandLine: null },
  {
    ProcessId: 900,
    ParentProcessId: 700,
    Name: "conhost.exe",
    CommandLine: `"conhost.exe" --headless "${NODE}" "${L}"`,
  },
  { ProcessId: 910, ParentProcessId: 900, Name: "node.exe", CommandLine: `"${NODE}" "${L}"` },
  { ProcessId: 920, ParentProcessId: 910, Name: "node.exe", CommandLine: `"${NODE}" C:\\gui\\server.js --port 7373` },
  { ProcessId: 930, ParentProcessId: 920, Name: "claude.exe", CommandLine: "claude -p" },
];

describe("the processes a task started", () => {
  it("are read as PowerShell wrote them: many, one, or none that counts", () => {
    expect(parseProcs(`\uFEFF${JSON.stringify(RUNNING)}`)).toEqual([
      { pid: 4, ppid: 0, name: "System", line: "" },
      { pid: 900, ppid: 700, name: "conhost.exe", line: `"conhost.exe" --headless "${NODE}" "${L}"` },
      { pid: 910, ppid: 900, name: "node.exe", line: `"${NODE}" "${L}"` },
      { pid: 920, ppid: 910, name: "node.exe", line: `"${NODE}" C:\\gui\\server.js --port 7373` },
      { pid: 930, ppid: 920, name: "claude.exe", line: "claude -p" },
    ]);
    // One process is one object, not a list; an entry with no id is left out.
    expect(parseProcs('{"ProcessId":7,"ParentProcessId":1}')).toEqual([{ pid: 7, ppid: 1, name: "", line: "" }]);
    expect(parseProcs('[null,{"Name":"x"},{"ProcessId":"7"}]')).toEqual([]);
    expect(() => parseProcs("")).toThrow();
  });

  it("the headless conhost and the launcher are the task's, and what the launcher runs is the daemon", () => {
    const all = parseProcs(JSON.stringify(RUNNING));
    expect(taskProcs(all, L, NODE)).toEqual({ roots: [900, 910], conhosts: [900], launchers: [910], daemon: 920 });
    // Windows reads a path whatever its case, with either slash.
    expect(taskProcs(all, L.toUpperCase().replace(/\\/g, "/"), NODE.toLowerCase())).toEqual({
      roots: [900, 910],
      conhosts: [900],
      launchers: [910],
      daemon: 920,
    });
    // After `schtasks /End` conhost is gone and the launcher is still there.
    expect(taskProcs(all.slice(2), L, NODE)).toEqual({ roots: [910], conhosts: [], launchers: [910], daemon: 920 });
    // Between two runs of the service the launcher runs nothing.
    expect(taskProcs(all.slice(0, 3), L, NODE)).toEqual({
      roots: [900, 910],
      conhosts: [900],
      launchers: [910],
      daemon: null,
    });
    // With no launcher file to say which node runs it, only conhost is told to be ours.
    expect(taskProcs(all, L, null)).toEqual({ roots: [900], conhosts: [900], launchers: [], daemon: null });
    // Another label's task, an editor with the launcher open, another node on that file
    // with more words, and a conhost that isn't headless are nobody's to stop.
    const others = parseProcs(
      JSON.stringify([
        {
          ProcessId: 1,
          ParentProcessId: 0,
          Name: "conhost.exe",
          CommandLine: `conhost.exe --headless "${NODE}" "${L}2"`,
        },
        { ProcessId: 2, ParentProcessId: 0, Name: "notepad.exe", CommandLine: `notepad.exe "${L}"` },
        { ProcessId: 3, ParentProcessId: 0, Name: "node.exe", CommandLine: `"${NODE}" --inspect "${L}"` },
        { ProcessId: 5, ParentProcessId: 0, Name: "conhost.exe", CommandLine: `conhost.exe 0x4 "${L}"` },
        { ProcessId: 6, ParentProcessId: 0, Name: "node.exe", CommandLine: `"${L}"` },
        { ProcessId: 8, ParentProcessId: 2, Name: "node.exe", CommandLine: "" },
      ]),
    );
    expect(taskProcs(others, L, NODE)).toEqual({ roots: [], conhosts: [], launchers: [], daemon: null });
  });
});

describe("installing, looking and removing, with Task Scheduler stood in", () => {
  it("a dry run writes nothing and says the file and the commands", () => {
    const w = windows();
    const r = installService({ ...SPEC, home, dryRun: true, platform: "win32", exec: w.exec, shell: {} });
    expect(r).toEqual({
      files: [serviceFiles({ ...SPEC, home }).launcher],
      commands: [
        `${SYS}\\schtasks.exe /Create /TN \\sessionpipe\\org.sessionpipe.gui /XML ${path.join(path.dirname(launcher()), "org.sessionpipe.gui.xml")} /F`,
        `${SYS}\\schtasks.exe /Run /TN \\sessionpipe\\org.sessionpipe.gui`,
      ],
      manager: "schtasks",
    });
    expect(w.ran).toEqual([]);
    expect(existsSync(path.join(home, "AppData"))).toBe(false);
    expect(uninstallService({ ...NAMES, home, dryRun: true, platform: "win32", exec: w.exec })).toEqual({
      files: [],
      commands: [],
    });
  });

  it("nothing there: the launcher is written, the task registered for this user and run", () => {
    const w = windows();
    const r = installService({ ...SPEC, home, platform: "win32", exec: w.exec, shell: w.shell });
    expect(r).toMatchObject({ manager: "schtasks", files: [{ path: launcher() }] });
    const xml = path.join(path.dirname(launcher()), "org.sessionpipe.gui.xml");
    expect(w.ran).toEqual([
      "powershell <look>",
      `schtasks.exe /Create /TN \\sessionpipe\\org.sessionpipe.gui /XML ${xml} /F`,
      "schtasks.exe /Run /TN \\sessionpipe\\org.sessionpipe.gui",
    ]);
    expect(r.commands).toEqual(w.ran.slice(1).map((c) => `${SYS}\\${c}`));
    expect(readFileSync(launcher(), "utf8")).toBe(serviceFiles({ ...SPEC, home }).launcher.text);
    // The definition was there for schtasks to read, as UTF-16, and is gone again.
    const given = (w.written[xml] as Buffer).toString("utf16le");
    expect(given).toContain("<UserId>DESK\\misha</UserId>");
    expect(given).toContain(
      `&quot;${NODE}&quot; ${launcher().includes(" ") ? `&quot;${launcher()}&quot;` : launcher()}`,
    );
    expect(existsSync(xml)).toBe(false);
  });

  it("whose logon it is: explicit user wins, else shell domain+name, else USERNAME, else this account's", () => {
    const user = (o: { shell?: NodeJS.ProcessEnv; user?: string }) => {
      const w = windows();
      installService({ ...SPEC, ...o, home, platform: "win32", exec: w.exec, shell: o.shell ?? {} });
      return /<UserId>([^<]*)<\/UserId>/.exec((Object.values(w.written)[0] as Buffer).toString("utf16le"))?.[1];
    };
    expect(user({ shell: { USERDOMAIN: "DESK", USERNAME: "misha" }, user: "explicit" })).toBe("explicit");
    expect(user({ shell: { USERDOMAIN: "DESK", USERNAME: "misha" } })).toBe("DESK\\misha");
    expect(user({ shell: { userdomain: "DESK", username: "misha" } })).toBe("DESK\\misha");
    expect(user({ shell: { USERNAME: "misha" } })).toBe("misha");
    expect(user({ shell: { USERNAME: "misha" }, user: "given" })).toBe("given");
    expect(user({})).toBe(os.userInfo().username);
  });

  it("a task that is running is replaced: launcher stopped first, then task ended, registered and run", () => {
    mkdirSync(path.dirname(launcher()), { recursive: true });
    writeFileSync(launcher(), serviceFiles({ ...SPEC, home }).launcher.text);
    const procs = [
      {
        ProcessId: 900,
        ParentProcessId: 1,
        Name: "conhost.exe",
        CommandLine: `conhost.exe --headless "${NODE}" "${launcher()}"`,
      },
      { ProcessId: 910, ParentProcessId: 900, Name: "node.exe", CommandLine: `"${NODE}" "${launcher()}"` },
      { ProcessId: 920, ParentProcessId: 910, Name: "node.exe", CommandLine: "the service" },
    ];
    const w = windows({ state: 4, procs });
    const next = { ...SPEC, argv: [NODE, "C:\\gui2\\server.js"] };
    expect(installService({ ...next, home, platform: "win32", exec: w.exec, shell: w.shell }).manager).toBe("schtasks");
    // Launcher (910) is stopped directly before /End; conhost (900) is NOT passed to taskkill after /End.
    expect(w.ran.map((c) => c.split(" /XML")[0])).toEqual([
      "powershell <look>",
      "taskkill.exe /PID 910 /T /F",
      "schtasks.exe /End /TN \\sessionpipe\\org.sessionpipe.gui",
      "schtasks.exe /Create /TN \\sessionpipe\\org.sessionpipe.gui",
      "schtasks.exe /Run /TN \\sessionpipe\\org.sessionpipe.gui",
    ]);
    expect(serviceArgv(readFileSync(launcher(), "utf8"))).toEqual(next.argv);
    // A look at it: running, from that file, and the process the launcher runs.
    expect(serviceState({ ...NAMES, home, platform: "win32", exec: w.exec, shell: w.shell })).toEqual({
      manager: "schtasks",
      file: launcher(),
      installed: true,
      loaded: true,
      argv: next.argv,
      pid: 920,
    });
  });

  it("a process that is already gone, and a PowerShell that can't be asked, stop nothing from being placed", () => {
    const refusing = windows({
      state: 3,
      refuse: ["/End", "/PID"],
      procs: [RUNNING[1]].map((p) => ({ ...p, CommandLine: `conhost.exe --headless x "${launcher()}"` })),
    });
    expect(installService({ ...SPEC, home, platform: "win32", exec: refusing.exec, shell: {} }).manager).toBe(
      "schtasks",
    );
    expect(refusing.ran.map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual([
      "powershell <look>",
      "schtasks.exe /End",
      "taskkill.exe /PID",
      "schtasks.exe /Create",
      "schtasks.exe /Run",
    ]);
    // What runs isn't known: the task is still told to end, and the new one placed.
    for (const w of [windows({ noPowerShell: true }), windows({ state: "Running" })]) {
      expect(installService({ ...SPEC, home, platform: "win32", exec: w.exec, shell: {} }).manager).toBe("schtasks");
      expect(w.ran.map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual([
        "powershell <look>",
        "schtasks.exe /End",
        "schtasks.exe /Create",
        "schtasks.exe /Run",
      ]);
    }
  });

  it("a task schtasks won't take: restores launcher and previous task XML, and restarts identical running tasks", () => {
    const w = windows({ refuse: ["/Create"] });
    const r = installService({ ...SPEC, home, platform: "win32", exec: w.exec, shell: {} });
    expect(r).toMatchObject({ manager: null, unreachable: launcher() });
    expect(r.restored).toBeUndefined();
    expect(w.ran.at(-1)).toContain("schtasks.exe /Create");
    expect(existsSync(path.join(path.dirname(launcher()), "org.sessionpipe.gui.xml"))).toBe(false);
    // Another one with a new node, refused at /Run after /Create succeeded: restores BOTH
    // the previous launcher AND re-registers the previous task XML (with old node), then runs it.
    const old = readFileSync(launcher(), "utf8");
    const again = windows({ state: 3, refuse: ["/Run"] });
    const nextNode = "C:\\Program Files\\nodejs2\\node.exe";
    const next = { ...SPEC, node: nextNode, argv: [nextNode, "C:\\gui2\\server.js"] };
    expect(installService({ ...next, home, platform: "win32", exec: again.exec, shell: {} })).toMatchObject({
      manager: null,
      unreachable: launcher(),
      restored: true,
    });
    expect(readFileSync(launcher(), "utf8")).toBe(old);
    expect(again.ran.slice(-3).map((c) => c.split(" ")[1])).toEqual(["/Run", "/Create", "/Run"]);
    // The re-registered XML carries the PREVIOUS node, keeping task XML and .cjs in sync.
    const xmlPath = path.join(path.dirname(launcher()), "org.sessionpipe.gui.xml");
    expect((again.written[xmlPath] as Buffer).toString("utf16le")).toContain(`&quot;${NODE}&quot;`);
    // When previous launcher file wasn't parseable as a launcher, /Run failure still restores the file without throwing.
    writeFileSync(launcher(), "// custom\n");
    const custom = windows({ state: 3, refuse: ["/Run"] });
    expect(installService({ ...next, home, platform: "win32", exec: custom.exec, shell: {} })).toMatchObject({
      manager: null,
      unreachable: launcher(),
      restored: true,
    });
    expect(readFileSync(launcher(), "utf8")).toBe("// custom\n");
    // Re-installing an IDENTICAL launcher while task was running: if /Create fails after /End
    // stopped it, attempts /Run to bring the previously running service back up.
    writeFileSync(launcher(), old);
    const sameFail = windows({ state: 4, refuse: ["/Create"] });
    expect(installService({ ...SPEC, home, platform: "win32", exec: sameFail.exec, shell: {} })).toMatchObject({
      manager: null,
      unreachable: launcher(),
    });
    expect(sameFail.ran.slice(-2).map((c) => c.split(" ")[1])).toEqual(["/Create", "/Run"]);
    // XML write failure (e.g. destination path is a directory) restores the previous launcher.
    mkdirSync(xmlPath);
    try {
      const xmlFail = windows({ state: 3 });
      expect(installService({ ...next, home, platform: "win32", exec: xmlFail.exec, shell: {} })).toMatchObject({
        manager: null,
        unreachable: launcher(),
        restored: true,
      });
      expect(readFileSync(launcher(), "utf8")).toBe(old);
    } finally {
      rmSync(xmlPath, { recursive: true, force: true });
    }
  });

  it("a node, home, or label the task's command line can't carry: nothing is written or run, and why", () => {
    const w = windows();
    const r = installService({ ...SPEC, node: "C:\\100%\\node.exe", home, platform: "win32", exec: w.exec, shell: {} });
    expect(r).toEqual({
      files: [],
      commands: [],
      manager: null,
      why: 'a scheduled task can\'t carry "C:\\\\100%\\\\node.exe" on its command line (a quote, a % or a line end)',
    });
    expect(w.ran).toEqual([]);
    expect(existsSync(path.join(home, "AppData"))).toBe(false);
    // Label containing a Unicode line terminator (U+2028) is rejected before writing anything.
    const badLabel = installService({
      ...SPEC,
      label: "org.sessionpipe.x\u2028process.exit(42)",
      home,
      platform: "win32",
      exec: w.exec,
      shell: {},
    });
    expect(badLabel).toMatchObject({ files: [], commands: [], manager: null });
    expect(badLabel.why).toContain("can't carry");
    expect(existsSync(path.join(home, "AppData"))).toBe(false);
    // The node that runs this is the one named where none is.
    const { node: _node, ...plain } = SPEC;
    const mine = windows();
    installService({ ...plain, home, platform: "win32", exec: mine.exec, shell: {} });
    expect((Object.values(mine.written)[0] as Buffer).toString("utf16le")).toContain(
      /\s/.test(process.execPath) ? `&quot;${process.execPath}&quot;` : `--headless ${process.execPath} `,
    );
  });

  it("a look: no task, stopped task with missing launcher, ready task, and unreachable Task Scheduler", () => {
    const none = windows();
    expect(serviceState({ ...NAMES, home, platform: "win32", exec: none.exec, shell: {} })).toEqual({
      manager: "schtasks",
      file: launcher(),
      installed: false,
      loaded: false,
      argv: null,
      pid: null,
    });
    expect(none.ran).toEqual(["powershell <look>"]);
    // Stopped task registered in Task Scheduler even when launcher .cjs was deleted: installed is true so repair runs.
    const stoppedNoFile = windows({ state: 3 });
    expect(serviceState({ ...NAMES, home, platform: "win32", exec: stoppedNoFile.exec, shell: {} })).toEqual({
      manager: "schtasks",
      file: launcher(),
      installed: true,
      loaded: false,
      argv: null,
      pid: null,
    });
    installService({ ...SPEC, home, platform: "win32", exec: none.exec, shell: {} });
    const ready = windows({ state: 3 });
    expect(serviceState({ ...NAMES, home, platform: "win32", exec: ready.exec, shell: {} })).toMatchObject({
      manager: "schtasks",
      installed: true,
      loaded: false,
      argv: SPEC.argv,
      pid: null,
    });
    // The file, with the copy it names, is read all the same.
    for (const w of [windows({ noPowerShell: true }), windows({ state: "Ready" }), windows({ state: 4, procs: "{" })])
      expect(serviceState({ ...NAMES, home, platform: "win32", exec: w.exec, shell: {} })).toMatchObject({
        manager: null,
        installed: true,
        loaded: false,
        argv: SPEC.argv,
        pid: null,
      });
  });

  it("removing: stops launcher first, ends and deletes task, keeps launcher if /Delete fails", () => {
    const w = windows({
      state: 4,
      procs: [
        {
          ProcessId: 900,
          ParentProcessId: 1,
          Name: "conhost.exe",
          CommandLine: `conhost.exe --headless "${NODE}" "${launcher()}"`,
        },
        {
          ProcessId: 910,
          ParentProcessId: 900,
          Name: "node.exe",
          CommandLine: `"${NODE}" "${launcher()}"`,
        },
      ],
    });
    // No launcher: nobody asked for a service here, and nothing is asked or run.
    expect(uninstallService({ ...NAMES, home, platform: "win32", exec: w.exec, shell: {} })).toEqual({
      files: [],
      commands: [],
    });
    expect(w.ran).toEqual([]);
    installService({ ...SPEC, home, platform: "win32", exec: windows().exec, shell: {} });
    const staleXml = path.join(path.dirname(launcher()), "org.sessionpipe.gui.xml");
    writeFileSync(staleXml, "<Task/>");
    const dry = uninstallService({ ...NAMES, home, dryRun: true, platform: "win32", exec: w.exec, shell: {} });
    expect(dry.files).toEqual([launcher()]);
    expect(dry.commands.map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual([
      `${SYS}\\schtasks.exe /End`,
      `${SYS}\\schtasks.exe /Delete`,
      `${SYS}\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile`,
    ]);
    expect(w.ran).toEqual([]);
    expect(existsSync(launcher())).toBe(true);
    expect(existsSync(staleXml)).toBe(true);
    // If /Delete fails for an unexpected reason (e.g. Access is denied), throws and keeps launcher for retry.
    const denied = windows({ state: 4, refuse: ["/Delete"] });
    expect(() => uninstallService({ ...NAMES, home, platform: "win32", exec: denied.exec, shell: {} })).toThrow(
      "Access is denied",
    );
    expect(existsSync(launcher())).toBe(true);
    // Retrying when /Delete succeeds: kills launcher (910) first, ends & deletes task, removes launcher + stale XML.
    expect(uninstallService({ ...NAMES, home, platform: "win32", exec: w.exec, shell: {} }).files).toEqual([
      launcher(),
    ]);
    expect(w.ran).toEqual([
      "powershell <look>",
      "taskkill.exe /PID 910 /T /F",
      "schtasks.exe /End /TN \\sessionpipe\\org.sessionpipe.gui",
      "schtasks.exe /Delete /TN \\sessionpipe\\org.sessionpipe.gui /F",
      "powershell <folder>",
    ]);
    expect(existsSync(launcher())).toBe(false);
    expect(existsSync(staleXml)).toBe(false);
    // When task is already absent (state: "none") or /Delete reports missing without PowerShell, launcher still goes.
    installService({ ...SPEC, home, platform: "win32", exec: windows().exec, shell: {} });
    const alreadyGone = windows({ state: "none", refuse: ["/Delete"] });
    uninstallService({ ...NAMES, home, platform: "win32", exec: alreadyGone.exec, shell: {} });
    expect(existsSync(launcher())).toBe(false);
    // Fallback: no launcher PID known and /End fails -> kills conhost; /Delete reports task not found -> removes launcher.
    installService({ ...SPEC, home, platform: "win32", exec: windows().exec, shell: {} });
    const missingTask = windows({
      state: 4,
      procs: [
        {
          ProcessId: 900,
          ParentProcessId: 1,
          Name: "conhost.exe",
          CommandLine: `conhost.exe --headless other "${launcher()}"`,
        },
      ],
    });
    const missingExec = (cmd: string, args: string[]) => {
      if (args[0] === "/End") throw new Error("not running");
      if (args[0] === "/Delete")
        throw Object.assign(new Error("Command failed"), {
          stderr: "ERROR: The system cannot find the file specified.",
        });
      return missingTask.exec(cmd, args);
    };
    uninstallService({ ...NAMES, home, platform: "win32", exec: missingExec, shell: {} });
    expect(missingTask.ran).toContain("taskkill.exe /PID 900 /T /F");
    expect(existsSync(launcher())).toBe(false);
    // With no PowerShell (even if /End fails) the task and the launcher still go.
    installService({ ...SPEC, home, platform: "win32", exec: windows().exec, shell: {} });
    const bare = windows({ noPowerShell: true, refuse: ["/End"] });
    uninstallService({ ...NAMES, home, platform: "win32", exec: bare.exec, shell: {} });
    expect(bare.ran).toEqual([
      "powershell <look>",
      "schtasks.exe /End /TN \\sessionpipe\\org.sessionpipe.gui",
      "schtasks.exe /Delete /TN \\sessionpipe\\org.sessionpipe.gui /F",
      "powershell <folder>",
    ]);
    expect(existsSync(launcher())).toBe(false);
  });

  it("with nothing stood in, the shell is this process's own", () => {
    // Not Windows: there is no such PowerShell to run, so nothing can be asked. On
    // Windows this is a real look, and changes nothing.
    const st = serviceState({ ...NAMES, home, platform: "win32" });
    expect(st).toMatchObject({ file: launcher(), installed: false, loaded: false, argv: null, pid: null });
    if (process.platform !== "win32") expect(st.manager).toBeNull();
    // Installing and removing both ask this process's own shell where Windows is.
    const ran: string[] = [];
    const exec = (cmd: string, args: string[]) => `${ran.push(`${path.win32.basename(cmd)} ${args[0]}`)}`;
    installService({ ...SPEC, home, platform: "win32", exec });
    ran.length = 0;
    expect(uninstallService({ ...NAMES, home, platform: "win32", exec }).files).toEqual([launcher()]);
    expect(ran).toEqual([
      "powershell.exe -NoProfile",
      "schtasks.exe /End",
      "schtasks.exe /Delete",
      "powershell.exe -NoProfile",
    ]);
  }, 60_000);
});
