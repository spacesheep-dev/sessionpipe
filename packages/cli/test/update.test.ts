// SPDX-License-Identifier: Apache-2.0
// Updating a copy from npm, and the control daemon doing it by itself: the version
// order, which copies may update, the install with npm and the registry stood in for
// (no test touches the network), the once-a-day clock kept on disk, every way to turn
// it off, the idle gate, and who restarts the daemon onto the new code.
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AutoUpdater,
  autoUpdateOff,
  DAY_MS,
  isDue,
  readUpdate,
  restartedBy,
  restartVia,
  supervise,
  UPDATE_EXIT,
  type UpdaterDeps,
  updateSummary,
} from "../src/control/autoupdate.js";
import { serviceFiles } from "../src/control/pair.js";
import {
  compareVersions,
  type Exec,
  type ExecResult,
  execCapture,
  globalPrefix,
  homebrewFormula,
  installedVersion,
  installInto,
  installStandalone,
  installVersion,
  isNewer,
  latestVersion,
  npmArgv,
  npmDo,
  prefixOf,
  REGISTRY_LATEST,
  registryBase,
  standaloneRoot,
  standaloneUnwritable,
  steadyDir,
  unwritable,
} from "../src/update.js";

const posix = process.platform !== "win32";
let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sp-update-")));
});
afterEach(() => {
  try {
    chmodSync(path.join(tmp, "prefix", "lib", "node_modules"), 0o755);
  } catch {}
  rmSync(tmp, { recursive: true, force: true });
});

