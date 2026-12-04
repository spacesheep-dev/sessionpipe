// SPDX-License-Identifier: Apache-2.0
// End-to-end tests for website/public/install.sh and standalone self-updates.
// Runs against a local mock npm registry serving real tarballs packed from the built
// CLI — never touches the internet or the user's real home directory.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const installScript = path.join(root, "website/public/install.sh");
const cliDir = path.join(root, "packages/cli");
const cliDist = path.join(cliDir, "dist");

interface TarballPkg {
  version: string;
  buf: Buffer;
  integrity: string;
}

/** Pack a fake release tarball of the built CLI at `version` (with package.json and cli.js reporting `version`). */
function makeTarball(workDir: string, version: string): TarballPkg {
  const pkgRoot = path.join(workDir, `pkg-${version}`, "package");
  const distOut = path.join(pkgRoot, "dist");
  mkdirSync(distOut, { recursive: true });
  const realPkg = JSON.parse(readFileSync(path.join(cliDir, "package.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ ...realPkg, version }, null, 2));
  const realVer = String(realPkg.version);
  for (const f of ["cli.js", "hook.js", "worker.js"]) {
    let body = readFileSync(path.join(cliDist, f), "utf8");
    if (version !== realVer) body = body.replaceAll(JSON.stringify(realVer), JSON.stringify(version));
    writeFileSync(path.join(distOut, f), body, { mode: 0o755 });
  }
  const tgz = path.join(workDir, `sessionpipe-${version}.tgz`);
  execFileSync("tar", ["-czf", tgz, "-C", path.dirname(pkgRoot), "package"]);
  const buf = readFileSync(tgz);
  const integrity = `sha512-${createHash("sha512").update(buf).digest("base64")}`;
  return { version, buf, integrity };
}

function runPiped(
  shell: string,
  scriptContent: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(shell, ["-s", "--", ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(scriptContent);
  });
}

describe.skipIf(process.platform === "win32")("website/public/install.sh", () => {
  let suiteTmp: string;
  let tmp: string;
  let server: Server;
  let registryUrl: string;
  let pkgOld: TarballPkg;
  let pkgNew: TarballPkg;
  let latestRef: TarballPkg;
  let tamperTarball = false;

  beforeAll(async () => {
    if (!existsSync(path.join(cliDist, "cli.js"))) {
      execFileSync(process.execPath, [path.join(root, "scripts/build.mjs"), "cli"], { cwd: root });
    }
    suiteTmp = mkdtempSync(path.join(os.tmpdir(), "sp-inst-suite-"));
    pkgOld = makeTarball(suiteTmp, "0.18.5");
    pkgNew = makeTarball(suiteTmp, "0.18.6");
    latestRef = pkgNew;

    server = createServer((req, res) => {
      const u = req.url ?? "";
      const byVer: Record<string, TarballPkg> = {
        latest: latestRef,
        [pkgOld.version]: pkgOld,
        [pkgNew.version]: pkgNew,
      };
      const metaMatch = /^\/sessionpipe\/([^/]+)$/.exec(u);
      if (metaMatch) {
        const entry = byVer[metaMatch[1] as string];
        if (!entry) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            name: "sessionpipe",
            version: entry.version,
            dist: {
              tarball: `${registryUrl}/tarballs/${entry.version}.tgz`,
              integrity: entry.integrity,
            },
          }),
        );
        return;
      }
      const tgzMatch = /^\/tarballs\/([^/]+)\.tgz$/.exec(u);
      if (tgzMatch) {
        const entry = byVer[tgzMatch[1] as string];
        if (!entry) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.end(tamperTarball ? Buffer.from("corrupted-bytes") : entry.buf);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    registryUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(suiteTmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "sp-inst-case-"));
    latestRef = pkgNew;
    tamperTarball = false;
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("passes syntax checks on every available POSIX shell (sh, dash, bash, zsh)", () => {
    for (const sh of ["/bin/sh", "/bin/dash", "/bin/bash", "/bin/zsh"]) {
      if (!existsSync(sh)) continue;
      execFileSync(sh, ["-n", installScript]);
    }
  });

  it("installs cleanly across sh, dash, bash, and zsh and handles spaces in paths", async () => {
    const shells = ["/bin/sh", "/bin/dash", "/bin/bash", "/bin/zsh"].filter((s) => existsSync(s));
    for (const sh of shells) {
      const caseDir = path.join(tmp, `space ${path.basename(sh)} dir`);
      const dataDir = path.join(caseDir, "my data");
      const binDir = path.join(caseDir, "my bin");
      const { stdout } = await execFileAsync(sh, [installScript], {
        env: {
          ...process.env,
          HOME: caseDir,
          SESSIONPIPE_REGISTRY: registryUrl,
          SESSIONPIPE_DATA: dataDir,
          SESSIONPIPE_BIN_DIR: binDir,
        },
      });
      expect(stdout).toContain(`Installed sessionpipe ${pkgNew.version}`);
      const bin = path.join(binDir, "sessionpipe");
      expect(existsSync(path.join(dataDir, "app", ".standalone"))).toBe(true);
      const { stdout: ver } = await execFileAsync(bin, ["--version"]);
      expect(ver.trim()).toBe(pkgNew.version);
    }
  });

  it("works when piped via stdin (`curl | sh -s -- ...`), upgrades in place, and forwards --install", async () => {
    const scriptBody = readFileSync(installScript, "utf8");
    const dataDir = path.join(tmp, "data");
    const binDir = path.join(tmp, "bin");
    const cfgFile = path.join(tmp, "config.json");
    const stateDir = path.join(tmp, "state");
    const env = {
      ...process.env,
      HOME: tmp,
      SESSIONPIPE_REGISTRY: registryUrl,
      SESSIONPIPE_DATA: dataDir,
      SESSIONPIPE_BIN_DIR: binDir,
      SESSIONPIPE_CONFIG: cfgFile,
      SESSIONPIPE_STATE: stateDir,
    };

    // 1. Install pinned older version via stdin pipe
    const r1 = await runPiped("/bin/sh", scriptBody, ["--version", pkgOld.version], env);
    expect(r1.code).toBe(0);
    expect((await execFileAsync(path.join(binDir, "sessionpipe"), ["--version"])).stdout.trim()).toBe(pkgOld.version);

    // 2. Tampered tarball must abort cleanly and keep 0.18.5 intact
    tamperTarball = true;
    const rBad = await runPiped("/bin/sh", scriptBody, ["--version", pkgNew.version], env);
    expect(rBad.code).not.toBe(0);
    expect(rBad.stderr).toContain("tarball integrity check failed");
    expect((await execFileAsync(path.join(binDir, "sessionpipe"), ["--version"])).stdout.trim()).toBe(pkgOld.version);
    tamperTarball = false;

    // 3. Upgrade via piped --install --backfill 0
    mkdirSync(path.join(tmp, ".claude"), { recursive: true });
    writeFileSync(path.join(tmp, ".claude", "settings.json"), "{}");
    const r2 = await runPiped("/bin/sh", scriptBody, ["--install", "--claude-code", "--backfill", "0"], env);
    expect(r2.code).toBe(0);
    expect((await execFileAsync(path.join(binDir, "sessionpipe"), ["--version"])).stdout.trim()).toBe(pkgNew.version);
    expect(existsSync(path.join(dataDir, "sessionpipe-hook"))).toBe(true);

    // 4. Re-running after hooks are installed tells user to run `sessionpipe update`
    const r3 = await runPiped("/bin/sh", scriptBody, [], env);
    expect(r3.code).toBe(0);
    expect(r3.stdout).toContain("sessionpipe update");
  });

  it("self-updates a standalone install via `sessionpipe update` with NO npm on PATH", async () => {
    const dataDir = path.join(tmp, "data");
    const binDir = path.join(tmp, "bin");
    const cfgFile = path.join(tmp, "config.json");
    const stateDir = path.join(tmp, "state");
    const installEnv = {
      ...process.env,
      HOME: tmp,
      SESSIONPIPE_REGISTRY: registryUrl,
      SESSIONPIPE_DATA: dataDir,
      SESSIONPIPE_BIN_DIR: binDir,
    };

    // Install 0.18.5 first
    await execFileAsync("/bin/sh", [installScript, "--version", pkgOld.version], { env: installEnv });
    const bin = path.join(binDir, "sessionpipe");
    expect((await execFileAsync(bin, ["--version"])).stdout.trim()).toBe(pkgOld.version);

    // Now run `sessionpipe update` with a minimal PATH that contains NO npm and NO node (only system tar/sh)
    const { stdout } = await execFileAsync(bin, ["update"], {
      env: {
        HOME: tmp,
        PATH: "/usr/bin:/bin",
        npm_config_registry: registryUrl,
        SESSIONPIPE_DATA: dataDir,
        SESSIONPIPE_CONFIG: cfgFile,
        SESSIONPIPE_STATE: stateDir,
      },
    });
    expect(stdout).toContain(`sessionpipe ${pkgNew.version}`);
    expect((await execFileAsync(bin, ["--version"])).stdout.trim()).toBe(pkgNew.version);
  });

  it("rewrites Homebrew Cellar node paths to stable opt/node in the generated launcher", async () => {
    const fakeBrew = path.join(tmp, "homebrew");
    const cellarBin = path.join(fakeBrew, "Cellar", "node", "24.0.0", "bin");
    const optBin = path.join(fakeBrew, "opt", "node", "bin");
    mkdirSync(cellarBin, { recursive: true });
    mkdirSync(optBin, { recursive: true });
    const wrapper = `#!/bin/sh\nexec "${process.execPath}" "$@"\n`;
    writeFileSync(path.join(cellarBin, "node"), wrapper, { mode: 0o755 });
    writeFileSync(path.join(optBin, "node"), wrapper, { mode: 0o755 });

    const dataDir = path.join(tmp, "data");
    const binDir = path.join(tmp, "bin");
    await execFileAsync("/bin/sh", [installScript], {
      env: {
        ...process.env,
        HOME: tmp,
        PATH: `${cellarBin}:/usr/bin:/bin`,
        SESSIONPIPE_REGISTRY: registryUrl,
        SESSIONPIPE_DATA: dataDir,
        SESSIONPIPE_BIN_DIR: binDir,
      },
    });
    const launcher = readFileSync(path.join(binDir, "sessionpipe"), "utf8");
    expect(launcher).toContain(path.join(optBin, "node"));
    expect(launcher).not.toContain("/Cellar/node/");
  });

  it("works on wget-only machines (no curl) and handles simulated OS/arch, Alpine musl, Windows, and bad flags", async () => {
    // 1. wget-only environment (shim dir has node + fake wget backed by node fetch, no curl)
    const fakeBins = path.join(tmp, "fake-wget-bin");
    mkdirSync(fakeBins, { recursive: true });
    writeFileSync(path.join(fakeBins, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    writeFileSync(
      path.join(fakeBins, "wget"),
      `#!/bin/sh
out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -qO) out="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
exec "${process.execPath}" -e 'const fs=require("node:fs");fetch(process.argv[1]).then(r=>r.arrayBuffer()).then(b=>fs.writeFileSync(process.argv[2],Buffer.from(b)))' "$url" "$out"
`,
      { mode: 0o755 },
    );
    // Provide system tools except curl (GNU tar on Linux spawns gzip for -z)
    for (const tool of ["uname", "tar", "gzip", "mktemp", "rm", "mkdir", "mv", "chmod", "sed", "awk", "cat"]) {
      for (const dir of ["/usr/bin", "/bin"]) {
        if (existsSync(path.join(dir, tool))) {
          writeFileSync(path.join(fakeBins, tool), `#!/bin/sh\nexec "${path.join(dir, tool)}" "$@"\n`, { mode: 0o755 });
          break;
        }
      }
    }
    const dataDir = path.join(tmp, "wget-data");
    const binDir = path.join(tmp, "wget-bin");
    await execFileAsync("/bin/sh", [installScript], {
      env: {
        HOME: tmp,
        PATH: fakeBins,
        SESSIONPIPE_REGISTRY: registryUrl,
        SESSIONPIPE_DATA: dataDir,
        SESSIONPIPE_BIN_DIR: binDir,
      },
    });
    expect((await execFileAsync(path.join(binDir, "sessionpipe"), ["--version"])).stdout.trim()).toBe(pkgNew.version);

    // 2. Simulated Linux x86_64 and Linux aarch64
    for (const [osName, archName] of [
      ["Linux", "x86_64"],
      ["Linux", "aarch64"],
      ["Darwin", "x86_64"],
    ]) {
      const simBin = path.join(tmp, `sim-${osName}-${archName}`);
      mkdirSync(simBin, { recursive: true });
      writeFileSync(
        path.join(simBin, "uname"),
        `#!/bin/sh\ncase "$1" in -s) echo "${osName}" ;; -m) echo "${archName}" ;; esac\n`,
        { mode: 0o755 },
      );
      const d = path.join(tmp, `d-${osName}-${archName}`);
      const b = path.join(tmp, `b-${osName}-${archName}`);
      await execFileAsync("/bin/sh", [installScript], {
        env: {
          ...process.env,
          HOME: tmp,
          PATH: `${simBin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
          SESSIONPIPE_REGISTRY: registryUrl,
          SESSIONPIPE_DATA: d,
          SESSIONPIPE_BIN_DIR: b,
        },
      });
      expect(existsSync(path.join(b, "sessionpipe"))).toBe(true);
    }

    // 3. Simulated Windows (MINGW64) → clear npx hint
    const winBin = path.join(tmp, "sim-win");
    mkdirSync(winBin, { recursive: true });
    writeFileSync(path.join(winBin, "uname"), '#!/bin/sh\necho "MINGW64_NT-10.0"\n', { mode: 0o755 });
    const rWin = await runPiped("/bin/sh", readFileSync(installScript, "utf8"), [], {
      ...process.env,
      HOME: tmp,
      PATH: `${winBin}:/usr/bin:/bin`,
    });
    expect(rWin.code).not.toBe(0);
    expect(rWin.stderr).toContain("npx sessionpipe install");

    // 4. Simulated Alpine / musl Linux with Node < 20 → clear apk hint
    const muslBin = path.join(tmp, "sim-musl");
    mkdirSync(muslBin, { recursive: true });
    writeFileSync(
      path.join(muslBin, "uname"),
      '#!/bin/sh\ncase "$1" in -s) echo "Linux" ;; -m) echo "x86_64" ;; esac\n',
      { mode: 0o755 },
    );
    writeFileSync(path.join(muslBin, "ldd"), '#!/bin/sh\necho "musl libc (x86_64)" >&2\n', { mode: 0o755 });
    // Old Node 18 must be rejected so it reaches the bundled-node / musl check
    writeFileSync(path.join(muslBin, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const rMusl = await runPiped("/bin/sh", readFileSync(installScript, "utf8"), [], {
      HOME: tmp,
      PATH: `${muslBin}:/usr/bin:/bin`,
      SESSIONPIPE_DATA: path.join(tmp, "musl-data"),
      SESSIONPIPE_BIN_DIR: path.join(tmp, "musl-bin"),
    });
    expect(rMusl.code).not.toBe(0);
    expect(rMusl.stderr).toContain("apk add nodejs");

    // 5. --help and unknown option
    const help = await execFileAsync("/bin/sh", [installScript, "--help"]);
    expect(help.stdout).toContain("Usage: install.sh");
    const badOpt = await runPiped("/bin/sh", readFileSync(installScript, "utf8"), ["--bogus"], process.env);
    expect(badOpt.code).not.toBe(0);
    expect(badOpt.stderr).toContain("unknown option: --bogus");
    chmodSync(installScript, 0o755);
  });

  it("prints a cleanup note pointing to `sessionpipe reinstall` when replacing an existing npm global symlink", async () => {
    const local = path.join(tmp, "local");
    const binDir = path.join(local, "bin");
    const npmPkg = path.join(local, "lib", "node_modules", "sessionpipe");
    const dataDir = path.join(tmp, "data");
    mkdirSync(path.join(npmPkg, "dist"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(npmPkg, "package.json"), JSON.stringify({ name: "sessionpipe", version: "0.18.5" }));
    writeFileSync(path.join(npmPkg, "dist", "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    const { symlinkSync } = await import("node:fs");
    symlinkSync(
      path.join("..", "lib", "node_modules", "sessionpipe", "dist", "cli.js"),
      path.join(binDir, "sessionpipe"),
    );

    const { stdout } = await execFileAsync("/bin/sh", [installScript], {
      env: {
        ...process.env,
        HOME: tmp,
        SESSIONPIPE_REGISTRY: registryUrl,
        SESSIONPIPE_DATA: dataDir,
        SESSIONPIPE_BIN_DIR: binDir,
      },
    });
    expect(stdout).toContain(`Installed sessionpipe ${pkgNew.version}`);
    expect(stdout).toContain("an older npm copy remains in");
    expect(stdout).toContain("sessionpipe reinstall");
    expect((await execFileAsync(path.join(binDir, "sessionpipe"), ["--version"])).stdout.trim()).toBe(pkgNew.version);
  });
});
