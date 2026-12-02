// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deriveCollectionId, normalizeGitRepo, syncGitCollection } from "../src/git.js";
import { listCollections, upsertCollection } from "../src/store.js";

const tmps: string[] = [];
function makeTmp(prefix = "sp-skills-git-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmps.push(dir);
  return dir;
}

function initGitRepo(dir: string, branch = "main"): void {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Dev",
        GIT_AUTHOR_EMAIL: "dev@example.com",
        GIT_COMMITTER_NAME: "Dev",
        GIT_COMMITTER_EMAIL: "dev@example.com",
      },
      stdio: "ignore",
    });
  git(["init", "-b", branch]);
  git(["add", "."]);
  git(["commit", "-m", "init"]);
}

afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("git repo normalization and collection id derivation", () => {
  it("normalizes shorthand, URLs, and local paths and rejects option injection", () => {
    const tmp = makeTmp();
    expect(normalizeGitRepo("acme/my-skills")).toBe("https://github.com/acme/my-skills.git");
    expect(normalizeGitRepo("https://github.com/acme/my-skills.git")).toBe("https://github.com/acme/my-skills.git");
    expect(normalizeGitRepo(tmp)).toBe(tmp);
    expect(() => normalizeGitRepo("")).toThrow("invalid git repository");
    expect(() => normalizeGitRepo("--upload-pack=evil")).toThrow("invalid git repository");
    expect(() => normalizeGitRepo("acme/repo\nfoo")).toThrow("invalid git repository");
  });

  it("derives valid collection ids with fallback", () => {
    expect(deriveCollectionId("https://github.com/acme/my-skills.git")).toBe("my-skills");
    expect(deriveCollectionId("git@github.com:acme/repo.git", "packs/design")).toBe("repo-design");
    expect(deriveCollectionId("///")).toBe("git-skills");
  });
});

describe("syncGitCollection", () => {
  it("clones a multi-skill git repo, ignores deep/invalid folders, and preserves collection metadata on resync", () => {
    const home = makeTmp("sp-skills-home-");
    const repo = makeTmp("sp-skills-repo-");
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    mkdirSync(path.join(repo, "skills", "alpha"), { recursive: true });
    mkdirSync(path.join(repo, "skills", "beta"), { recursive: true });
    mkdirSync(path.join(repo, "skills", "nested", "a", "b", "c", "too-deep"), { recursive: true });
    mkdirSync(path.join(repo, "skills", "bad-dir"), { recursive: true });
    mkdirSync(path.join(repo, "skills", ".hidden"), { recursive: true });

    writeFileSync(path.join(repo, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: Alpha skill\n---\n");
    writeFileSync(path.join(repo, "skills", "beta", "skill.md"), "---\nname: beta\ndescription: Beta skill\n---\n");
    writeFileSync(
      path.join(repo, "skills", "nested", "a", "b", "c", "too-deep", "SKILL.md"),
      "---\nname: too-deep\ndescription: Too deep\n---\n",
    );
    writeFileSync(path.join(repo, "skills", "bad-dir", "README.md"), "not a skill");
    initGitRepo(repo, "main");

    // Pre-create collection metadata to ensure sync preserves description/color/autoSyncMachines
    upsertCollection(
      {
        id: "team-pack",
        name: "Team Pack",
        description: "Shared skills",
        color: "blue",
        defaultHarnesses: ["claude-code"],
        autoSyncMachines: ["m_1"],
        source: { kind: "local" },
        skills: [],
      },
      { home, env: {} },
    );

    const res = syncGitCollection(repo, {
      home,
      env: {},
      ref: "main",
      subpath: "skills",
      collectionId: "team-pack",
    });

    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(res.installed.map((s) => s.slug)).toEqual(["alpha", "beta"]);
    expect(res.collection.description).toBe("Shared skills");
    expect(res.collection.color).toBe("blue");
    expect(res.collection.defaultHarnesses).toEqual(["claude-code"]);
    expect(res.collection.autoSyncMachines).toEqual(["m_1"]);
    expect(res.collection.source).toMatchObject({
      kind: "git",
      repo,
      ref: "main",
      subpath: "skills",
      commit: res.commit,
    });
    expect(listCollections({ home, env: {} })).toHaveLength(1);
  });

  it("supports a single-skill root repo and rejects bad ref, bad subpath, or empty repo", () => {
    const home = makeTmp("sp-skills-home-");
    const single = makeTmp("sp-skills-single-");
    writeFileSync(path.join(single, "SKILL.md"), "---\nname: solo-root\ndescription: Root skill\n---\n");
    initGitRepo(single, "main");

    const res = syncGitCollection(single, {
      home,
      env: {},
      harnesses: ["claude-code"],
      collectionName: "Solo Root",
    });
    expect(res.installed).toHaveLength(1);
    expect(res.collection.name).toBe("Solo Root");
    expect(res.collection.defaultHarnesses).toEqual(["claude-code"]);

    // Invalid ref
    expect(() => syncGitCollection(single, { home, env: {}, ref: "-bad" })).toThrow("invalid git ref");
    expect(() => syncGitCollection(single, { home, env: {}, ref: "a..b" })).toThrow("invalid git ref");

    // Missing / escaping subpath
    expect(() => syncGitCollection(single, { home, env: {}, subpath: "../outside" })).toThrow(
      "not found in repository",
    );
    expect(() => syncGitCollection(single, { home, env: {}, subpath: "does-not-exist" })).toThrow(
      "not found in repository",
    );

    // Empty repo (no valid SKILL.md — directory named SKILL.md at root and in nested dir are skipped)
    const empty = makeTmp("sp-skills-empty-");
    mkdirSync(path.join(empty, "SKILL.md"), { recursive: true });
    writeFileSync(path.join(empty, "SKILL.md", "keep.txt"), "not a skill file\n");
    mkdirSync(path.join(empty, "broken-sub", "SKILL.md"), { recursive: true });
    writeFileSync(path.join(empty, "broken-sub", "SKILL.md", "keep.txt"), "not a skill file\n");
    initGitRepo(empty, "main");
    expect(() => syncGitCollection(empty, { home, env: {} })).toThrow("no valid SKILL.md folders found");
  });
});
