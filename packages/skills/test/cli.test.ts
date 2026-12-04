// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main as binMain } from "../src/cli.js";
import { skillsMain } from "../src/commands.js";

const tmps: string[] = [];
function makeTmp(prefix = "sp-skills-cli-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmps.push(dir);
  return dir;
}

function runCli(argv: string[], opts: Parameters<typeof skillsMain>[2]): string[] {
  const lines: string[] = [];
  skillsMain(argv, (line) => lines.push(line), opts);
  return lines;
}

afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("skillsMain CLI", () => {
  it("prints help, empty lists, and handles full lifecycle in text and JSON", () => {
    const home = makeTmp();
    const opts = { home, env: {} };

    expect(runCli(["--help"], opts)[0]).toContain("sessionpipe skills");
    expect(runCli(["help"], opts)[0]).toContain("Usage:");
    expect(runCli([], opts)[0]).toContain("No skills found");
    expect(JSON.parse(runCli(["list", "--json"], opts).join("\n")).skills).toEqual([]);
    expect(runCli(["collections"], opts)[0]).toContain("No skill collections");
    expect(JSON.parse(runCli(["collections", "list", "--json"], opts).join("\n")).collections).toEqual([]);

    // Default stdout writer branch
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      binMain(["--help"]);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    // Create a collection
    expect(runCli(["collections", "create", "core", "Core Skills"], opts)[0]).toContain('Created collection "core"');
    expect(JSON.parse(runCli(["collections", "create", "extra", "Extra", "--json"], opts).join("\n")).id).toBe("extra");
    expect(runCli(["collections"], opts)).toHaveLength(2);

    // Add local skill before any harness exists -> canonical only, then link with all-harnesses fallback
    const localSkill = path.join(home, "src", "writer");
    mkdirSync(path.join(localSkill, "scripts"), { recursive: true });
    writeFileSync(path.join(localSkill, "SKILL.md"), "---\nname: writer\ndescription: Writes docs\n---\n");
    writeFileSync(path.join(localSkill, "scripts", "lint.sh"), "#!/bin/sh\necho ok\n");

    const plainSkill = path.join(home, "src", "plain");
    mkdirSync(plainSkill, { recursive: true });
    writeFileSync(path.join(plainSkill, "SKILL.md"), "---\nname: plain\ndescription: Plain skill\n---\n");

    expect(runCli(["add", plainSkill], opts)[0]).toContain("canonical only");
    expect(runCli(["list"], opts).join("\n")).toContain("unlinked");
    expect(runCli(["link", "plain"], opts)[0]).toContain("Linked plain");
    expect(runCli(["add", localSkill, "--slug", "writer-plain"], opts)[0]).toContain("Installed writer-plain");
    expect(
      runCli(["add", localSkill, "--slug", "writer", "--collection", "core", "--harness", "claude-code"], opts)[0],
    ).toContain("Installed writer");
    expect(
      JSON.parse(
        runCli(["add", localSkill, "--slug", "writer-link", "--link", "--overwrite", "--json"], opts).join("\n"),
      ).source,
    ).toBe("symlink");

    // List & inspect in text + JSON (with and without scripts)
    const listOut = runCli(["list"], opts).join("\n");
    expect(listOut).toContain("writer");
    expect(listOut).toContain("scripts");
    expect(listOut).toContain("[core]");
    expect(listOut).toContain("plain");

    const inspectText = runCli(["inspect", "writer"], opts).join("\n");
    expect(inspectText).toContain("writer (writer)");
    expect(inspectText).toContain("includes scripts/");
    expect(inspectText).toContain("claude-code: linked");
    expect(JSON.parse(runCli(["inspect", "writer", "--json"], opts).join("\n")).slug).toBe("writer");
    expect(runCli(["inspect", "plain"], opts).join("\n")).not.toContain("includes scripts/");

    // Link & unlink (detected harnesses)
    expect(runCli(["link", "writer-plain"], opts)[0]).toContain("Linked writer-plain");
    expect(
      JSON.parse(runCli(["link", "writer", "--harness", "claude-code,codex", "--json"], opts).join("\n")).links,
    ).toHaveLength(2);
    expect(runCli(["unlink", "writer", "--harness", "codex"], opts)[0]).toContain("Unlinked writer: codex");
    expect(runCli(["unlink", "writer", "--harness", "cursor"], opts)[0]).toContain("Unlinked writer: none");
    expect(
      JSON.parse(runCli(["unlink", "writer", "--harness", "claude-code", "--json"], opts).join("\n")).removed,
    ).toEqual(["claude-code"]);

    // Adopt a harness-local skill
    const claudeLocal = path.join(home, ".claude", "skills", "local-only");
    mkdirSync(claudeLocal, { recursive: true });
    writeFileSync(path.join(claudeLocal, "SKILL.md"), "---\nname: local-only\ndescription: Local\n---\n");
    expect(
      runCli(
        ["adopt", "local-only", "--from", "claude-code", "--harness", "claude-code", "--collection", "core"],
        opts,
      )[0],
    ).toContain("Adopted local-only");

    const claudeLocal2 = path.join(home, ".claude", "skills", "local-two");
    mkdirSync(claudeLocal2, { recursive: true });
    writeFileSync(path.join(claudeLocal2, "SKILL.md"), "---\nname: local-two\ndescription: Local 2\n---\n");
    expect(JSON.parse(runCli(["adopt", "local-two", "--json"], opts).join("\n")).slug).toBe("local-two");

    // Pack by slug & by path with and without --out
    const outTar = path.join(home, "writer.tar.gz");
    expect(runCli(["pack", "writer"], opts)[0]).toContain("Packed writer:");
    expect(runCli(["pack", "writer", "--out", outTar], opts)[0]).toContain(outTar);
    expect(existsSync(outTar)).toBe(true);
    expect(JSON.parse(runCli(["pack", localSkill, "--json"], opts).join("\n")).slug).toBe("writer");

    // Remove (unlink only vs --canonical + --json)
    expect(runCli(["remove", "writer-plain"], opts)[0]).toContain("Removed writer-plain");
    expect(runCli(["remove", "writer-plain", "--canonical"], opts)[0]).toContain("canonical deleted");
    expect(
      JSON.parse(runCli(["remove", "writer-link", "--canonical", "--json"], opts).join("\n")).removedCanonical,
    ).toBe(true);

    // Delete collection
    expect(runCli(["collections", "delete", "extra"], opts)[0]).toContain('Deleted collection "extra"');
    expect(JSON.parse(runCli(["collections", "delete", "core", "--json"], opts).join("\n")).deleted).toBe("core");
  });

  it("adds and syncs git collections through CLI", () => {
    const home = makeTmp();
    const repo = makeTmp("sp-skills-gitcli-");
    mkdirSync(path.join(repo, "pack", "demo-skill"), { recursive: true });
    writeFileSync(path.join(repo, "pack", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo\n---\n");
    const runGit = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Dev",
          GIT_AUTHOR_EMAIL: "dev@example.com",
          GIT_COMMITTER_NAME: "Dev",
          GIT_COMMITTER_EMAIL: "dev@example.com",
        },
        stdio: "ignore",
      });
    runGit(["init", "-b", "main"]);
    runGit(["add", "."]);
    runGit(["commit", "-m", "init"]);

    // Use a bare `.git` directory so `add` recognizes it as a git repo rather than a plain folder
    const bare = `${makeTmp("sp-skills-bare-")}.git`;
    tmps.push(bare);
    execFileSync("git", ["clone", "--bare", repo, bare], { stdio: "ignore" });

    const opts = { home, env: {} };
    expect(runCli(["add", bare], opts)[0]).toContain("Synced 1 skill(s)");
    expect(
      runCli(
        [
          "add",
          bare,
          "--ref",
          "main",
          "--subpath",
          "pack",
          "--collection",
          "team",
          "--harness",
          "claude-code",
          "--overwrite",
        ],
        opts,
      )[0],
    ).toContain('Synced 1 skill(s) into collection "team"');
    expect(
      JSON.parse(
        runCli(
          ["add", bare, "--ref", "main", "--subpath", "pack", "--collection", "team2", "--overwrite", "--json"],
          opts,
        ).join("\n"),
      ).collection.id,
    ).toBe("team2");

    expect(runCli(["collections"], opts).join("\n")).toContain(`git:${bare}`);
    expect(runCli(["collections", "sync", "team2"], opts)[0]).toContain('Synced "team2"');
    expect(runCli(["collections", "sync", "team", "--overwrite"], opts)[0]).toContain('Synced "team"');
    expect(JSON.parse(runCli(["collections", "sync", "--overwrite", "--json"], opts).join("\n")).synced).toHaveLength(
      3,
    );

    // Local non-bare multi-skill git repo, trailing-slash bare repo (case-insensitive .GIT), and --ref/--subpath flags
    const upperBare = `${makeTmp("sp-skills-upper-")}.GIT`;
    tmps.push(upperBare);
    execFileSync("git", ["clone", "--bare", repo, upperBare], { stdio: "ignore" });
    expect(runCli(["add", repo, "--collection", "local-git", "--overwrite"], opts)[0]).toContain(
      'Synced 1 skill(s) into collection "local-git"',
    );
    expect(runCli(["add", `${upperBare}/`, "--collection", "bare-slash", "--overwrite"], opts)[0]).toContain(
      'Synced 1 skill(s) into collection "bare-slash"',
    );
    expect(
      runCli(
        ["add", repo, "--ref", "main", "--subpath", "pack", "--collection", "local-flags", "--overwrite"],
        opts,
      )[0],
    ).toContain('Synced 1 skill(s) into collection "local-flags"');
  });

  it("reports usage and validation errors cleanly", () => {
    const home = makeTmp();
    const opts = { home, env: {} };
    expect(() => runCli(["add", "--slug"], opts)).toThrow("--slug requires a value");
    expect(() => runCli(["add", "--slug", "--json"], opts)).toThrow("--slug requires a value");
    expect(() => runCli(["inspect"], opts)).toThrow("usage:");
    expect(() => runCli(["inspect", "missing"], opts)).toThrow('skill "missing" not found');
    expect(() => runCli(["adopt"], opts)).toThrow("usage:");
    expect(() => runCli(["adopt", "x", "--from", "bogus"], opts)).toThrow('unknown harness "bogus"');
    expect(() => runCli(["add"], opts)).toThrow("usage:");
    expect(() => runCli(["link"], opts)).toThrow("usage:");
    expect(() => runCli(["link", "x", "--harness", "claude-code,claude-code,bogus"], opts)).toThrow(
      'unknown harness "bogus"',
    );
    expect(() => runCli(["unlink"], opts)).toThrow("usage:");
    expect(() => runCli(["remove"], opts)).toThrow("usage:");
    expect(() => runCli(["pack"], opts)).toThrow("usage:");
    expect(() => runCli(["collections", "create", "only-id"], opts)).toThrow("usage:");
    expect(() => runCli(["collections", "delete"], opts)).toThrow("usage:");
    expect(() => runCli(["collections", "delete", "missing"], opts)).toThrow('collection "missing" not found');
    expect(() => runCli(["collections", "sync"], opts)).toThrow("no git collections to sync");
    expect(() => runCli(["collections", "sync", "nope"], opts)).toThrow('git collection "nope" not found');
    expect(() => runCli(["collections", "wat"], opts)).toThrow('unknown collections action "wat"');
    expect(() => runCli(["wat"], opts)).toThrow('unknown skills subcommand "wat"');
  });

  it("runs directly as a standalone bin script and guards isMain on import", async () => {
    const distCli = path.resolve(import.meta.dirname, "..", "dist", "cli.js");
    const out = execFileSync(process.execPath, [distCli, "--help"], { encoding: "utf8" });
    expect(out).toContain("sessionpipe skills");

    const cliSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.ts");
    const savedArgv = process.argv;
    const tmp = makeTmp();
    try {
      const load = async (argv: string[]) => {
        const buf: string[] = [];
        const spy = vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => {
          buf.push(s);
          return true;
        }) as typeof process.stdout.write);
        process.argv = argv;
        vi.resetModules();
        try {
          await import("../src/cli.js");
        } finally {
          spy.mockRestore();
        }
        return buf.join("");
      };
      expect(await load([process.execPath, cliSrc, "--help"])).toContain("sessionpipe skills");
      if (process.platform !== "win32") {
        const link = path.join(tmp, "sessionpipe-skills");
        symlinkSync(cliSrc, link);
        expect(await load([process.execPath, link, "--help"])).toContain("sessionpipe skills");
      }
      expect(await load([process.execPath, path.join(tmp, "missing.js")])).toBe("");
      expect(await load([process.execPath])).toBe("");
    } finally {
      process.argv = savedArgv;
      vi.resetModules();
    }
  });
});
