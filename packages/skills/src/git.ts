// SPDX-License-Identifier: Apache-2.0
// Git repository import and sync for single skills and multi-skill collections.
// Executes `git` directly via execFileSync (no shell) and validates repo/ref arguments
// against option injection before invoking git.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isValidSlug, readSkillDir, SKILL_IGNORED_NAMES } from "./format.js";
import { canonicalSkillsDir, type LinkDeps, readSymlinkTarget } from "./harnesses.js";
import { discoverSkills, installSkillFromDir, listCollections, readSkillsState, upsertCollection } from "./store.js";
import type { DiscoveredSkill, SkillCollection, SkillHarnessId, SkillsEnv } from "./types.js";

const GITHUB_SHORTHAND_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;

export interface GitRunner {
  run: (args: readonly string[], cwd?: string) => string;
}

const defaultGitRunner: GitRunner = {
  run: (args, cwd) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim(),
};

/** Normalize a Git repo specifier (`owner/repo`, `https://…`, `ssh://…`, `git@…`, or local path). */
export function normalizeGitRepo(raw: string): string {
  const s = raw.trim();
  if (!s || s.startsWith("-") || /[\r\n\0]/.test(s)) {
    throw new Error(`invalid git repository "${raw}"`);
  }
  if (GITHUB_SHORTHAND_RE.test(s) && !existsSync(s)) {
    return `https://github.com/${s}.git`;
  }
  return s;
}

function trimChar(s: string, ch: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === ch) start++;
  while (end > start && s[end - 1] === ch) end--;
  return s.slice(start, end);
}

export function deriveCollectionId(repo: string, subpath?: string): string {
  let trimmed = repo.replace(/\.git$/i, "");
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  const base = trimmed.split(/[/:]/).pop()!;
  const raw = subpath ? `${base}-${path.basename(subpath)}` : base;
  const slug = trimChar(raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-"), "-").slice(0, 64);
  return isValidSlug(slug) ? slug : "git-skills";
}

function findSkillDirs(root: string, fallbackSlug: string): { slug: string; dir: string }[] {
  const found: { slug: string; dir: string }[] = [];
  if (existsSync(path.join(root, "SKILL.md")) || existsSync(path.join(root, "skill.md"))) {
    const scanned = readSkillDir(root, fallbackSlug);
    if (scanned.meta) {
      const fromName = scanned.meta.name.trim().toLowerCase();
      const slug = isValidSlug(fromName) ? fromName : fallbackSlug;
      return [{ slug, dir: root }];
    }
  }
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKILL_IGNORED_NAMES.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (existsSync(path.join(abs, "SKILL.md")) || existsSync(path.join(abs, "skill.md"))) {
        const slug = entry.name.toLowerCase();
        if (isValidSlug(slug) && readSkillDir(abs, slug).meta) {
          found.push({ slug, dir: abs });
          continue;
        }
      }
      walk(abs, depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

export interface SyncGitOptions extends SkillsEnv {
  ref?: string;
  subpath?: string;
  collectionId?: string;
  collectionName?: string;
  harnesses?: readonly SkillHarnessId[];
  overwrite?: boolean;
  git?: GitRunner;
  linkDeps?: LinkDeps;
}

export interface SyncGitResult {
  repo: string;
  commit: string;
  collection: SkillCollection;
  installed: DiscoveredSkill[];
}

/** Shallow-clone a Git repository, install all discovered skills into ~/.agents/skills,
 *  link them to harnesses, and record/update the backing SkillCollection. */
export function syncGitCollection(repoInput: string, opts?: SyncGitOptions): SyncGitResult {
  const repo = normalizeGitRepo(repoInput);
  if (opts?.ref && (!SAFE_REF_RE.test(opts.ref) || opts.ref.startsWith("-") || opts.ref.includes(".."))) {
    throw new Error(`invalid git ref "${opts.ref}"`);
  }
  const git = opts?.git ?? defaultGitRunner;
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-skills-git-"));
  try {
    const cloneArgs = ["clone", "--depth", "1"];
    if (opts?.ref) cloneArgs.push("--branch", opts.ref);
    cloneArgs.push("--", repo, tmp);
    git.run(cloneArgs);

    const commit = git.run(["rev-parse", "HEAD"], tmp);
    const tmpReal = realpathSync(tmp);
    const candidate = opts?.subpath ? path.resolve(tmpReal, opts.subpath) : tmpReal;
    let searchRoot: string;
    try {
      searchRoot = realpathSync(candidate);
      if (!statSync(searchRoot).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new Error(`subpath "${opts?.subpath}" not found in repository`);
    }
    if (searchRoot !== tmpReal && !searchRoot.startsWith(tmpReal + path.sep)) {
      throw new Error(`subpath "${opts?.subpath}" not found in repository`);
    }

    const collectionId = opts?.collectionId ?? deriveCollectionId(repo, opts?.subpath);
    const dirs = findSkillDirs(searchRoot, collectionId);
    if (dirs.length === 0) {
      throw new Error(`no valid SKILL.md folders found in ${repo}`);
    }

    const prevState = readSkillsState(opts);
    const existing = listCollections(opts).find((c) => c.id === collectionId);
    const canonRoot = canonicalSkillsDir(opts);
    for (const d of dirs) {
      const sameCollection = prevState.skills[d.slug]?.collectionId === collectionId;
      const overwrite = opts?.overwrite ?? sameCollection;
      const dest = path.join(canonRoot, d.slug);
      if (!overwrite && (existsSync(dest) || readSymlinkTarget(dest) !== null)) {
        throw new Error(`skill "${d.slug}" already exists in ${canonRoot} (pass overwrite to replace)`);
      }
    }

    const installedSlugs: string[] = [];
    for (const d of dirs) {
      const sameCollection = prevState.skills[d.slug]?.collectionId === collectionId;
      const installed = installSkillFromDir(d.dir, {
        ...opts,
        slug: d.slug,
        collectionId,
        overwrite: opts?.overwrite ?? sameCollection,
      });
      installedSlugs.push(installed.slug);
    }

    const collection = upsertCollection(
      {
        id: collectionId,
        name: opts?.collectionName ?? existing?.name ?? collectionId,
        ...(existing?.description ? { description: existing.description } : {}),
        ...(existing?.color ? { color: existing.color } : {}),
        ...(opts?.harnesses
          ? { defaultHarnesses: [...opts.harnesses] }
          : existing?.defaultHarnesses
            ? { defaultHarnesses: existing.defaultHarnesses }
            : {}),
        ...(existing?.autoSyncMachines ? { autoSyncMachines: existing.autoSyncMachines } : {}),
        source: {
          kind: "git",
          repo,
          ...(opts?.ref ? { ref: opts.ref } : {}),
          ...(opts?.subpath ? { subpath: opts.subpath } : {}),
          commit,
          lastSyncedAt: new Date().toISOString(),
        },
        skills: installedSlugs,
      },
      opts,
    );

    const bySlug = new Map(discoverSkills(opts).map((s) => [s.slug, s]));
    const installed = installedSlugs.map((slug) => bySlug.get(slug)!);
    return { repo, commit, collection, installed };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
