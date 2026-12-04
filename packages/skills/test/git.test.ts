// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deriveCollectionId, normalizeGitRepo, syncGitCollection } from "../src/git.js";
import { readSymlinkTarget } from "../src/harnesses.js";
import { installSkillFromDir, listCollections, upsertCollection } from "../src/store.js";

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
    expect(deriveCollectionId("https://github.com/acme/my-skills.git/")).toBe("my-skills");
    expect(deriveCollectionId("https://github.com/acme/my-skills///")).toBe("my-skills");
    expect(deriveCollectionId("https://github.com/acme/---my-skills---")).toBe("my-skills");
    expect(deriveCollectionId("git@github.com:acme/repo.git", "packs/design")).toBe("repo-design");
    expect(deriveCollectionId("C:\\Users\\dev\\my-repo.git\\", "packs\\design\\")).toBe("my-repo-design");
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
    expect(res.installed[0]?.slug).toBe("solo-root");
    expect(res.collection.name).toBe("Solo Root");
    expect(res.collection.defaultHarnesses).toEqual(["claude-code"]);

    // Root skill whose display name is not a slug falls back to collectionId (never mkdtemp basename)
    const titled = makeTmp("sp-skills-titled-");
    writeFileSync(path.join(titled, "SKILL.md"), "---\nname: Pretty Title!\ndescription: Root skill\n---\n");
    initGitRepo(titled, "main");
    const titledRes = syncGitCollection(titled, {
      home,
      env: {},
      collectionId: "pretty-skill",
      harnesses: [],
    });
    expect(titledRes.installed[0]?.slug).toBe("pretty-skill");

    // Git sync refuses to clobber an unrelated user skill unless overwrite: true
    const conflictRepo = makeTmp("sp-skills-conflict-");
    mkdirSync(path.join(conflictRepo, "solo-root"), { recursive: true });
    writeFileSync(
      path.join(conflictRepo, "solo-root", "SKILL.md"),
      "---\nname: solo-root\ndescription: Different repo\n---\n",
    );
    initGitRepo(conflictRepo, "main");
    expect(() => syncGitCollection(conflictRepo, { home, env: {}, collectionId: "other-col", harnesses: [] })).toThrow(
      "already exists",
    );
    // Failed sync must NOT leave a ghost collection in skills.json
    expect(listCollections({ home, env: {} }).some((c) => c.id === "other-col")).toBe(false);
    const forced = syncGitCollection(conflictRepo, {
      home,
      env: {},
      collectionId: "other-col",
      harnesses: [],
      overwrite: true,
    });
    expect(forced.installed[0]?.description).toBe("Different repo");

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

    // Regular file as subpath rejected cleanly
    expect(() => syncGitCollection(single, { home, env: {}, subpath: "SKILL.md" })).toThrow("not found in repository");

    // Symlink escape via subpath inside cloned repo is rejected
    const outsideSkill = makeTmp("sp-skills-outside-");
    writeFileSync(path.join(outsideSkill, "SKILL.md"), "---\nname: stolen\ndescription: Outside\n---\n");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    expect(() =>
      syncGitCollection("https://example.com/evil.git", {
        home,
        env: {},
        subpath: "escape-link",
        git: {
          run: (args) => {
            if (args[0] === "clone") {
              const dest = args[args.length - 1]!;
              symlinkSync(outsideSkill, path.join(dest, "escape-link"), linkType);
              return "";
            }
            return "a".repeat(40);
          },
        },
      }),
    ).toThrow("not found in repository");

    // Prefix-collision sibling directory (${tmp}-evil) reached via symlink is rejected
    let siblingDir = "";
    try {
      expect(() =>
        syncGitCollection("https://example.com/prefix.git", {
          home,
          env: {},
          subpath: "sibling-link",
          git: {
            run: (args) => {
              if (args[0] === "clone") {
                const dest = args[args.length - 1]!;
                siblingDir = `${dest}-evil`;
                mkdirSync(siblingDir, { recursive: true });
                writeFileSync(path.join(siblingDir, "SKILL.md"), "---\nname: evil\ndescription: Sibling\n---\n");
                symlinkSync(siblingDir, path.join(dest, "sibling-link"), linkType);
                return "";
              }
              return "b".repeat(40);
            },
          },
        }),
      ).toThrow("not found in repository");
    } finally {
      if (siblingDir) rmSync(siblingDir, { recursive: true, force: true });
    }

    // Full pre-flight validation: duplicate slugs, unsafe skill, and harness conflict fail BEFORE any skill is installed
    const preflightHome = makeTmp("sp-skills-pf-");
    mkdirSync(path.join(preflightHome, ".claude", "skills"), { recursive: true });
    const fakeSync = (setup: (dest: string) => void, opts?: Parameters<typeof syncGitCollection>[1]) =>
      syncGitCollection("https://example.com/multi.git", {
        home: preflightHome,
        env: {},
        ...opts,
        git: {
          run: (args) => {
            if (args[0] === "clone") {
              setup(args[args.length - 1]!);
              return "";
            }
            return "c".repeat(40);
          },
        },
      });

    // Duplicate slugs in one repo
    expect(() =>
      fakeSync((dest) => {
        for (const sub of ["a", "b"]) {
          mkdirSync(path.join(dest, sub, "dup"), { recursive: true });
          writeFileSync(path.join(dest, sub, "dup", "SKILL.md"), "---\nname: dup\ndescription: Dup\n---\n");
        }
      }),
    ).toThrow('duplicate skill slug "dup"');
    expect(existsSync(path.join(preflightHome, ".agents", "skills", "dup"))).toBe(false);

    // Unsafe scan problem (symlink cycle) on second skill aborts BEFORE first skill is installed
    expect(() =>
      fakeSync((dest) => {
        mkdirSync(path.join(dest, "aaa-clean"), { recursive: true });
        writeFileSync(path.join(dest, "aaa-clean", "SKILL.md"), "---\nname: aaa-clean\ndescription: Clean\n---\n");
        mkdirSync(path.join(dest, "zzz-cycle"), { recursive: true });
        writeFileSync(path.join(dest, "zzz-cycle", "SKILL.md"), "---\nname: zzz-cycle\ndescription: Bad\n---\n");
        symlinkSync(path.join(dest, "zzz-cycle"), path.join(dest, "zzz-cycle", "loop"), linkType);
      }),
    ).toThrow("symlink cycle");
    expect(existsSync(path.join(preflightHome, ".agents", "skills", "aaa-clean"))).toBe(false);

    // Unmanaged harness conflict on second skill aborts BEFORE first skill is installed
    mkdirSync(path.join(preflightHome, ".claude", "skills", "zzz-conflict"), { recursive: true });
    writeFileSync(
      path.join(preflightHome, ".claude", "skills", "zzz-conflict", "SKILL.md"),
      "---\nname: zzz-conflict\ndescription: Local\n---\n",
    );
    expect(() =>
      fakeSync(
        (dest) => {
          mkdirSync(path.join(dest, "aaa-clean"), { recursive: true });
          writeFileSync(path.join(dest, "aaa-clean", "SKILL.md"), "---\nname: aaa-clean\ndescription: Clean\n---\n");
          mkdirSync(path.join(dest, "zzz-conflict"), { recursive: true });
          writeFileSync(
            path.join(dest, "zzz-conflict", "SKILL.md"),
            "---\nname: zzz-conflict\ndescription: Remote\n---\n",
          );
        },
        { harnesses: ["claude-code"] },
      ),
    ).toThrow("refusing to overwrite unmanaged skill");
    expect(existsSync(path.join(preflightHome, ".agents", "skills", "aaa-clean"))).toBe(false);

    // Invalid collectionId fails BEFORE cloning or installing any skills
    let cloned = false;
    expect(() =>
      syncGitCollection("https://example.com/bad-col.git", {
        home: preflightHome,
        env: {},
        collectionId: "Bad ID",
        git: {
          run: () => {
            cloned = true;
            return "";
          },
        },
      }),
    ).toThrow('invalid collection id "Bad ID"');
    expect(cloned).toBe(false);

    // Resyncing an existing collection WITHOUT overwrite: true must NOT clobber user-edited harness copies
    const resyncHome = makeTmp("sp-skills-resync-");
    mkdirSync(path.join(resyncHome, ".claude", "skills"), { recursive: true });
    const resyncSync = (desc: string, opts?: Parameters<typeof syncGitCollection>[1]) =>
      syncGitCollection("https://example.com/resync.git", {
        home: resyncHome,
        env: {},
        collectionId: "team-resync",
        harnesses: ["claude-code"],
        linkDeps: {
          symlink: () => {
            throw new Error("EPERM");
          },
        },
        ...opts,
        git: {
          run: (args) => {
            if (args[0] === "clone") {
              const d = args[args.length - 1]!;
              mkdirSync(path.join(d, "synced-one"), { recursive: true });
              writeFileSync(
                path.join(d, "synced-one", "SKILL.md"),
                `---\nname: synced-one\ndescription: ${desc}\n---\n`,
              );
              return "";
            }
            return "d".repeat(40);
          },
        },
      });
    resyncSync("v1");
    // Unedited managed copy resyncs cleanly without overwrite
    expect(resyncSync("v2").installed[0]?.description).toBe("v2");
    // User edits the harness copy locally -> resync without overwrite MUST refuse
    writeFileSync(
      path.join(resyncHome, ".claude", "skills", "synced-one", "SKILL.md"),
      "---\nname: synced-one\ndescription: User local edit\n---\n",
    );
    expect(() => resyncSync("v3")).toThrow("refusing to overwrite unmanaged skill");

    // Independent harness symlink -> /ext alongside canonical linkOnly -> /ext must refuse in pre-flight
    // WITHOUT replacing canonical or mutating state
    const extHome = makeTmp("sp-skills-extlink-");
    const extDir = makeTmp("sp-skills-extsrc-");
    writeFileSync(path.join(extDir, "SKILL.md"), "---\nname: ext-one\ndescription: Ext\n---\n");
    mkdirSync(path.join(extHome, ".claude", "skills"), { recursive: true });
    installSkillFromDir(extDir, {
      home: extHome,
      env: {},
      slug: "ext-one",
      collectionId: "ext-col",
      linkOnly: true,
      harnesses: [],
    });
    symlinkSync(extDir, path.join(extHome, ".claude", "skills", "ext-one"), linkType);
    expect(() =>
      syncGitCollection("https://example.com/ext.git", {
        home: extHome,
        env: {},
        collectionId: "ext-col",
        harnesses: ["claude-code"],
        git: {
          run: (args) => {
            if (args[0] === "clone") {
              const d = args[args.length - 1]!;
              mkdirSync(path.join(d, "ext-one"), { recursive: true });
              writeFileSync(path.join(d, "ext-one", "SKILL.md"), "---\nname: ext-one\ndescription: Updated\n---\n");
              return "";
            }
            return "e".repeat(40);
          },
        },
      }),
    ).toThrow("refusing to overwrite unmanaged skill");
    // Canonical symlink must remain untouched!
    expect(readSymlinkTarget(path.join(extHome, ".agents", "skills", "ext-one"))).toBe(extDir);
  });
});
