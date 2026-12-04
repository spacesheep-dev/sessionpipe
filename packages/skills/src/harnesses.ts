// SPDX-License-Identifier: Apache-2.0
// Multi-harness skill directory registry and safe symlink/junction/copy projection.
import { cpSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SKILL_HARNESS_IDS, type SkillHarnessId, type SkillsEnv } from "./types.js";

export interface HarnessSkillTarget {
  id: SkillHarnessId;
  label: string;
  /** Parent config directory used to detect whether the harness is installed on this computer. */
  homeDir: string;
  /** Directory where this harness discovers user-global skills. */
  skillsDir: string;
  /** True when the harness also reads ~/.agents/skills natively without a symlink. */
  readsCanonicalNatively: boolean;
}

export function resolveHome(opts?: SkillsEnv): string {
  return opts?.home ?? os.homedir();
}

export function canonicalSkillsDir(opts?: SkillsEnv): string {
  if (opts?.skillsDir) return path.resolve(opts.skillsDir);
  const env = opts?.env ?? process.env;
  if (env.SESSIONPIPE_SKILLS_DIR) return path.resolve(env.SESSIONPIPE_SKILLS_DIR);
  return path.join(resolveHome(opts), ".agents", "skills");
}

export function skillsStateFile(opts?: SkillsEnv): string {
  if (opts?.stateFile) return path.resolve(opts.stateFile);
  const env = opts?.env ?? process.env;
  if (env.SESSIONPIPE_SKILLS_STATE) return path.resolve(env.SESSIONPIPE_SKILLS_STATE);
  const platform = opts?.platform ?? process.platform;
  const home = resolveHome(opts);
  if (platform === "win32") {
    return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "sessionpipe", "skills.json");
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "sessionpipe", "skills.json");
}

export function harnessTargets(opts?: SkillsEnv): HarnessSkillTarget[] {
  const home = resolveHome(opts);
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      homeDir: path.join(home, ".claude"),
      skillsDir: path.join(home, ".claude", "skills"),
      readsCanonicalNatively: false,
    },
    {
      id: "codex",
      label: "Codex",
      homeDir: path.join(home, ".codex"),
      skillsDir: path.join(home, ".codex", "skills"),
      readsCanonicalNatively: true,
    },
    {
      id: "gemini-cli",
      label: "Gemini CLI",
      homeDir: path.join(home, ".gemini"),
      skillsDir: path.join(home, ".gemini", "skills"),
      readsCanonicalNatively: false,
    },
    {
      id: "antigravity",
      label: "Antigravity",
      homeDir: path.join(home, ".gemini", "antigravity-cli"),
      skillsDir: path.join(home, ".gemini", "antigravity-cli", "skills"),
      readsCanonicalNatively: true,
    },
    {
      id: "cursor",
      label: "Cursor",
      homeDir: path.join(home, ".cursor"),
      skillsDir: path.join(home, ".cursor", "skills"),
      readsCanonicalNatively: false,
    },
  ];
}

export function isSkillHarnessId(value: string): value is SkillHarnessId {
  return (SKILL_HARNESS_IDS as readonly string[]).includes(value);
}

/** Harnesses whose config or skills directory currently exists on this computer. */
export function detectedHarnesses(opts?: SkillsEnv): SkillHarnessId[] {
  return harnessTargets(opts)
    .filter((t) => existsSync(t.homeDir) || existsSync(t.skillsDir))
    .map((t) => t.id);
}

/** Resolve real path when possible, returning null if missing or broken. */
export function safeRealpath(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/** Resolve the target of a symlink (absolute), or null if `p` is not a symlink. */
export function readSymlinkTarget(p: string): string | null {
  try {
    if (!lstatSync(p).isSymbolicLink()) return null;
    const raw = readlinkSync(p);
    return path.resolve(path.dirname(p), raw);
  } catch {
    return null;
  }
}

export interface LinkDeps {
  symlink?: (target: string, dest: string, type: "dir" | "junction") => void;
}

/** Project `canonicalPath` into a harness's skills directory as a symlink (junction on win32),
 *  falling back to a managed copy when symlink creation is refused by the OS. */
export function projectToHarness(
  canonicalPath: string,
  destPath: string,
  platform: NodeJS.Platform = process.platform,
  deps?: LinkDeps,
): "linked" | "copied" {
  mkdirSync(path.dirname(destPath), { recursive: true });
  const linkFn = deps?.symlink ?? ((t: string, d: string, kind: "dir" | "junction") => symlinkSync(t, d, kind));
  const linkType: "dir" | "junction" = platform === "win32" ? "junction" : "dir";
  try {
    linkFn(canonicalPath, destPath, linkType);
    return "linked";
  } catch {
    cpSync(canonicalPath, destPath, { recursive: true });
    return "copied";
  }
}

/** Remove an existing projection at `destPath` (symlink or directory copy). */
export function removeProjection(destPath: string): void {
  rmSync(destPath, { recursive: true, force: true });
}