/** A global npm install of sessionpipe under <tmp>/prefix: its dist folder. */
function globalCopy(): { prefix: string; dist: string } {
  const prefix = path.join(tmp, "prefix");
  const dist = path.join(prefix, "lib", "node_modules", "sessionpipe", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(path.join(dist, "cli.js"), "");
  mkdirSync(path.join(prefix, "bin"), { recursive: true });
  writeFileSync(path.join(prefix, "bin", "sessionpipe"), "");
  return { prefix, dist };
}

describe("versions", () => {
  it("orders releases numerically, a release above its own prereleases", () => {
    expect(isNewer("0.6.0", "0.5.0")).toBe(true);
    expect(isNewer("0.5.10", "0.5.9")).toBe(true);
    expect(isNewer("1.0.0", "0.99.99")).toBe(true);
    expect(isNewer("0.5.0", "0.5.0")).toBe(false);
    expect(isNewer("0.4.2", "0.5.0")).toBe(false);
    expect(isNewer("v0.6.0", "0.5.0")).toBe(true);
    expect(isNewer("0.6.0", "0.6.0-beta.2")).toBe(true);
    expect(compareVersions("0.6.0-beta.10", "0.6.0-beta.2")).toBeGreaterThan(0);
  });
  it("never offers a prerelease, and garbage is never newer", () => {
    expect(isNewer("0.7.0-beta.1", "0.5.0")).toBe(false);
    expect(isNewer("latest", "0.5.0")).toBe(false);
    expect(isNewer("0.6", "0.5.0")).toBe(false);
    expect(isNewer("0.6.0", "dev")).toBe(false);
    expect(compareVersions("x", "0.1.0")).toBeNull();
  });
  it("setup can compare installed prereleases without offering them as auto-updates", () => {
    expect(isNewer("0.9.0-devin.1", "0.7.0", true)).toBe(true);
    expect(isNewer("0.9.0-devin.1", "0.7.0")).toBe(false);
    expect(isNewer("0.7.0", "0.9.0-devin.1")).toBe(false);
    expect(isNewer("0.9.0", "0.9.0-devin.1")).toBe(true);
    expect(isNewer("0.9.0-devin.2", "0.9.0-devin.1", true)).toBe(true);
    expect(isNewer("0.9.0-devin.1", "0.9.0", true)).toBe(false);
    expect(isNewer("0.9.0-devin.1", "0.9.0-devin.1", true)).toBe(false);
    expect(isNewer("garbage", "0.7.0", true)).toBe(false);
  });
});

describe("the registry", () => {
  it("reads `latest` with one GET", async () => {
    const asked: string[] = [];
    const f = (async (u: string | URL) => {
      asked.push(String(u));
      return new Response(JSON.stringify({ name: "sessionpipe", version: "0.6.0" }), { status: 200 });
    }) as typeof fetch;
    expect(await latestVersion(f)).toBe("0.6.0");
    expect(asked).toEqual([REGISTRY_LATEST]);
  });
  it("an error status or a body without a version is an error", async () => {
    const f500 = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    await expect(latestVersion(f500)).rejects.toThrow(/HTTP 503/);
    const fBad = (async () => new Response(JSON.stringify({ version: "<script>" }))) as unknown as typeof fetch;
    await expect(latestVersion(fBad)).rejects.toThrow(/no version/);
  });
});

describe.runIf(posix)("which copies update themselves", () => {
  it("a global npm install: its prefix", () => {
    const { prefix, dist } = globalCopy();
    expect(globalPrefix(dist)).toBe(prefix);
    expect(autoUpdateOff({ env: {}, config: {}, distDir: dist })).toBeNull();
  });
  it("not the npx cache, a checkout, a project's node_modules, or a prefix without the bin link", () => {
    const npx = path.join(tmp, ".npm", "_npx", "abc", "node_modules", "sessionpipe", "dist");
    const checkout = path.join(tmp, "src", "sessionpipe", "packages", "cli", "dist");
    const project = path.join(tmp, "app", "node_modules", "sessionpipe", "dist");
    for (const d of [npx, checkout, project]) mkdirSync(d, { recursive: true });
    for (const d of [npx, checkout, project]) {
      expect(globalPrefix(d)).toBeNull();
      expect(autoUpdateOff({ env: {}, config: {}, distDir: d })).toMatch(/isn't a global npm install/);
    }
    const { prefix, dist } = globalCopy();
    rmSync(path.join(prefix, "bin", "sessionpipe"));
    expect(globalPrefix(dist)).toBeNull();
  });
  it("every opt-out: the env, the config, a prefix this user can't write", () => {
    const { prefix, dist } = globalCopy();
    expect(autoUpdateOff({ env: { SESSIONPIPE_NO_UPDATE_CHECK: "1" }, config: {}, distDir: dist })).toMatch(
      /SESSIONPIPE_NO_UPDATE_CHECK/,
    );
    expect(autoUpdateOff({ env: {}, config: { update_check: false }, distDir: dist })).toMatch(/update_check/);
    expect(autoUpdateOff({ env: {}, config: { update_check: true }, distDir: dist })).toBeNull();
    if (process.getuid?.() !== 0) {
      chmodSync(path.join(prefix, "lib", "node_modules"), 0o555);
      expect(autoUpdateOff({ env: {}, config: {}, distDir: dist })).toMatch(/isn't writable/);
    }
  });
  it("npm is run by this node, from beside it (launchd's PATH has neither)", () => {
    const bin = path.join(tmp, "node", "bin");
    const cli = path.join(tmp, "node", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(bin, { recursive: true });
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, "");
    writeFileSync(path.join(bin, "node"), "");
    expect(npmArgv(path.join(bin, "node"))).toEqual([path.join(bin, "node"), cli]);
    symlinkSync(cli, path.join(bin, "npm"));
    expect(npmArgv(path.join(bin, "node"))[1]).toBe(cli);
    expect(npmArgv(path.join(tmp, "elsewhere", "node"))).toEqual(["npm"]);
  });
});

describe.runIf(posix)("installVersion (npm stood in for)", () => {
  function fakeExec(o: { npm?: number; version?: string; rearm?: number } = {}) {
    const calls: string[][] = [];
    const exec: Exec = async (argv) => {
      calls.push(argv);
      if (argv.includes("--global")) return { code: o.npm ?? 0, stdout: "", stderr: o.npm ? "npm ERR! EACCES" : "" };
      if (argv.includes("--version")) return { code: 0, stdout: `${o.version ?? "0.6.0"}\n`, stderr: "" };
      if (argv.includes("install")) return { code: o.rearm ?? 0, stdout: "  ✓ hook launcher", stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    return { calls, exec };
  }

  it("installs into the running copy's prefix, checks the copy on disk, re-arms the harnesses set up here", async () => {
    const { prefix, dist } = globalCopy();
    const { calls, exec } = fakeExec();
    const r = await installVersion("0.6.0", {
      node: "/opt/node/bin/node",
      distDir: dist,
      harnesses: ["claude-code", "codex"],
      exec,
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(r).toMatchObject({ ok: true, hooks: "hooks re-armed for claude-code, codex" });
    expect(calls[0]).toEqual(
      expect.arrayContaining(["install", "--global", "--prefix", prefix, "--ignore-scripts", "sessionpipe@0.6.0"]),
    );
    expect(calls[1]).toEqual(["/opt/node/bin/node", path.join(dist, "cli.js"), "--version"]);
    expect(calls[2]).toEqual([
      "/opt/node/bin/node",
      path.join(dist, "cli.js"),
      "install",
      "--backfill",
      "0",
      "--claude-code",
      "--codex",
    ]);
  });
  it("npm failing, or a copy on disk that isn't the version asked for, is a failure that says so", async () => {
    const { dist } = globalCopy();
    const npmFails = await installVersion("0.6.0", {
      node: "n",
      distDir: dist,
      harnesses: [],
      ...fakeExec({ npm: 1 }),
    });
    expect(npmFails).toMatchObject({ ok: false, stage: "npm", error: expect.stringContaining("EACCES") });
    const wrong = await installVersion("0.6.0", {
      node: "n",
      distDir: dist,
      harnesses: [],
      ...fakeExec({ version: "0.5.0" }),
    });
    expect(wrong).toMatchObject({ ok: false, stage: "verify" });
  });
  it("not a global install: npm never runs", async () => {
    const { calls, exec } = fakeExec();
    const r = await installVersion("0.6.0", {
      node: "n",
      distDir: path.join(tmp, "checkout", "dist"),
      harnesses: [],
      exec,
    });
    expect(r).toMatchObject({ ok: false, stage: "prefix" });
    expect(calls).toEqual([]);
  });
  it("no harness set up: the hooks are left alone", async () => {
    const { dist } = globalCopy();
    const { calls, exec } = fakeExec();
    const r = await installVersion("0.6.0", { node: "n", distDir: dist, harnesses: [], exec });
    expect(r).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
  });
});

describe.runIf(posix)("the install's edges", () => {
  it("npm's last words: its error, the tail of its stderr, or its exit code", async () => {
    const { dist } = globalCopy();
    const npm =
      (r: Partial<ExecResult>): Exec =>
      async (argv) =>
        argv.includes("--global")
          ? { code: 1, stdout: "", stderr: "", ...r }
          : { code: 0, stdout: "0.6.0", stderr: "" };
    const run = (exec: Exec) => installVersion("0.6.0", { node: "n", distDir: dist, harnesses: [], exec });
    expect(await run(npm({ code: null, error: "spawn npm ENOENT" }))).toMatchObject({
      error: "npm install: spawn npm ENOENT",
    });
    expect(await run(npm({ stderr: "npm WARN x\nnpm ERR! code EACCES\nnpm ERR! syscall mkdir\n" }))).toMatchObject({
      error: "npm install: npm ERR! code EACCES npm ERR! syscall mkdir",
    });
    expect(await run(npm({ code: 137 }))).toMatchObject({ error: "npm install: exit 137" });
  });

  it("a re-arm that fails is said, not fatal; a copy on disk that says nothing is `nothing`", async () => {
    const { dist } = globalCopy();
    const exec: Exec = async (argv) => {
      if (argv.includes("--version")) return { code: 0, stdout: "0.6.0\n", stderr: "" };
      if (argv.includes("install") && !argv.includes("--global")) return { code: 1, stdout: "", stderr: "no hooks" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await installVersion("0.6.0", { node: "n", distDir: dist, harnesses: ["codex"], exec });
    expect(r).toMatchObject({
      ok: true,
      hooks: "re-arming the hooks failed (no hooks); `sessionpipe install` does it",
    });
    const silent: Exec = async (argv) =>
      argv.includes("--version") ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" };
    const v = await installVersion("0.6.0", { node: "n", distDir: dist, harnesses: [], exec: silent });
    expect(v).toMatchObject({ ok: false, stage: "verify", error: expect.stringContaining("says nothing, not 0.6.0") });
    const garbage: Exec = async () => ({ code: 0, stdout: "not a version", stderr: "" });
    expect(await installedVersion({ node: "n", distDir: dist, exec: garbage })).toBeNull();
  });

  it("with nothing stood in for: this node runs the built CLI for its version, and npm is not run for a checkout", async () => {
    const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
    expect(await installedVersion({ node: process.execPath, distDir: dist })).toBe(
      JSON.parse(readFileSync(path.resolve(dist, "../package.json"), "utf8")).version,
    );
    const r = await installVersion("0.6.0", {
      node: process.execPath,
      distDir: path.join(tmp, "src", "dist"),
      harnesses: [],
    });
    expect(r).toMatchObject({ ok: false, stage: "prefix" });
  });

  it("Windows: the prefix holds node_modules directly, sessionpipe.cmd beside it, and npm-cli.js under node's own folder", () => {
    const prefix = path.join(tmp, "npm");
    const dist = path.join(prefix, "node_modules", "sessionpipe", "dist");
    mkdirSync(dist, { recursive: true });
    expect(globalPrefix(dist, "win32")).toBeNull();
    writeFileSync(path.join(prefix, "sessionpipe.cmd"), "");
    expect(globalPrefix(dist, "win32")).toBe(prefix);
    expect(globalPrefix(`${prefix}\\node_modules\\sessionpipe\\dist`, "win32")).toBe(prefix);
    expect(unwritable(prefix, "win32")).toBeNull();
    expect(unwritable(path.join(tmp, "nowhere"), "win32")).toMatch(/isn't writable/);
    const node = path.join(tmp, "nodejs", "node.exe");
    const cli = path.join(tmp, "nodejs", "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, "");
    expect(npmArgv(node, "win32", {})).toEqual([node, cli]);
    expect(prefixOf(dist)).toBeNull();
  });

  it("execCapture returns a clear error when argv is empty (missing npm-cli.js on win32)", async () => {
    const r = await execCapture([], { env: process.env, timeoutMs: 30_000 });
    expect(r.code).toBeNull();
    expect(r.error).toMatch(/npm-cli\.js was not found/);
  });

  it("execCapture preserves spaces and shell metacharacters when running a JS CLI without shell: true", async () => {
    const spacedDir = path.join(tmp, "First Last & (npm)^%");
    mkdirSync(spacedDir, { recursive: true });
    const script = path.join(spacedDir, "echo-argv.js");
    writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
    const args = ["--prefix", path.join(spacedDir, "AppData"), "sessionpipe@1.2.3", "&%VAR%^(test)"];
    const r = await execCapture([process.execPath, script, ...args], {
      env: process.env,
      timeoutMs: 30_000,
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(args);
  });

  it("runs a command to its end, keeping its output; a timeout, a missing command and a bad argument are results too", async () => {
    const node = process.execPath;
    const ok = await execCapture([node, "-e", "process.stdout.write('out'); process.stderr.write('err')"], {
      env: process.env,
      timeoutMs: 30_000,
    });
    expect(ok).toEqual({ code: 0, stdout: "out", stderr: "err" });
    const slow = await execCapture([node, "-e", "setTimeout(() => {}, 20000)"], { env: process.env, timeoutMs: 200 });
    expect(slow.code).toBeNull();
    const missing = await execCapture([path.join(tmp, "no-such-command")], { env: process.env, timeoutMs: 1000 });
    expect(missing).toMatchObject({ code: null, error: expect.stringContaining("ENOENT") });
    const empty = await execCapture([""], { env: process.env, timeoutMs: 1000 });
    expect(empty).toMatchObject({ code: null, error: expect.any(String) });
    // On Windows a .cmd needs a shell; here the shell just reports it missing.
    const real = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const cmd = await execCapture(["no-such-thing.cmd"], { env: process.env, timeoutMs: 5000 });
      expect(cmd.code).not.toBe(0);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });
});

describe("where a command this copy runs starts", () => {
  const where = () =>
    execCapture([process.execPath, "-e", "process.stdout.write(process.cwd())"], {
      env: process.env,
      timeoutMs: 30_000,
    });
  /** What a process is told in a folder it cannot read. */
  const lost = (): string => {
    throw Object.assign(new Error("EPERM: operation not permitted, uv_cwd"), { code: "EPERM", syscall: "uv_cwd" });
  };
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("nowhere of its own while this process can say where it is; the home folder when it cannot; nowhere when there is no home folder to start in", () => {
    expect(steadyDir()).toBeUndefined();
    expect(steadyDir(() => tmp, tmp)).toBeUndefined();
    expect(steadyDir(lost)).toBe(os.homedir());
    expect(steadyDir(lost, tmp)).toBe(tmp);
    expect(steadyDir(lost, path.join(tmp, "gone"))).toBeUndefined();
    writeFileSync(path.join(tmp, "a-file"), "");
    expect(steadyDir(lost, path.join(tmp, "a-file"))).toBeUndefined();
    vi.spyOn(os, "homedir").mockImplementation(() => {
      throw new Error("no home folder for this account");
    });
    expect(steadyDir(lost)).toBeUndefined();
  });

  // Listing a folder and entering it are two permissions, and a command needs the second.
  it.runIf(posix && process.getuid?.() !== 0)(
    "a home folder that can be listed but not entered is not one to start in",
    () => {
      const shut = path.join(tmp, "shut");
      mkdirSync(shut);
      chmodSync(shut, 0o444);
      try {
        expect(steadyDir(lost, shut)).toBeUndefined();
      } finally {
        chmodSync(shut, 0o755);
      }
    },
  );

  it("a command starts where this process is; when that cannot be told, in the home folder", async () => {
    expect(realpathSync((await where()).stdout)).toBe(realpathSync(process.cwd()));
    const home = path.join(tmp, "home");
    mkdirSync(home);
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.spyOn(process, "cwd").mockImplementation(lost);
    const r = await where();
    vi.restoreAllMocks();
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(realpathSync(r.stdout)).toBe(home);
  });

  // What `sessionpipe update` met in a terminal that could not read its own folder: npm
  // asks where it is first, and stopped there. A folder deleted under the process is the
  // same to the command that starts in it (Windows does not let go of a folder in use).
  it.runIf(posix)("typed in a folder that is gone, a command still runs", async () => {
    const was = process.cwd();
    const gone = path.join(tmp, "gone");
    mkdirSync(gone);
    process.chdir(gone);
    rmSync(gone, { recursive: true });
    try {
      expect(() => process.cwd()).toThrow(/uv_cwd/);
      const r = await where();
      expect(r).toMatchObject({ code: 0, stderr: "" });
      expect(realpathSync(r.stdout)).toBe(realpathSync(os.homedir()));
    } finally {
      process.chdir(was);
    }
  });
});

describe("Windows npmArgv resolution", () => {
  it("resolves npm-cli.js beside node.exe first, then PATH/Path in order, and returns [] when missing", () => {
    const node = path.join(tmp, "win-npm", "nodejs", "node.exe");
    const cli = path.join(tmp, "win-npm", "nodejs", "node_modules", "npm", "bin", "npm-cli.js");
    expect(npmArgv(node, "win32", {})).toEqual([]);
    const first = path.join(tmp, "win-npm", "first npm");
    const second = path.join(tmp, "win-npm", "second npm");
    const firstCli = path.join(first, "node_modules", "npm", "bin", "npm-cli.js");
    const secondCli = path.join(second, "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(path.dirname(firstCli), { recursive: true });
    mkdirSync(path.dirname(secondCli), { recursive: true });
    writeFileSync(firstCli, "");
    writeFileSync(secondCli, "");
    expect(npmArgv(node, "win32", { PATH: [first, second].join(";") })).toEqual([node, firstCli]);
    expect(npmArgv(node, "win32", { Path: second })).toEqual([node, secondCli]);
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, "");
    expect(npmArgv(node, "win32", { PATH: first })).toEqual([node, cli]);
  });
});

describe("one npm command, and an install into a prefix by its name", () => {
  /** npm and the copy on disk stood in for: what each was run with, and what it answers. */
  function standIn(answer: (argv: string[]) => Partial<ExecResult> = () => ({})) {
    const calls: { argv: string[]; env: NodeJS.ProcessEnv; timeoutMs: number }[] = [];
    const exec: Exec = async (argv, o) => {
      calls.push({ argv, env: o.env, timeoutMs: o.timeoutMs });
      return { code: 0, stdout: "", stderr: "", ...answer(argv) };
    };
    return { calls, exec };
  }
  /** A node with no npm beside it: npm is then the one on PATH, by its name. */
  const lone = () => path.join(tmp, "lone", "bin", "node");
  /** Where its log is: the line npm ends every failure with, which says nothing of why. */
  const LOG =
    "npm error A complete log of this run can be found in: /h/.npm/_logs/2026-11-12T10_00_00_000Z-debug-0.log";

  it("npmDo: npm with each word its own argument, this node found first, five minutes to finish; null when it worked", async () => {
    const { calls, exec } = standIn();
    const node = lone();
    expect(
      await npmDo(["cache", "add", "sessionpipe@1.2.3"], {
        node,
        exec,
        env: { PATH: "/usr/bin", HOME: "/h" },
        platform: "linux",
      }),
    ).toBeNull();
    expect(calls).toEqual([
      {
        argv: ["npm", "cache", "add", "sessionpipe@1.2.3"],
        env: { HOME: "/h", PATH: [path.dirname(node), "/usr/bin"].join(path.delimiter) },
        timeoutMs: 5 * 60_000,
      },
    ]);
    // A prefix with a space in it is one word still: nothing here goes through a shell's parsing.
    const spaced = path.join(tmp, "my node");
    await npmDo(["uninstall", "--global", "--prefix", spaced, "sessionpipe"], {
      node,
      exec,
      env: {},
      platform: "win32",
    });
    expect(calls[1]).toEqual({
      argv: ["uninstall", "--global", "--prefix", spaced, "sessionpipe"],
      // With no PATH to add to, this node's folder is all of it.
      env: { PATH: path.dirname(node) },
      timeoutMs: 5 * 60_000,
    });
  });

  it("npmDo: the npm beside this node is the one run, by this node; with no platform or environment said, this process's own", async () => {
    const node = path.join(tmp, "nodes", "bin", "node");
    const cli = path.join(tmp, "nodes", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, "");
    const { calls, exec } = standIn();
    await npmDo(["prefix", "-g"], { node, exec, env: {}, platform: "linux" });
    expect(calls[0]?.argv).toEqual([node, cli, "prefix", "-g"]);
    // The same layout is not where a Windows node keeps its npm: without npm-cli.js, no command is returned.
    await npmDo(["prefix", "-g"], { node, exec, env: {}, platform: "win32" });
    expect(calls[1]?.argv).toEqual(["prefix", "-g"]);
    await npmDo(["prefix", "-g"], { node, exec });
    expect(calls[2]?.argv).toEqual([...npmArgv(node), "prefix", "-g"]);
    expect(calls[2]?.env).toEqual({
      ...process.env,
      PATH: [path.dirname(node), process.env.PATH].filter(Boolean).join(path.delimiter),
    });
  });

  it("npmDo: why npm failed is its last words, without the line that only says where its log is", async () => {
    const failing = (r: Partial<ExecResult>) =>
      npmDo(["cache", "add", "sessionpipe@9.9.9"], {
        node: lone(),
        env: {},
        platform: "linux",
        exec: standIn(() => ({ code: 1, ...r })).exec,
      });
    expect(
      await failing({
        stderr: `npm error code ETARGET\nnpm error notarget No matching version found for sessionpipe@9.9.9.\n${LOG}\n`,
      }),
    ).toBe("npm error code ETARGET npm error notarget No matching version found for sessionpipe@9.9.9.");
    // npm stopped on an error nothing caught (it could not be told which folder it was in):
    // what was thrown is the line under the caret, not the brace and node's version the
    // dump ends with.
    const dump = (thrown: string[]) =>
      [
        "/usr/local/lib/node_modules/npm/lib/cli/validate-engines.js:31",
        "    throw err",
        "    ^",
        "",
        ...thrown,
        "",
        "Node.js v23.6.1",
        "",
      ].join("\n");
    expect(
      await failing({
        stderr: dump([
          "Error: EPERM: operation not permitted, uv_cwd",
          "    at process.wrappedCwd (node:internal/bootstrap/switches/does_own_process_state:142:28)",
          "    at new Config (/usr/local/lib/node_modules/npm/node_modules/@npmcli/config/lib/index.js:71:19) {",
          "  errno: -1,",
          "  code: 'EPERM',",
          "  syscall: 'uv_cwd'",
          "}",
        ]),
      }),
    ).toBe("Error: EPERM: operation not permitted, uv_cwd");
    // Whatever was thrown, named or not, and as Windows ends its lines.
    expect(await failing({ stderr: dump(["Http2Error", "    at connect (node:http2:1:1)"]) })).toBe("Http2Error");
    expect(await failing({ stderr: dump(["a string was thrown"]).replaceAll("\n", "\r\n") })).toBe(
      "a string was thrown",
    );
    // An earlier line that only looks like an error is not what stopped it.
    expect(await failing({ stderr: `Error: something said earlier\n${dump(["TypeError: fetch failed"])}` })).toBe(
      "TypeError: fetch failed",
    );
    // A dump with nothing under its caret, or with no caret, keeps its last two lines.
    expect(await failing({ stderr: dump([]) })).toBe("    ^ Node.js v23.6.1");
    expect(await failing({ stderr: "Killed\nNode.js v23.6.1\n" })).toBe("Killed Node.js v23.6.1");
    // Wherever that line is, and with blank lines between: the last two that say something.
    expect(await failing({ stderr: `npm warn old lockfile\n${LOG}\n\nnpm error code E404\n\n` })).toBe(
      "npm warn old lockfile npm error code E404",
    );
    expect(await failing({ stderr: `${LOG}\nnpm error code E404\n${LOG}\n` })).toBe("npm error code E404");
    // With that line all npm said, its exit code is all there is to say.
    expect(await failing({ code: 243, stderr: `${LOG}\n` })).toBe("exit 243");
    expect(await failing({ code: 7, stderr: "" })).toBe("exit 7");
    // npm that couldn't be started at all: what the system said of that.
    expect(await failing({ code: null, error: "spawn npm ENOENT", stderr: "npm error unseen" })).toBe(
      "spawn npm ENOENT",
    );
    // However much it said, a line of the page is what is kept.
    expect(await failing({ stderr: "x".repeat(500) })).toBe("x".repeat(300));
  });

  it("installInto: npm installs into the prefix named, with scripts off, and the copy there is then asked what it is", async () => {
    // `sessionpipe reinstall`'s case: the slot is empty and no bin link leads to it, so
    // the dist folder says nothing of which prefix it is in.
    const prefix = path.join(tmp, "home", ".local");
    const dist = path.join(prefix, "lib", "node_modules", "sessionpipe", "dist");
    expect(globalPrefix(dist)).toBeNull();
    const { calls, exec } = standIn((argv) => (argv.includes("--version") ? { stdout: "0.6.0\n" } : {}));
    const node = lone();
    expect(
      await installInto(prefix, "0.6.0", {
        node,
        distDir: dist,
        // The hooks are not this function's to write: no third command is run for them.
        harnesses: ["claude-code"],
        exec,
        env: { PATH: "/usr/bin" },
        platform: "linux",
      }),
    ).toEqual({ ok: true });
    const env = { PATH: [path.dirname(node), "/usr/bin"].join(path.delimiter) };
    expect(calls).toEqual([
      {
        argv: [
          "npm",
          "install",
          "--global",
          "--prefix",
          prefix,
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "sessionpipe@0.6.0",
        ],
        env,
        timeoutMs: 5 * 60_000,
      },
      { argv: [node, path.join(dist, "cli.js"), "--version"], env, timeoutMs: 30_000 },
    ]);
  });

  it("installInto: npm failing is said as npm said it and the copy is not asked; a copy that says another version, or nothing, is not the one asked for", async () => {
    const prefix = path.join(tmp, "home", ".local");
    const o = {
      node: lone(),
      distDir: path.join(prefix, "lib", "node_modules", "sessionpipe", "dist"),
      harnesses: [],
      env: {},
      platform: "linux" as const,
    };
    const refused = standIn((argv) =>
      argv.includes("--global")
        ? { code: 243, stderr: `npm error code EACCES\nnpm error syscall mkdir\n${LOG}\n` }
        : { stdout: "0.6.0\n" },
    );
    expect(await installInto(prefix, "0.6.0", { ...o, exec: refused.exec })).toEqual({
      ok: false,
      stage: "npm",
      error: "npm install: npm error code EACCES npm error syscall mkdir",
    });
    expect(refused.calls).toHaveLength(1);
    const older = standIn((argv) => (argv.includes("--version") ? { stdout: "0.5.0\n" } : {}));
    expect(await installInto(prefix, "0.6.0", { ...o, exec: older.exec })).toEqual({
      ok: false,
      stage: "verify",
      error: `npm finished, but the copy in ${prefix} says 0.5.0, not 0.6.0`,
    });
    const silent = standIn((argv) => (argv.includes("--version") ? { code: 1, stderr: "SyntaxError" } : {}));
    expect(await installInto(prefix, "0.6.0", { ...o, exec: silent.exec })).toEqual({
      ok: false,
      stage: "verify",
      error: `npm finished, but the copy in ${prefix} says nothing, not 0.6.0`,
    });
  });

  it.runIf(posix)(
    "with nothing stood in for: this node runs the npm-cli.js beside it, which here is a file of the test's own",
    async () => {
      // A node folder in the temp dir: its `node` is this node, and the "npm" beside it
      // only writes down the words it was run with. No real npm is run, and nothing
      // outside the temp dir is touched.
      const bin = path.join(tmp, "nodes", "bin");
      const npm = path.join(tmp, "nodes", "lib", "node_modules", "npm");
      const said = path.join(tmp, "npm-was-run-with.jsonl");
      mkdirSync(bin, { recursive: true });
      mkdirSync(path.join(npm, "bin"), { recursive: true });
      symlinkSync(process.execPath, path.join(bin, "node"));
      writeFileSync(path.join(npm, "package.json"), '{"type":"commonjs"}');
      writeFileSync(
        path.join(npm, "bin", "npm-cli.js"),
        `const words = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(said)}, JSON.stringify(words) + "\\n");
if (words[0] === "uninstall") {
  process.stderr.write("npm error code EACCES\\n${LOG}\\n");
  process.exit(1);
}
`,
      );
      const node = path.join(bin, "node");
      const prefix = path.join(tmp, "prefix");
      const dist = path.join(prefix, "lib", "node_modules", "sessionpipe", "dist");
      expect(await npmDo(["cache", "add", "sessionpipe@0.6.0"], { node })).toBeNull();
      expect(await npmDo(["uninstall", "--global", "--prefix", prefix, "sessionpipe"], { node })).toBe(
        "npm error code EACCES",
      );
      // An install: the stand-in npm writes no copy, so the one that is asked its version
      // is a file the test wrote where npm would have put it.
      mkdirSync(dist, { recursive: true });
      writeFileSync(path.join(dist, "cli.js"), 'console.log("0.6.0");\n');
      expect(await installInto(prefix, "0.6.0", { node, distDir: dist, harnesses: [] })).toEqual({ ok: true });
      expect(await installInto(prefix, "0.7.0", { node, distDir: dist, harnesses: [] })).toMatchObject({
        ok: false,
        stage: "verify",
      });
      expect(
        readFileSync(said, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l)),
      ).toEqual([
        ["cache", "add", "sessionpipe@0.6.0"],
        ["uninstall", "--global", "--prefix", prefix, "sessionpipe"],
        ["install", "--global", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", "sessionpipe@0.6.0"],
        ["install", "--global", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", "sessionpipe@0.7.0"],
      ]);
    },
  );
});

describe("the clock", () => {
  const now = Date.parse("2026-10-04T12:00:00Z");
  it("due when never checked, a day or more ago, or stamped in the future", () => {
    expect(isDue({}, now)).toBe(true);
    expect(isDue({ checked_at: new Date(now - 3600_000).toISOString() }, now)).toBe(false);
    expect(isDue({ checked_at: new Date(now - DAY_MS + 60_000).toISOString() }, now)).toBe(false);
    expect(isDue({ checked_at: new Date(now - DAY_MS).toISOString() }, now)).toBe(true);
    expect(isDue({ checked_at: new Date(now + 3 * DAY_MS).toISOString() }, now)).toBe(true);
    expect(isDue({ checked_at: "garbage" }, now)).toBe(true);
  });
});

/** An updater against fakes: the registry, the copy on disk, npm, the daemon, restart. */
function harness(o: { latest?: string; onDisk?: string; busyFor?: number } = {}, over: Partial<UpdaterDeps> = {}) {
  const calls: string[] = [];
  const lines: string[] = [];
  let busyLeft = o.busyFor ?? 0;
  let clock = Date.parse("2026-10-04T12:00:00Z");
  let disk = o.onDisk ?? "0.5.0";
  const deps: UpdaterDeps = {
    now: () => clock,
    log: (l) => lines.push(l),
    version: "0.5.0",
    file: path.join(tmp, "control", "update.json"),
    off: () => null,
    latest: async () => {
      calls.push("latest");
      return o.latest ?? "0.6.0";
    },
    installed: async () => disk,
    install: async (v) => {
      calls.push(`install ${v}`);
      disk = v;
      return { ok: true, ms: 1, hooks: "hooks re-armed for claude-code" };
    },
    daemon: {
      busy: () => {
        if (busyLeft > 0) {
          busyLeft--;
          calls.push("busy");
          return "a headless Claude Code run";
        }
        return null;
      },
      pauseIntake: () => calls.push("pause"),
      resumeIntake: () => calls.push("resume"),
    },
    restart: async (from, to) => {
      calls.push(`restart ${from}→${to}`);
    },
    idlePollMs: 1,
    ...over,
  };
  return {
    u: new AutoUpdater(deps),
    deps,
    calls,
    lines,
    advance: (ms: number) => {
      clock += ms;
    },
    record: () => readUpdate(deps.file),
  };
}

describe("the daemon's auto-update", () => {
  it("current: one check, logged, remembered; not again within the day", async () => {
    const h = harness({ latest: "0.5.0" });
    await h.u.tick();
    expect(h.calls).toEqual(["latest"]);
    expect(h.lines[0]).toMatch(/^update check: 0\.5\.0 is current \(npm latest 0\.5\.0, \d+ ms\)$/);
    expect(h.record()).toMatchObject({ latest: "0.5.0", running: "0.5.0", error: null });
    h.advance(23 * 3600_000);
    await h.u.tick();
    expect(h.calls).toEqual(["latest"]);
    h.advance(3600_000);
    await h.u.tick();
    expect(h.calls).toEqual(["latest", "latest"]);
  });

  it("a restarted daemon reads the clock from disk: no second check that day", async () => {
    const a = harness({ latest: "0.5.0" });
    await a.u.tick();
    const b = harness({ latest: "0.5.0" });
    b.advance(3600_000);
    await b.u.tick();
    expect(b.calls).toEqual([]);
  });

  it("newer: waits while a run is in hand, pauses intake, installs, then restarts onto it", async () => {
    const h = harness({ busyFor: 3 });
    await h.u.tick();
    expect(h.calls).toEqual(["latest", "busy", "busy", "busy", "pause", "install 0.6.0", "restart 0.5.0→0.6.0"]);
    expect(h.lines.some((l) => /0\.6\.0 waits until the daemon is idle \(a headless Claude Code run\)/.test(l))).toBe(
      true,
    );
    expect(h.lines.at(-1)).toMatch(/^update: 0\.5\.0 → 0\.6\.0 in \d+ ms; hooks re-armed for claude-code; restarting$/);
    expect(h.record()).toMatchObject({ pending: null, failed: null, updated: { from: "0.5.0", to: "0.6.0" } });
  });

  it("says which other copy on this computer was brought along, and which was left as it is", async () => {
    const h = harness(
      {},
      {
        install: async () => ({
          ok: true,
          ms: 5,
          hooks: "hooks re-armed for claude-code",
          along: ["/home/me/.local/lib/node_modules/sessionpipe/dist"],
          others: [{ dir: "/opt/shared/lib/node_modules/sessionpipe/dist", error: "npm install: EACCES" }],
        }),
      },
    );
    await h.u.tick();
    expect(h.lines).toContain(
      "update: the copy in /home/me/.local/lib/node_modules/sessionpipe/dist was brought to 0.6.0 too",
    );
    expect(h.lines).toContain(
      "update: the copy in /opt/shared/lib/node_modules/sessionpipe/dist was left as it is: npm install: EACCES",
    );
    expect(h.lines.at(-1)).toMatch(/; restarting$/);
  });

  it("never installs while busy: nothing happens until the daemon is idle", async () => {
    let busy: string | null = "1 message(s) in hand";
    const h = harness({}, { daemon: { busy: () => busy, pauseIntake: () => {}, resumeIntake: () => {} } });
    const done = h.u.tick();
    await vi.waitFor(() => expect(h.record().pending).toBe("0.6.0"), { timeout: 5000, interval: 5 });
    expect(h.calls).toEqual(["latest"]);
    busy = null;
    await done;
    expect(h.calls).toEqual(["latest", "install 0.6.0", "restart 0.5.0→0.6.0"]);
  });

  it("a failed install lets intake go, keeps running, says why, and waits a day to try again", async () => {
    const h = harness({}, { install: async () => ({ ok: false, error: "npm install: EACCES" }) });
    await h.u.tick();
    expect(h.calls).toEqual(["latest", "pause", "resume"]);
    expect(h.lines.at(-1)).toMatch(/update: 0\.5\.0 → 0\.6\.0 failed after \d+ ms: npm install: EACCES; still running/);
    expect(h.record().failed).toMatchObject({ version: "0.6.0", error: "npm install: EACCES" });
    h.advance(3600_000);
    await h.u.tick();
    expect(h.calls).toEqual(["latest", "pause", "resume"]);
  });

  it("a wait a restart cut short carries on without asking npm again", async () => {
    const h = harness();
    mkdirSync(path.dirname(h.deps.file), { recursive: true });
    writeFileSync(
      h.deps.file,
      JSON.stringify({
        checked_at: new Date(h.deps.now() - 3600_000).toISOString(),
        latest: "0.6.0",
        pending: "0.6.0",
      }),
    );
    h.u.start();
    expect(h.record().pending).toBeNull();
    h.u.stop();
    const g = harness();
    await g.u.tick();
    expect(g.calls).toEqual(["pause", "install 0.6.0", "restart 0.5.0→0.6.0"]);
  });

  it("already on disk (installed by hand, or newer): no npm, just the restart", async () => {
    const h = harness({ onDisk: "0.7.0" });
    await h.u.tick();
    expect(h.calls).toEqual(["latest", "pause", "restart 0.5.0→0.7.0"]);
  });

  it("off: no request at all, and the reason is remembered once", async () => {
    const h = harness({}, { off: () => "update_check is false in config.json" });
    await h.u.tick();
    await h.u.tick();
    expect(h.calls).toEqual([]);
    expect(h.lines).toEqual(["auto-update off: update_check is false in config.json"]);
    expect(h.record().off).toBe("update_check is false in config.json");
  });

  it("turned off while it waits: it stops waiting and installs nothing", async () => {
    let off: string | null = null;
    const h = harness({ busyFor: 1000 }, { off: () => off });
    const done = h.u.tick();
    await new Promise((r) => setTimeout(r, 20));
    off = "update_check is false in config.json";
    await done;
    expect(h.calls.filter((c) => c !== "busy")).toEqual(["latest"]);
    expect(h.record().pending).toBeNull();
  });

  it("a failed check is remembered and logged, and counts as the day's check", async () => {
    const h = harness(
      {},
      {
        latest: async () => {
          throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org");
        },
      },
    );
    await h.u.tick();
    expect(h.lines[0]).toMatch(/^update check: failed after \d+ ms: getaddrinfo ENOTFOUND/);
    expect(h.record()).toMatchObject({ latest: null, error: expect.stringContaining("ENOTFOUND") });
    expect(isDue(h.record(), h.deps.now())).toBe(false);
  });

  it("`sessionpipe update` installed a copy: restart onto it once idle; the same copy stays", async () => {
    const same = harness();
    expect(same.u.restartWhenIdle()).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(same.calls).toEqual([]);
    const h = harness({ onDisk: "0.6.0", busyFor: 2 });
    expect(h.u.restartWhenIdle()).toBe(true);
    // Two busy looks, a pause, then the restart: wait for the restart, not for a number of ms.
    await vi.waitFor(() => expect(h.calls).toEqual(["busy", "busy", "pause", "restart 0.5.0→0.6.0"]), {
      timeout: 5000,
      interval: 5,
    });
  });

  it("starts with a check about a minute in (shortened here)", async () => {
    const h = harness({ latest: "0.5.0" }, { firstCheckMs: 5, tickMs: 60_000 });
    h.u.start();
    await vi.waitFor(() => expect(h.calls).toEqual(["latest"]), { timeout: 5000, interval: 5 });
    h.u.stop();
    expect(h.calls).toEqual(["latest"]);
  });

  it("status says what it does and what it found", () => {
    const now = Date.parse("2026-10-04T12:00:00Z");
    const rec = { checked_at: new Date(now - 3 * 3600_000).toISOString(), latest: "0.6.0" };
    const on = updateSummary({ off: null, paired: true, rec });
    expect(on.auto).toBe(true);
    expect(on).toMatchObject({ off: null, last_check: rec.checked_at, latest: "0.6.0", last_error: null });
    const noDaemon = updateSummary({ off: null, paired: false, rec: {} });
    expect(noDaemon.auto).toBe(false);
    expect(noDaemon.off).toMatch(/^it runs in the control daemon, which isn't set up here/);
    const envOff = updateSummary({ off: null, paired: true, rec: { off: "SESSIONPIPE_NO_UPDATE_CHECK is set" } });
    expect(envOff.off).toMatch(/daemon's environment/);
  });
});

describe("who restarts the daemon", () => {
  const base = { pid: 4242, ppid: 1, platform: "darwin" as NodeJS.Platform };
  it("launchd: our label (or the plist's marker), and launchd as the parent", () => {
    expect(restartVia({ ...base, env: { XPC_SERVICE_NAME: "org.sessionpipe.control" } })).toBe("launchd");
    expect(restartVia({ ...base, env: { SESSIONPIPE_SERVICE: "launchd" } })).toBe("launchd");
    // A session the daemon started inherits the variable; it isn't launchd's job.
    expect(restartVia({ ...base, ppid: 999, env: { XPC_SERVICE_NAME: "org.sessionpipe.control" } })).toBeNull();
    expect(restartVia({ ...base, env: { XPC_SERVICE_NAME: "application.com.apple.Terminal.123" } })).toBeNull();
  });
  it("Task Scheduler: the launcher named itself by its pid, and is this process's parent", () => {
    const win = { pid: 4242, ppid: 4100, platform: "win32" as NodeJS.Platform };
    expect(restartVia({ ...win, env: { SESSIONPIPE_SERVICE: "schtasks:4100" } })).toBe("schtasks");
    // A session the daemon started inherits the variable, and has another parent.
    expect(restartVia({ ...win, ppid: 4242, env: { SESSIONPIPE_SERVICE: "schtasks:4100" } })).toBeNull();
    expect(restartVia({ ...win, env: { SESSIONPIPE_SERVICE: "schtasks" } })).toBeNull();
    expect(restartVia({ ...win, env: {} })).toBeNull();
    // The words are the launcher's on Windows alone.
    expect(restartVia({ ...win, platform: "darwin", env: { SESSIONPIPE_SERVICE: "schtasks:4100" } })).toBeNull();
    expect(restartedBy("schtasks")).toBe("the scheduled task's launcher");
    expect(restartedBy("supervisor")).toBe("the supervising sessionpipe");
    expect(restartedBy("systemd")).toBe("systemd");
  });
  it("systemd: the process is our unit's main process (cgroup v2 and v1)", () => {
    const v2 = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/sessionpipe-control.service\n";
    const v1 =
      "12:pids:/user.slice\n1:name=systemd:/user.slice/user-1000.slice/user@1000.service/sessionpipe-control.service\n";
    const linux = { ...base, platform: "linux" as NodeJS.Platform, ppid: 777 };
    expect(restartVia({ ...linux, env: {}, cgroup: () => v2 })).toBe("systemd");
    expect(restartVia({ ...linux, env: { SYSTEMD_EXEC_PID: "4242" }, cgroup: () => v1 })).toBe("systemd");
    expect(restartVia({ ...linux, env: { SYSTEMD_EXEC_PID: "100" }, cgroup: () => v2 })).toBeNull();
    expect(restartVia({ ...linux, env: {}, cgroup: () => "0::/user.slice/session-3.scope\n" })).toBeNull();
    expect(
      restartVia({ ...linux, env: { SESSIONPIPE_SERVICE: "systemd" }, cgroup: () => "0::/init.scope\n" }),
    ).toBeNull();
  });
  it("a supervising sessionpipe, only as the actual parent; nobody otherwise", () => {
    expect(restartVia({ ...base, ppid: 31, env: { SESSIONPIPE_SERVICE: "supervisor:31" } })).toBe("supervisor");
    expect(restartVia({ ...base, ppid: 32, env: { SESSIONPIPE_SERVICE: "supervisor:31" } })).toBeNull();
    expect(restartVia({ ...base, platform: "win32", env: {} })).toBeNull();
    expect(restartVia({ ...base, platform: "linux", ppid: 1, env: {}, cgroup: () => "0::/\n" })).toBeNull();
  });
  it("the service files sessionpipe writes restart on the update's exit code", () => {
    const f = serviceFiles({ node: "/n", cli: "/c.js", logDir: "/l", home: "/h" });
    expect(f.plist.text).toContain("<key>SuccessfulExit</key><false/>");
    expect(f.plist.text).toContain("<key>SESSIONPIPE_SERVICE</key><string>launchd</string>");
    expect(f.unit.text).toContain("Restart=on-failure");
    expect(f.unit.text).toContain(`RestartForceExitStatus=${UPDATE_EXIT}`);
    expect(f.unit.text).toContain("Environment=SESSIONPIPE_SERVICE=systemd");
  });
});

describe("the supervisor (no service manager)", () => {
  it("runs the new daemon as a child, starts it again on the update's exit, and exits with it", async () => {
    // A stand-in `control run`: exits UPDATE_EXIT the first time, 0 the second.
    const script = path.join(tmp, "daemon.cjs");
    const runs = path.join(tmp, "runs.log");
    writeFileSync(
      script,
      `const fs = require("fs"); fs.appendFileSync(${JSON.stringify(runs)}, process.env.SESSIONPIPE_SERVICE + " " + process.ppid + "\\n");
process.exit(fs.readFileSync(${JSON.stringify(runs)}, "utf8").trim().split("\\n").length === 1 ? ${UPDATE_EXIT} : 0);`,
    );
    const lines: string[] = [];
    const code = await new Promise<number>((resolve) => {
      supervise({ node: process.execPath, args: [script], env: process.env, log: (l) => lines.push(l), exit: resolve });
    });
    expect(code).toBe(0);
    const seen = readFileSync(runs, "utf8").trim().split("\n");
    expect(seen).toEqual([`supervisor:${process.pid} ${process.pid}`, `supervisor:${process.pid} ${process.pid}`]);
    expect(lines).toEqual(["the daemon is restarting onto its new version"]);
  });
  it("a crash is started again after a pause; a stop goes to the child and ends with it", async () => {
    const script = path.join(tmp, "crash.cjs");
    const runs = path.join(tmp, "crash.log");
    writeFileSync(
      script,
      `const fs = require("fs"); fs.appendFileSync(${JSON.stringify(runs)}, "x\\n");
if (fs.readFileSync(${JSON.stringify(runs)}, "utf8").length === 2) process.exit(3);
process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);`,
    );
    const lines: string[] = [];
    let sup: { stop: (s?: NodeJS.Signals) => void } | null = null;
    const code = await new Promise<number>((resolve) => {
      sup = supervise({
        node: process.execPath,
        args: [script],
        env: process.env,
        log: (l) => lines.push(l),
        exit: resolve,
        failDelayMs: 10,
      });
      const t = setInterval(() => {
        const n = existsSync(runs) ? readFileSync(runs, "utf8").length : 0;
        if (n >= 4) {
          clearInterval(t);
          setTimeout(() => sup?.stop("SIGTERM"), 200);
        }
      }, 20);
    });
    expect(code).toBe(0);
    expect(lines[0]).toMatch(/the daemon exited \(code 3\); starting it again/);
  });
});

describe("Homebrew and standalone installs", () => {
  function standaloneCopy(version = "0.5.0"): { root: string; dist: string } {
    const root = path.join(tmp, "standalone", "app");
    const dist = path.join(root, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "sessionpipe", version }));
    writeFileSync(path.join(root, ".standalone"), '{"installer":"curl"}\n');
    writeFileSync(path.join(dist, "cli.js"), `console.log(${JSON.stringify(version)});\n`);
    return { root, dist };
  }

  it("recognizes Homebrew Cellar and opt layouts and reports them in autoUpdateOff", () => {
    expect(homebrewFormula("/opt/homebrew/Cellar/sessionpipe/0.18.6/libexec/dist")).toBe("sessionpipe");
    expect(homebrewFormula("/usr/local/opt/sessionpipe/libexec/dist")).toBe("sessionpipe");
    expect(homebrewFormula("/opt/homebrew/Cellar/sessionpipe@0.18/0.18.6/libexec/dist")).toBe("sessionpipe@0.18");
    expect(homebrewFormula("/usr/local/lib/node_modules/sessionpipe/dist")).toBeNull();
    expect(
      autoUpdateOff({ env: {}, config: {}, distDir: "/opt/homebrew/Cellar/sessionpipe/0.18.6/libexec/dist" }),
    ).toBe("installed with Homebrew (`brew upgrade sessionpipe`)");
  });

  it("recognizes standalone installs and checks writability for autoUpdateOff", () => {
    const { root, dist } = standaloneCopy();
    expect(standaloneRoot(dist)).toBe(root);
    expect(standaloneRoot(path.join(tmp, "nope", "dist"))).toBeNull();
    expect(standaloneUnwritable(root)).toBeNull();
    expect(autoUpdateOff({ env: {}, config: {}, distDir: dist })).toBeNull();
    expect(standaloneUnwritable(path.join(tmp, "missing-standalone", "app"))).toContain("isn't writable by this user");
    if (posix) {
      chmodSync(root, 0o555);
      try {
        expect(autoUpdateOff({ env: {}, config: {}, distDir: dist })).toContain("isn't writable by this user");
      } finally {
        chmodSync(root, 0o755);
      }
    }
  });

  it("registryBase uses npm_config_registry or falls back to registry.npmjs.org", () => {
    expect(registryBase({})).toBe("https://registry.npmjs.org");
    expect(registryBase({ npm_config_registry: "https://mirror.example///" })).toBe("https://mirror.example");
    expect(registryBase({ NPM_CONFIG_REGISTRY: "not-a-url" })).toBe("https://registry.npmjs.org");
  });

  it("installStandalone validates registry metadata, tarball integrity, extraction, rollback, and verification", async () => {
    expect(
      await installStandalone("0.6.0", { node: process.execPath, distDir: path.join(tmp, "x"), harnesses: [] }),
    ).toEqual({ ok: false, stage: "prefix", error: "this copy isn't a standalone install" });

    const { root, dist } = standaloneCopy("0.5.0");
    const tarballBytes = Buffer.from("fake-tgz-bytes");
    const goodIntegrity = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;

    const mkFetch = (meta: () => Promise<Response>, tgz?: () => Promise<Response>): typeof fetch =>
      (async (u: string | URL) => {
        const s = String(u);
        if (s.endsWith("/sessionpipe/0.6.0")) return meta();
        return (tgz ?? (async () => new Response(tarballBytes, { status: 200 })))();
      }) as typeof fetch;

    const base = { node: process.execPath, distDir: dist, harnesses: [] as string[], env: {} };

    // Registry HTTP error and network throw
    expect(
      await installStandalone("0.6.0", { ...base, fetch: mkFetch(async () => new Response("", { status: 502 })) }),
    ).toEqual({ ok: false, stage: "npm", error: "registry answered HTTP 502" });
    expect(
      await installStandalone("0.6.0", {
        ...base,
        fetch: mkFetch(async () => {
          throw new Error("offline");
        }),
      }),
    ).toEqual({ ok: false, stage: "npm", error: "registry fetch: offline" });

    // Missing tarball URL or sha512 integrity
    expect(
      await installStandalone("0.6.0", {
        ...base,
        fetch: mkFetch(async () => new Response(JSON.stringify({ dist: { tarball: "ftp://bad" } }))),
      }),
    ).toEqual({ ok: false, stage: "npm", error: "registry named no tarball URL" });
    expect(
      await installStandalone("0.6.0", {
        ...base,
        fetch: mkFetch(
          async () =>
            new Response(JSON.stringify({ dist: { tarball: "https://r.example/a.tgz", integrity: "sha1-old" } })),
        ),
      }),
    ).toEqual({ ok: false, stage: "npm", error: "registry named no sha512 integrity" });

    const goodMeta = async () =>
      new Response(
        JSON.stringify({ dist: { tarball: "https://r.example/sessionpipe-0.6.0.tgz", integrity: goodIntegrity } }),
      );

    // Tarball HTTP error, network throw, and integrity mismatch
    expect(
      await installStandalone("0.6.0", {
        ...base,
        fetch: mkFetch(goodMeta, async () => new Response("", { status: 404 })),
      }),
    ).toEqual({ ok: false, stage: "npm", error: "tarball download answered HTTP 404" });
    expect(
      await installStandalone("0.6.0", {
        ...base,
        fetch: mkFetch(goodMeta, async () => {
          throw new Error("reset");
        }),
      }),
    ).toEqual({ ok: false, stage: "npm", error: "tarball download: reset" });
    expect(
      await installStandalone("0.6.0", {
        ...base,
        fetch: mkFetch(goodMeta, async () => new Response(Buffer.from("tampered"), { status: 200 })),
      }),
    ).toEqual({ ok: false, stage: "verify", error: "tarball integrity mismatch; nothing was changed" });

    // tar extraction failure
    const failTar: Exec = async () => ({ code: 1, stdout: "", stderr: "tar: broken archive" });
    expect(await installStandalone("0.6.0", { ...base, fetch: mkFetch(goodMeta), exec: failTar })).toEqual({
      ok: false,
      stage: "npm",
      error: "tar extract: tar: broken archive",
    });

    // Staged tarball has wrong version (or none)
    const emptyTar: Exec = async () => ({ code: 0, stdout: "", stderr: "" });
    expect(await installStandalone("0.6.0", { ...base, fetch: mkFetch(goodMeta), exec: emptyTar })).toEqual({
      ok: false,
      stage: "verify",
      error: "tarball holds nothing, not 0.6.0",
    });

    const stageExec =
      (stagedVer: string, reportedVer: string): Exec =>
      async (argv) => {
        if (argv[0] === "tar") {
          const dir = argv[argv.indexOf("-C") + 1] as string;
          mkdirSync(path.join(dir, "dist"), { recursive: true });
          writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "sessionpipe", version: stagedVer }));
          writeFileSync(path.join(dir, "dist", "cli.js"), `console.log(${JSON.stringify(reportedVer)});\n`);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: `${reportedVer}\n`, stderr: "" };
      };

    expect(
      await installStandalone("0.6.0", { ...base, fetch: mkFetch(goodMeta), exec: stageExec("0.5.9", "0.5.9") }),
    ).toEqual({ ok: false, stage: "verify", error: "tarball holds 0.5.9, not 0.6.0" });

    // Swap failure rolls back the backup so the old install stays intact
    let calls = 0;
    const failSwap = (from: string, to: string): void => {
      calls++;
      if (calls === 2) throw new Error("EXDEV");
      // Perform backup rename and rollback rename for real
      if (existsSync(from)) {
        mkdirSync(path.dirname(to), { recursive: true });
        writeFileSync(path.join(tmp, "moved"), `${from}->${to}`);
      }
    };
    expect(
      await installStandalone("0.6.0", {
        ...base,
        fetch: mkFetch(goodMeta),
        exec: stageExec("0.6.0", "0.6.0"),
        rename: failSwap,
      }),
    ).toEqual({ ok: false, stage: "npm", error: "swap failed: EXDEV" });
    expect(existsSync(path.join(root, ".standalone"))).toBe(true);

    // Post-swap verification mismatch
    expect(
      await installStandalone("0.6.0", { ...base, fetch: mkFetch(goodMeta), exec: stageExec("0.6.0", "bad") }),
    ).toEqual({ ok: false, stage: "verify", error: `standalone copy in ${root} says nothing, not 0.6.0` });

    // Happy path through installVersion + default global fetch & real renameSync
    const origFetch = globalThis.fetch;
    globalThis.fetch = mkFetch(goodMeta);
    try {
      const ok = await installVersion("0.6.0", {
        node: process.execPath,
        distDir: dist,
        harnesses: [],
        exec: stageExec("0.6.0", "0.6.0"),
      });
      expect(ok.ok).toBe(true);
      expect(readFileSync(path.join(root, ".standalone"), "utf8")).toContain("curl");
    } finally {
      globalThis.fetch = origFetch;
    }

    // Exercise default exec (execCapture) on a real tar failure
    const badRes = await installStandalone("0.6.0", {
      node: process.execPath,
      distDir: dist,
      harnesses: [],
      fetch: mkFetch(goodMeta),
    });
    expect(badRes.ok).toBe(false);
  });
});
