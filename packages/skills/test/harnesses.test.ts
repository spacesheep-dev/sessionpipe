// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalSkillsDir,
  detectedHarnesses,
  harnessTargets,
  isSkillHarnessId,
  projectToHarness,
  readSymlinkTarget,
  removeProjection,
  resolveHome,
  safeRealpath,
  skillsStateFile,
} from "../src/harnesses.js";

const tmps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sp-skills-hrn-"));
  tmps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("harnesses and path resolution", () => {
  it("resolves canonical skills dir and state file across platforms and env overrides", () => {
    const home = makeTmp();
    expect(resolveHome()).toBe(os.homedir());
    expect(resolveHome({ home })).toBe(home);
    expect(canonicalSkillsDir()).toContain(".agents");
    expect(skillsStateFile()).toContain("skills.json");
    expect(canonicalSkillsDir({ home, env: {} })).toBe(path.join(home, ".agents", "skills"));
    expect(canonicalSkillsDir({ home, env: { SESSIONPIPE_SKILLS_DIR: path.join(home, "custom") } })).toBe(
      path.join(home, "custom"),
    );
    expect(canonicalSkillsDir({ skillsDir: path.join(home, "direct") })).toBe(path.join(home, "direct"));

    expect(skillsStateFile({ home, platform: "darwin", env: {} })).toBe(
      path.join(home, ".config", "sessionpipe", "skills.json"),
    );
    expect(skillsStateFile({ home, platform: "linux", env: { XDG_CONFIG_HOME: path.join(home, "xdg") } })).toBe(
      path.join(home, "xdg", "sessionpipe", "skills.json"),
    );
    expect(skillsStateFile({ home, platform: "win32", env: {} })).toBe(
      path.join(home, "AppData", "Roaming", "sessionpipe", "skills.json"),
    );
    expect(skillsStateFile({ home, platform: "win32", env: { APPDATA: path.join(home, "roam") } })).toBe(
      path.join(home, "roam", "sessionpipe", "skills.json"),
    );
    expect(skillsStateFile({ home, env: { SESSIONPIPE_SKILLS_STATE: path.join(home, "st.json") } })).toBe(
      path.join(home, "st.json"),
    );
    expect(skillsStateFile({ stateFile: path.join(home, "explicit.json") })).toBe(path.join(home, "explicit.json"));
  });

  it("validates harness ids and detects installed harnesses", () => {
    const home = makeTmp();
    expect(isSkillHarnessId("claude-code")).toBe(true);
    expect(isSkillHarnessId("unknown")).toBe(false);
    expect(harnessTargets({ home }).map((t) => t.id)).toEqual([
      "claude-code",
      "codex",
      "gemini-cli",
      "antigravity",
      "cursor",
    ]);
    expect(detectedHarnesses({ home })).toEqual([]);
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    mkdirSync(path.join(home, ".cursor", "skills"), { recursive: true });
    expect(detectedHarnesses({ home })).toEqual(["claude-code", "cursor"]);
  });

  it("projects via symlink (or win32 junction) and falls back to managed copy when symlink fails", () => {
    const root = makeTmp();
    const src = path.join(root, "canon", "my-skill");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "SKILL.md"), "---\nname: my-skill\ndescription: ok\n---\n");

    const linkDest = path.join(root, "claude", "my-skill");
    expect(projectToHarness(src, linkDest, process.platform)).toBe("linked");
    expect(readSymlinkTarget(linkDest)).toBe(src);
    expect(safeRealpath(linkDest)).toBe(safeRealpath(src));
    expect(readSymlinkTarget(src)).toBeNull();
    expect(readSymlinkTarget(path.join(root, "missing"))).toBeNull();
    expect(safeRealpath(path.join(root, "missing"))).toBeNull();

    // Verify win32 chooses junction and posix chooses dir
    let capturedType = "";
    const winDest = path.join(root, "win", "my-skill");
    expect(
      projectToHarness(src, winDest, "win32", {
        symlink: (_t, _d, kind) => {
          capturedType = kind;
        },
      }),
    ).toBe("linked");
    expect(capturedType).toBe("junction");
    expect(
      projectToHarness(src, path.join(root, "posix", "my-skill"), "darwin", {
        symlink: (_t, _d, kind) => {
          capturedType = kind;
        },
      }),
    ).toBe("linked");
    expect(capturedType).toBe("dir");

    // Fallback to copy when symlink throws
    const copyDest = path.join(root, "fallback", "my-skill");
    expect(
      projectToHarness(src, copyDest, "win32", {
        symlink: () => {
          throw new Error("EPERM");
        },
      }),
    ).toBe("copied");
    expect(readFileSync(path.join(copyDest, "SKILL.md"), "utf8")).toContain("my-skill");

    removeProjection(linkDest);
    removeProjection(copyDest);
    expect(existsSync(linkDest)).toBe(false);
    expect(existsSync(copyDest)).toBe(false);
  });
});
