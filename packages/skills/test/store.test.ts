// SPDX-License-Identifier: Apache-2.0
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { packSkillDir } from "../src/archive.js";
import { canonicalSkillsDir, readSymlinkTarget, skillsStateFile } from "../src/harnesses.js";
import {
  adoptSkill,
  buildSkillInventory,
  deleteCollection,
  discoverSkills,
  installSkillBundle,
  installSkillFromDir,
  linkSkill,
  listCollections,
  readSkillsState,
  removeSkill,
  unlinkSkill,
  upsertCollection,
  walkPathToTarget,
  writeSkillsState,
} from "../src/store.js";
import { SKILL_LIMITS, type SkillsEnv } from "../src/types.js";

const tmps: string[] = [];
function makeHome(): { home: string; env: SkillsEnv } {
  const home = mkdtempSync(path.join(os.tmpdir(), "sp-skills-store-"));
  tmps.push(home);
  return { home, env: { home, env: {} } };
}

function writeSkill(dir: string, slug: string, desc = "Test skill", withScript = false): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${slug}\ndescription: ${desc}\n---\nDo ${slug}.\n`);
  if (withScript) {
    mkdirSync(path.join(dir, "scripts"), { recursive: true });
    writeFileSync(path.join(dir, "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
  }
  return dir;
}

afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("state persistence and collections", () => {
  it("handles missing, corrupt, and valid state files and collections CRUD", () => {
    const { env } = makeHome();
    expect(readSkillsState(env)).toEqual({ version: 1, skills: {}, collections: [] });

    const stateFile = skillsStateFile(env);
    mkdirSync(path.dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, "{bad json");
    expect(readSkillsState(env)).toEqual({ version: 1, skills: {}, collections: [] });

    writeFileSync(stateFile, JSON.stringify({ version: 99 }));
    expect(readSkillsState(env)).toEqual({ version: 1, skills: {}, collections: [] });

    expect(() => upsertCollection({ id: "Bad ID", name: "x", source: { kind: "local" }, skills: [] }, env)).toThrow(
      "invalid collection id",
    );
    expect(() => upsertCollection({ id: "good", name: "   ", source: { kind: "local" }, skills: [] }, env)).toThrow(
      "collection name is required",
    );

    const created = upsertCollection(
      { id: "design", name: "  Design Kit ", source: { kind: "local" }, skills: ["a", "a", "Bad"] },
      env,
    );
    expect(created.name).toBe("Design Kit");
    expect(created.skills).toEqual(["a"]);
    expect(listCollections(env)).toHaveLength(1);

    const updated = upsertCollection({ ...created, name: "Design v2" }, env);
    expect(updated.name).toBe("Design v2");
    expect(listCollections(env)[0]?.name).toBe("Design v2");

    expect(deleteCollection("missing", env)).toBe(false);
    expect(deleteCollection("design", env)).toBe(true);
    expect(listCollections(env)).toEqual([]);
  });
});

describe("install, discover, link, unlink, adopt, and remove", () => {
  it("installs from folder and bundle, projects across harnesses, detects conflicts, and builds inventory", () => {
    const { home, env } = makeHome();
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    mkdirSync(path.join(home, ".cursor"), { recursive: true });

    upsertCollection({ id: "core", name: "Core", source: { kind: "local" }, skills: [] }, env);

    const srcDir = writeSkill(path.join(home, "src", "alpha"), "alpha", "Alpha skill", true);
    const installed = installSkillFromDir(srcDir, { ...env, collectionId: "core" });
    expect(installed.slug).toBe("alpha");
    expect(installed.source).toBe("managed");
    expect(installed.hasScripts).toBe(true);
    expect(installed.collections).toEqual(["core"]);
    expect(installed.harnesses).toEqual(["claude-code", "codex", "cursor"]);
    expect(installed.links.find((l) => l.harness === "claude-code")?.status).toBe("linked");

    // Duplicate install without overwrite fails; with overwrite succeeds
    expect(() => installSkillFromDir(srcDir, env)).toThrow("already exists");
    const overwritten = installSkillFromDir(srcDir, { ...env, overwrite: true });
    expect(overwritten.slug).toBe("alpha");

    // Invalid slug / missing dir errors
    expect(() => installSkillFromDir(srcDir, { ...env, slug: "BadSlug" })).toThrow("invalid skill slug");
    expect(() => installSkillFromDir(path.join(home, "no-such-dir"), { ...env, slug: "good" })).toThrow(
      "invalid skill",
    );

    // LinkOnly installs a symlink into canonical dir
    const devDir = writeSkill(path.join(home, "dev", "beta"), "beta", "Dev beta");
    const linked = installSkillFromDir(devDir, { ...env, linkOnly: true, harnesses: [] });
    expect(linked.source).toBe("symlink");
    expect(linked.linkedTarget).toBe(devDir);
    // Codex natively reads ~/.agents/skills when installed!
    expect(linked.links.find((l) => l.harness === "codex")?.status).toBe("native");

    // Bundle install
    const packed = packSkillDir(srcDir);
    expect(() => installSkillBundle("BadSlug", packed.bytes, env)).toThrow("invalid skill slug");
    expect(() => installSkillBundle("alpha", packed.bytes, env)).toThrow("already exists");
    const gamma = installSkillBundle("gamma", packed.bytes, {
      ...env,
      expectedHash: packed.hash,
      collectionId: "core",
      harnesses: ["claude-code"],
    });
    expect(gamma.slug).toBe("gamma");
    expect(gamma.collections).toEqual(["core"]);

    // Overwrite bundle with empty harnesses
    installSkillBundle("gamma", packed.bytes, { ...env, overwrite: true, harnesses: [] });

    // Build inventory
    const inv = buildSkillInventory(env);
    expect(inv.dir).toBe(canonicalSkillsDir(env));
    expect(inv.harnesses).toEqual(["claude-code", "codex", "cursor"]);
    expect(inv.installed.find((s) => s.slug === "alpha")?.hasScripts).toBe(true);
    expect(inv.installed.find((s) => s.slug === "beta")?.hasScripts).toBeUndefined();
  });

  it("handles copy fallback, switching back to symlink, unmanaged conflicts, and forced replace/unlink", () => {
    const { home, env } = makeHome();
    mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    mkdirSync(path.join(home, ".cursor", "skills"), { recursive: true });
    const src = writeSkill(path.join(home, "src", "copy-skill"), "copy-skill", "Copy test");
    installSkillFromDir(src, { ...env, harnesses: [] });

    // Force copy fallback via failing symlink
    const copied = linkSkill("copy-skill", ["claude-code"], {
      ...env,
      linkDeps: {
        symlink: () => {
          throw new Error("EPERM");
        },
      },
    });
    expect(copied[0]?.status).toBe("copied");
    expect(discoverSkills(env).find((s) => s.slug === "copy-skill")?.links[0]?.status).toBe("copied");

    // Re-linking without failing symlink replaces managed copy with symlink
    const relinked = linkSkill("copy-skill", ["claude-code"], env);
    expect(relinked[0]?.status).toBe("linked");
    // Idempotent second call
    expect(linkSkill("copy-skill", ["claude-code"], env)[0]?.status).toBe("linked");

    // Unmanaged identical copy & conflicting copy in harnesses
    writeSkill(path.join(home, ".cursor", "skills", "copy-skill"), "copy-skill", "Copy test");
    expect(
      discoverSkills(env)
        .find((s) => s.slug === "copy-skill")
        ?.links.find((l) => l.harness === "cursor")?.status,
    ).toBe("unmanaged");
    writeSkill(path.join(home, ".cursor", "skills", "copy-skill"), "copy-skill", "Edited locally");
    expect(
      discoverSkills(env)
        .find((s) => s.slug === "copy-skill")
        ?.links.find((l) => l.harness === "cursor")?.status,
    ).toBe("conflict");

    // Refuses to overwrite or unlink unmanaged copy without force
    expect(() => linkSkill("copy-skill", ["cursor"], env)).toThrow("refusing to overwrite unmanaged skill");
    expect(() => unlinkSkill("copy-skill", ["cursor"], env)).toThrow("refusing to remove unmanaged skill");
    expect(linkSkill("copy-skill", ["cursor"], { ...env, force: true })[0]?.status).toBe("linked");
    expect(unlinkSkill("copy-skill", ["cursor", "gemini-cli"], env)).toEqual(["cursor"]);

    // Link/unlink validation errors
    expect(() => linkSkill("Bad", ["claude-code"], env)).toThrow("invalid skill slug");
    expect(() => linkSkill("missing", ["claude-code"], env)).toThrow("not in canonical library");
    expect(() => unlinkSkill("Bad", ["claude-code"], env)).toThrow("invalid skill slug");
  });

  it("discovers harness-only skills, claude-synced skills, multi-harness unmanaged duplicates, and adopts them", () => {
    const { home, env } = makeHome();
    // Invalid directories in canonical and harness folders are skipped cleanly
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    mkdirSync(path.join(home, ".agents", "skills", "empty-junk"), { recursive: true });
    mkdirSync(path.join(home, ".claude", "skills", "empty-junk"), { recursive: true });
    mkdirSync(path.join(home, ".claude", "skills", "synced", "broken-bucket"), { recursive: true });
    mkdirSync(path.join(home, ".claude", "skills", "synced", "bucket1", "no-skill-md"), { recursive: true });
    const dirLinkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(path.join(home, "nowhere"), path.join(home, ".claude", "skills", "synced", "dangling"), dirLinkType);

    // Claude-synced skills (one unique, one colliding with canonical, one invalid)
    writeSkill(
      path.join(home, ".claude", "skills", "synced", "bucket1", "synced-only"),
      "synced-only",
      "From claude.ai",
    );
    mkdirSync(path.join(home, ".claude", "skills", "synced", "bucket1", "bad-synced"), { recursive: true });
    writeFileSync(
      path.join(home, ".claude", "skills", "synced", "bucket1", "bad-synced", "skill.md"),
      "not frontmatter",
    );

    // Discovered regular skill in Claude + same/conflicting copies in Gemini & Cursor (including a symlink)
    writeSkill(path.join(home, ".claude", "skills", "solo"), "solo", "Solo v1");
    const soloMirror = writeSkill(path.join(home, "mirrors", "solo"), "solo", "Solo v1");
    mkdirSync(path.join(home, ".gemini", "skills"), { recursive: true });
    symlinkSync(soloMirror, path.join(home, ".gemini", "skills", "solo"), dirLinkType);
    writeSkill(path.join(home, ".cursor", "skills", "solo"), "solo", "Solo v2 different");

    // Discovered symlinked dev skill in Claude
    const repoSkill = writeSkill(path.join(home, "repos", "call-prep"), "call-prep", "Prep calls");
    symlinkSync(repoSkill, path.join(home, ".claude", "skills", "call-prep"), dirLinkType);

    const found = discoverSkills(env);
    const solo = found.find((s) => s.slug === "solo")!;
    expect(solo.source).toBe("discovered");
    expect(solo.harnesses).toEqual(["claude-code", "gemini-cli", "cursor"]);
    expect(solo.links.find((l) => l.harness === "gemini-cli")?.status).toBe("unmanaged");
    expect(solo.links.find((l) => l.harness === "cursor")?.status).toBe("conflict");

    const synced = found.find((s) => s.slug === "synced-only")!;
    expect(synced.source).toBe("claude-synced");
    expect(found.find((s) => s.slug === "call-prep")?.source).toBe("symlink");

    // Duplicate claude-synced slug skipped when already discovered
    writeSkill(path.join(home, ".claude", "skills", "synced", "bucket1", "solo"), "solo", "Duplicate synced");
    expect(discoverSkills(env).filter((s) => s.slug === "solo")).toHaveLength(1);

    // Adopt regular skill — preserves conflicting version in cursor instead of clobbering it!
    upsertCollection({ id: "adopted", name: "Adopted", source: { kind: "local" }, skills: [] }, env);
    const adoptedSolo = adoptSkill("solo", { ...env, fromHarness: "claude-code", collectionId: "adopted" });
    expect(adoptedSolo.source).toBe("managed");
    expect(adoptedSolo.collections).toEqual(["adopted"]);
    expect(readSymlinkTarget(path.join(home, ".claude", "skills", "solo"))).toBe(
      path.join(home, ".agents", "skills", "solo"),
    );
    // Cursor's conflicting copy was NOT clobbered
    expect(adoptedSolo.links.find((l) => l.harness === "cursor")?.status).toBe("conflict");

    // Re-adopting an already-adopted managed skill is idempotent and does NOT delete canonical files!
    const reAdopted = adoptSkill("solo", { ...env, fromHarness: "claude-code" });
    expect(reAdopted.source).toBe("managed");
    expect(existsSync(path.join(home, ".agents", "skills", "solo", "SKILL.md"))).toBe(true);

    // Adopting a different harness copy over an existing canonical skill refuses without force, succeeds with force
    expect(() => adoptSkill("solo", { ...env, fromHarness: "cursor" })).toThrow("already exists");
    const forcedAdopt = adoptSkill("solo", { ...env, fromHarness: "cursor", force: true });
    expect(forcedAdopt.description).toBe("Solo v2 different");

    // Adopt symlinked skill preserves original repo symlink — and re-adopting it stays a symlink to repoSkill!
    const adoptedLink = adoptSkill("call-prep", env);
    expect(adoptedLink.source).toBe("symlink");
    expect(adoptedLink.linkedTarget).toBe(repoSkill);
    const reAdoptedLink = adoptSkill("call-prep", env);
    expect(reAdoptedLink.source).toBe("symlink");
    expect(reAdoptedLink.linkedTarget).toBe(repoSkill);

    // Adopt error cases
    expect(() => adoptSkill("BadSlug", env)).toThrow("invalid skill slug");
    expect(() => adoptSkill("nonexistent", env)).toThrow("not found in any searched harness");

    // Remove managed skill & clean up collection
    const removed = removeSkill("solo", { ...env, removeCanonical: true });
    expect(removed.removedCanonical).toBe(true);
    expect(listCollections(env).find((c) => c.id === "adopted")?.skills).toEqual([]);

    // Unmanaged canonical directory refused without force, removed with force
    const unmanagedCanon = writeSkill(path.join(home, ".agents", "skills", "manual"), "manual", "Manual");
    expect(() => removeSkill("manual", { ...env, removeCanonical: true })).toThrow(
      "refusing to remove unmanaged canonical skill",
    );
    expect(removeSkill("manual", { ...env, removeCanonical: true, force: true }).removedCanonical).toBe(true);
    expect(existsSync(unmanagedCanon)).toBe(false);

    // Remove without canonical deletion & invalid slug
    expect(removeSkill("call-prep", env).removedCanonical).toBe(false);
    expect(() => removeSkill("BadSlug", env)).toThrow("invalid skill slug");

    // Cover writeSkillsState direct + managedCopies cleanup on unlink
    const st = readSkillsState(env);
    writeSkillsState(st, env);
  });

  it("handles win32 linkOnly and adopt symlink branch", () => {
    const { home, env } = makeHome();
    const src = writeSkill(path.join(home, "src", "win-link"), "win-link", "Win");
    // Only test junction on platforms where symlinkSync("junction") works OR skip if non-win32 —
    // on POSIX Node ignores the type param of symlinkSync!
    const installed = installSkillFromDir(src, { ...env, platform: "win32", linkOnly: true, harnesses: [] });
    expect(installed.source).toBe("symlink");
    // Overwriting an existing linkOnly canonical entry removes the prior link cleanly
    const reinstalled = installSkillFromDir(src, {
      ...env,
      platform: "win32",
      linkOnly: true,
      overwrite: true,
      harnesses: [],
    });
    expect(reinstalled.source).toBe("symlink");

    const dirLinkType = process.platform === "win32" ? "junction" : "dir";
    mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(src, path.join(home, ".claude", "skills", "win-adopt"), dirLinkType);
    const adopted = adoptSkill("win-adopt", { ...env, platform: "win32", harnesses: [] });
    expect(adopted.source).toBe("symlink");

    // Remove dangling canonical symlink & non-existent canonical skill
    symlinkSync(path.join(home, "missing-target"), path.join(home, ".agents", "skills", "dangling"), dirLinkType);
    expect(removeSkill("dangling", { ...env, removeCanonical: true }).removedCanonical).toBe(true);
    expect(removeSkill("never-existed", { ...env, removeCanonical: true }).removedCanonical).toBe(false);

    // Install bundle with default harnesses (no harnesses detected -> canonical only)
    const fresh = makeHome();
    const { bytes } = packSkillDir(src, "win-link");
    const canonOnly = installSkillBundle("win-link", bytes, fresh.env);
    expect(canonOnly.harnesses).toEqual([]);

    // Executable script permissions preserved and escaping symlinks refused on install & adopt
    const execSrc = writeSkill(path.join(home, "src", "exec-skill"), "exec-skill", "Exec", true);
    chmodSync(path.join(execSrc, "scripts", "run.sh"), 0o755);
    const execInstalled = installSkillFromDir(execSrc, { ...env, harnesses: [] });
    expect(execInstalled.hasScripts).toBe(true);

    if (process.platform !== "win32") {
      const outside = path.join(home, "secret.txt");
      writeFileSync(outside, "top-secret");
      const evil = writeSkill(path.join(home, "src", "evil-skill"), "evil-skill", "Evil");
      symlinkSync(outside, path.join(evil, "leak.txt"));
      expect(() => installSkillFromDir(evil, { ...env, harnesses: [] })).toThrow("symlink escapes skill directory");

      const evilClaude = writeSkill(path.join(home, ".claude", "skills", "evil-adopt"), "evil-adopt", "Evil");
      symlinkSync(outside, path.join(evilClaude, "leak.txt"));
      expect(() => adoptSkill("evil-adopt", { ...env, harnesses: [] })).toThrow("cannot adopt skill");
    }

    // Adopting into harnesses that exclude foundHarness still covers otherTargets-only path
    const onlyOther = writeSkill(path.join(home, ".claude", "skills", "only-other"), "only-other", "Other");
    expect(existsSync(onlyOther)).toBe(true);
    const adoptedOther = adoptSkill("only-other", { ...env, fromHarness: "claude-code", harnesses: ["cursor"] });
    expect(adoptedOther.harnesses).toEqual(["cursor"]);
  });

  it("hardens against oversized installs/adopts, self-symlinks, synced files, partial mutations, and dangling links", () => {
    const { home, env } = makeHome();
    const dirLinkType = process.platform === "win32" ? "junction" : "dir";

    // 1. Oversized total skill (> bundleBytes) is refused on both installSkillFromDir AND adoptSkill (no data loss!)
    // Use z-prefixed filenames so SKILL.md is scanned first (meta !== null) and UNSAFE_PROBLEM_RE must catch "skill exceeds "
    const bigSrc = writeSkill(path.join(home, "src", "too-big"), "too-big", "Too big");
    const chunk = Buffer.alloc(SKILL_LIMITS.fileBytes);
    for (let i = 0; i < 6; i++) writeFileSync(path.join(bigSrc, `z${i}.bin`), chunk);
    expect(() => installSkillFromDir(bigSrc, { ...env, harnesses: [] })).toThrow("bytes total");

    const bigClaude = writeSkill(path.join(home, ".claude", "skills", "big-adopt"), "big-adopt", "Too big");
    for (let i = 0; i < 6; i++) writeFileSync(path.join(bigClaude, `z${i}.bin`), chunk);
    expect(() => adoptSkill("big-adopt", { ...env, fromHarness: "claude-code", harnesses: [] })).toThrow("bytes total");
    // Original files in harness MUST remain intact!
    expect(existsSync(path.join(bigClaude, "z5.bin"))).toBe(true);
    rmSync(bigClaude, { recursive: true, force: true });

    // 2. Self-symlink via linkOnly + overwrite refuses instead of deleting source directory
    const canonSelf = writeSkill(path.join(home, ".agents", "skills", "self-skill"), "self-skill", "Self");
    expect(() => installSkillFromDir(canonSelf, { ...env, linkOnly: true, overwrite: true, harnesses: [] })).toThrow(
      "cannot symlink skill",
    );
    expect(existsSync(path.join(canonSelf, "SKILL.md"))).toBe(true);

    // 3. Regular files inside ~/.claude/skills/synced/ (or synced as a regular file) never crash discoverSkills
    mkdirSync(path.join(home, ".claude", "skills", "synced", "bucket1"), { recursive: true });
    writeFileSync(path.join(home, ".claude", "skills", "synced", "manifest.json"), "{}");
    writeSkill(path.join(home, ".claude", "skills", "synced", "bucket1", "ok-sync"), "ok-sync", "Synced");
    expect(discoverSkills(env).some((s) => s.slug === "ok-sync")).toBe(true);

    const fileSyncedHome = makeHome();
    mkdirSync(path.join(fileSyncedHome.home, ".claude", "skills"), { recursive: true });
    writeFileSync(path.join(fileSyncedHome.home, ".claude", "skills", "synced"), "not-a-dir");
    expect(discoverSkills(fileSyncedHome.env)).toEqual([]);

    // 4. Atomic pre-flight conflict checks: unmanaged skill in codex blocks installSkillFromDir & installSkillBundle
    //    BEFORE writing canonical ~/.agents/skills/<slug>
    const srcA = writeSkill(path.join(home, "src", "atomic-dir"), "atomic-dir", "Atomic");
    writeSkill(path.join(home, ".codex", "skills", "atomic-dir"), "atomic-dir", "Unmanaged codex");
    expect(() => installSkillFromDir(srcA, { ...env, harnesses: ["claude-code", "codex"] })).toThrow(
      "refusing to overwrite unmanaged skill",
    );
    expect(existsSync(path.join(home, ".agents", "skills", "atomic-dir"))).toBe(false);
    expect(existsSync(path.join(home, ".claude", "skills", "atomic-dir"))).toBe(false);

    const packedA = packSkillDir(srcA, "atomic-bundle");
    writeSkill(path.join(home, ".codex", "skills", "atomic-bundle"), "atomic-bundle", "Unmanaged codex");
    expect(() =>
      installSkillBundle("atomic-bundle", packedA.bytes, { ...env, harnesses: ["claude-code", "codex"] }),
    ).toThrow("refusing to overwrite unmanaged skill");
    expect(existsSync(path.join(home, ".agents", "skills", "atomic-bundle"))).toBe(false);

    // 5. Atomic linkSkill & unlinkSkill across multiple harnesses (no partial mutation on failure)
    const multi = writeSkill(path.join(home, "src", "multi-link"), "multi-link", "Multi");
    installSkillFromDir(multi, { ...env, harnesses: [] });
    writeSkill(path.join(home, ".cursor", "skills", "multi-link"), "multi-link", "Unmanaged cursor");
    expect(() => linkSkill("multi-link", ["claude-code", "cursor"], env)).toThrow(
      "refusing to overwrite unmanaged skill",
    );
    expect(existsSync(path.join(home, ".claude", "skills", "multi-link"))).toBe(false);

    linkSkill("multi-link", ["claude-code"], env);
    expect(() => unlinkSkill("multi-link", ["claude-code", "cursor"], env)).toThrow(
      "refusing to remove unmanaged skill",
    );
    // claude-code link must NOT have been removed when cursor refused!
    expect(existsSync(path.join(home, ".claude", "skills", "multi-link"))).toBe(true);

    // 6. Dangling managed symlink (canonical dir deleted out-of-band) is cleanly unlinked without force
    rmSync(path.join(home, ".agents", "skills", "multi-link"), { recursive: true, force: true });
    expect(unlinkSkill("multi-link", ["claude-code"], env)).toEqual(["claude-code"]);
    expect(readSymlinkTarget(path.join(home, ".claude", "skills", "multi-link"))).toBeNull();

    // 7. Managed copy passes pre-flight conflict check on reinstall after canonical removal
    const copySrc = writeSkill(path.join(home, "src", "re-copy"), "re-copy", "Copy");
    installSkillFromDir(copySrc, {
      ...env,
      harnesses: ["claude-code"],
      linkDeps: {
        symlink: () => {
          throw new Error("EPERM");
        },
      },
    });
    rmSync(path.join(home, ".agents", "skills", "re-copy"), { recursive: true, force: true });
    const reCopyPacked = packSkillDir(copySrc, "re-copy");
    const reinstalled = installSkillBundle("re-copy", reCopyPacked.bytes, { ...env, harnesses: ["claude-code"] });
    expect(reinstalled.links.find((l) => l.harness === "claude-code")?.status).toBe("linked");

    // Verify dangling symlink to unrelated target still refused by unlinkSkill
    symlinkSync(path.join(home, "elsewhere"), path.join(home, ".claude", "skills", "other-link"), dirLinkType);
    expect(() => unlinkSkill("other-link", ["claude-code"], env)).toThrow("refusing to remove unmanaged skill");

    // Independent symlink to the same external target as a linkOnly canonical skill is unmanaged (refused without force)
    const devTarget = writeSkill(path.join(home, "dev", "shared-target"), "shared-target", "Shared");
    installSkillFromDir(devTarget, { ...env, linkOnly: true, harnesses: [] });
    symlinkSync(devTarget, path.join(home, ".claude", "skills", "shared-target"), dirLinkType);
    expect(() => unlinkSkill("shared-target", ["claude-code"], env)).toThrow("refusing to remove unmanaged skill");

    // Indirect symlink resolving to a REAL canonical directory is recognized as managed
    const realCanonSrc = writeSkill(path.join(home, "src", "indirect-real"), "indirect-real", "Indirect");
    installSkillFromDir(realCanonSrc, { ...env, harnesses: [] });
    const midLink = path.join(home, "mid-indirect");
    symlinkSync(path.join(home, ".agents", "skills", "indirect-real"), midLink, dirLinkType);
    symlinkSync(midLink, path.join(home, ".claude", "skills", "indirect-real"), dirLinkType);
    expect(unlinkSkill("indirect-real", ["claude-code"], env)).toEqual(["claude-code"]);

    // 8. Nested subdir and case-variant self-symlink via linkOnly + overwrite refused without data loss
    const nestedSrc = writeSkill(path.join(home, ".agents", "skills", "nested-parent", "inner"), "nested-parent", "In");
    expect(() =>
      installSkillFromDir(nestedSrc, {
        ...env,
        slug: "nested-parent",
        linkOnly: true,
        overwrite: true,
        harnesses: [],
      }),
    ).toThrow("cannot symlink skill");
    expect(existsSync(path.join(nestedSrc, "SKILL.md"))).toBe(true);
    if (process.platform === "darwin" || process.platform === "win32") {
      expect(() =>
        installSkillFromDir(path.join(home, ".agents", "skills", "SELF-SKILL"), {
          ...env,
          slug: "self-skill",
          linkOnly: true,
          overwrite: true,
          harnesses: [],
        }),
      ).toThrow("cannot symlink skill");
      expect(existsSync(path.join(canonSelf, "SKILL.md"))).toBe(true);
    }

    // 9. Canonical skillsDir equal to a harness skillsDir never self-destructs on link/unlink (real, linkOnly, or broken)
    const sharedHome = makeHome();
    const sharedDir = path.join(sharedHome.home, ".claude", "skills");
    const sharedEnv: SkillsEnv = { ...sharedHome.env, skillsDir: sharedDir };
    const sharedSrc = writeSkill(path.join(sharedHome.home, "src", "same-dir"), "same-dir", "Same");
    installSkillFromDir(sharedSrc, { ...sharedEnv, harnesses: ["claude-code"] });
    expect(existsSync(path.join(sharedDir, "same-dir", "SKILL.md"))).toBe(true);
    expect(discoverSkills(sharedEnv)[0]?.links.find((l) => l.harness === "claude-code")?.status).toBe("native");
    expect(linkSkill("same-dir", ["claude-code"], sharedEnv)[0]?.status).toBe("native");
    expect(unlinkSkill("same-dir", ["claude-code"], { ...sharedEnv, force: true })).toEqual([]);
    expect(existsSync(path.join(sharedDir, "same-dir", "SKILL.md"))).toBe(true);

    // Same with linkOnly canonical symlink and symlinked parent alias (plus broken canonical symlink)
    const linkSharedSrc = writeSkill(path.join(sharedHome.home, "src", "same-link"), "same-link", "Same link");
    const aliasSkills = path.join(sharedHome.home, "skills-alias");
    symlinkSync(sharedDir, aliasSkills, dirLinkType);
    const aliasEnv: SkillsEnv = { ...sharedHome.env, skillsDir: aliasSkills };
    installSkillFromDir(linkSharedSrc, { ...aliasEnv, linkOnly: true, harnesses: ["claude-code"] });
    expect(
      discoverSkills(aliasEnv)
        .find((s) => s.slug === "same-link")
        ?.links.find((l) => l.harness === "claude-code")?.status,
    ).toBe("native");
    expect(removeSkill("same-link", { ...aliasEnv, removeCanonical: false, force: true }).unlinked).toEqual([]);
    expect(readSymlinkTarget(path.join(sharedDir, "same-link"))).toBe(linkSharedSrc);

    symlinkSync(path.join(sharedHome.home, "gone-target"), path.join(sharedDir, "broken-native"), dirLinkType);
    expect(unlinkSkill("broken-native", ["claude-code"], { ...aliasEnv, force: true })).toEqual([]);
    expect(removeSkill("broken-native", { ...aliasEnv, removeCanonical: false, force: true }).unlinked).toEqual([]);
    expect(readSymlinkTarget(path.join(sharedDir, "broken-native"))).toBe(path.join(sharedHome.home, "gone-target"));

    // 10. Stale managedCopies record after user edits harness copy refuses link/unlink without force;
    //     dangling canonical symlink passes pre-flight conflict check on reinstall
    const editHome = makeHome();
    const editSrc = writeSkill(path.join(editHome.home, "src", "edited-copy"), "edited-copy", "Original");
    installSkillFromDir(editSrc, {
      ...editHome.env,
      harnesses: ["claude-code"],
      linkDeps: {
        symlink: () => {
          throw new Error("EPERM");
        },
      },
    });
    // User edits the managed copy in claude-code
    writeSkill(path.join(editHome.home, ".claude", "skills", "edited-copy"), "edited-copy", "User edited");
    expect(() => linkSkill("edited-copy", ["claude-code"], editHome.env)).toThrow("refusing to overwrite unmanaged");
    expect(() => unlinkSkill("edited-copy", ["claude-code"], editHome.env)).toThrow("refusing to remove unmanaged");
    // Dangling canonical symlink passes conflict check on reinstall
    const dangSrc = writeSkill(path.join(editHome.home, "src", "dangling-re"), "dangling-re", "Dangling");
    installSkillFromDir(dangSrc, { ...editHome.env, harnesses: ["claude-code"] });
    rmSync(path.join(editHome.home, ".agents", "skills", "dangling-re"), { recursive: true, force: true });
    expect(installSkillFromDir(dangSrc, { ...editHome.env, harnesses: ["claude-code"] }).slug).toBe("dangling-re");

    // 11. Reserved slug "synced" refused in claude-code (even with force/overwrite), but removeSkill still works
    const syncedSrc = writeSkill(path.join(home, "src", "synced"), "synced", "Reserved");
    expect(() => installSkillFromDir(syncedSrc, { ...env, harnesses: ["claude-code"], overwrite: true })).toThrow(
      'skill slug "synced" is reserved in claude-code',
    );
    installSkillFromDir(syncedSrc, { ...env, harnesses: ["codex"] });
    expect(() => linkSkill("synced", ["claude-code"], { ...env, force: true })).toThrow(
      'skill slug "synced" is reserved in claude-code',
    );
    expect(() => unlinkSkill("synced", ["claude-code"], { ...env, force: true })).toThrow(
      'skill slug "synced" is reserved in claude-code',
    );
    expect(removeSkill("synced", { ...env, removeCanonical: true }).removedCanonical).toBe(true);

    // 12. removeSkill checks canonical permission BEFORE unlinking harnesses
    const permHome = makeHome();
    const unmanCanon = writeSkill(path.join(permHome.home, ".agents", "skills", "unman-c"), "unman-c", "Manual");
    mkdirSync(path.join(permHome.home, ".claude", "skills"), { recursive: true });
    symlinkSync(unmanCanon, path.join(permHome.home, ".claude", "skills", "unman-c"), dirLinkType);
    expect(() => removeSkill("unman-c", { ...permHome.env, removeCanonical: true })).toThrow(
      "refusing to remove unmanaged canonical skill",
    );
    // Harness symlink MUST remain intact because canonical check ran first!
    expect(readSymlinkTarget(path.join(permHome.home, ".claude", "skills", "unman-c"))).toBe(unmanCanon);

    // 13. writeSkillsState cleans up temp file on rename failure (e.g. stateFile is a directory)
    const dirState = path.join(home, "state-as-dir");
    mkdirSync(dirState, { recursive: true });
    expect(() => writeSkillsState({ version: 1, skills: {}, collections: [] }, { stateFile: dirState })).toThrow();
    expect(readdirSync(home).filter((n) => n.startsWith("state-as-dir.tmp-"))).toEqual([]);

    // 14. Unreadable harness directory (chmod 000 on POSIX) never crashes discoverSkills
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const lockedSkills = path.join(permHome.home, ".cursor", "skills");
      mkdirSync(lockedSkills, { recursive: true });
      chmodSync(lockedSkills, 0o000);
      try {
        expect(discoverSkills(permHome.env).some((s) => s.slug === "unman-c")).toBe(true);
      } finally {
        chmodSync(lockedSkills, 0o755);
      }

      // Unreadable local file inside a managed copy causes isUnmodifiedManagedCopy to refuse without force
      const unrdHome = makeHome();
      const unrdSrc = writeSkill(path.join(unrdHome.home, "src", "unrd-copy"), "unrd-copy", "Original");
      installSkillFromDir(unrdSrc, {
        ...unrdHome.env,
        harnesses: ["claude-code"],
        linkDeps: {
          symlink: () => {
            throw new Error("EPERM");
          },
        },
      });
      const localSecret = path.join(unrdHome.home, ".claude", "skills", "unrd-copy", "local-note.txt");
      writeFileSync(localSecret, "private");
      chmodSync(localSecret, 0o000);
      try {
        expect(() => unlinkSkill("unrd-copy", ["claude-code"], unrdHome.env)).toThrow("refusing to remove unmanaged");
      } finally {
        chmodSync(localSecret, 0o644);
      }
    }

    // 15. linkOnly rejects paths traversing dest even via symlinked dest or internal alias symlink (and on linux)
    const travHome = makeHome();
    const extTarget = writeSkill(path.join(travHome.home, "outside", "real-skill"), "y", "Outside");
    const destY = path.join(travHome.home, ".agents", "skills", "y");
    mkdirSync(destY, { recursive: true });
    symlinkSync(extTarget, path.join(destY, "alias"), dirLinkType);
    expect(() =>
      installSkillFromDir(path.join(destY, "alias"), {
        ...travHome.env,
        slug: "y",
        linkOnly: true,
        overwrite: true,
        harnesses: [],
        platform: "linux",
      }),
    ).toThrow("cannot symlink skill");

    const dataDir = path.join(travHome.home, "data", "z");
    const innerSkill = writeSkill(path.join(dataDir, "inner"), "z", "Inner");
    const destZ = path.join(travHome.home, ".agents", "skills", "z");
    symlinkSync(dataDir, destZ, dirLinkType);
    expect(() =>
      installSkillFromDir(path.join(destZ, "inner"), {
        ...travHome.env,
        slug: "z",
        linkOnly: true,
        overwrite: true,
        harnesses: [],
      }),
    ).toThrow("cannot symlink skill");
    expect(existsSync(path.join(innerSkill, "SKILL.md"))).toBe(true);

    // External symlink pointing inside non-symlink canonical dest is also refused
    const destW = writeSkill(path.join(travHome.home, ".agents", "skills", "w"), "w", "W");
    const wInner = writeSkill(path.join(destW, "sub"), "w", "W sub");
    const extShortcut = path.join(travHome.home, "shortcut-w");
    symlinkSync(wInner, extShortcut, dirLinkType);
    expect(() =>
      installSkillFromDir(extShortcut, {
        ...travHome.env,
        slug: "w",
        linkOnly: true,
        overwrite: true,
        harnesses: [],
        platform: "linux",
      }),
    ).toThrow("cannot symlink skill");

    // External symlink traversing dest/alias -> external, symlinked parent + real dest/alias, and symlinked parent + symlink dest
    const extChain = path.join(travHome.home, "ext-chain");
    symlinkSync(path.join(destY, "alias"), extChain, dirLinkType);
    expect(() =>
      installSkillFromDir(extChain, {
        ...travHome.env,
        slug: "y",
        linkOnly: true,
        overwrite: true,
        harnesses: [],
      }),
    ).toThrow("cannot symlink skill");

    const skillsParentAlias = path.join(travHome.home, "parent-alias");
    symlinkSync(path.join(travHome.home, ".agents", "skills"), skillsParentAlias, dirLinkType);
    expect(() =>
      installSkillFromDir(path.join(skillsParentAlias, "y", "alias"), {
        ...travHome.env,
        slug: "y",
        linkOnly: true,
        overwrite: true,
        harnesses: [],
      }),
    ).toThrow("cannot symlink skill");
    expect(() =>
      installSkillFromDir(path.join(skillsParentAlias, "z", "inner"), {
        ...travHome.env,
        slug: "z",
        linkOnly: true,
        overwrite: true,
        harnesses: [],
      }),
    ).toThrow("cannot symlink skill");

    // walkPathToTarget fails closed on symlink hop limit (traverse=true, resolve=false) and handles relative paths
    const loopA = path.join(travHome.home, "loop-a");
    const loopB = path.join(travHome.home, "loop-b");
    symlinkSync(loopB, loopA, dirLinkType);
    symlinkSync(loopA, loopB, dirLinkType);
    expect(walkPathToTarget(loopA, destY, false, "traverse", 4)).toBe(true);
    expect(walkPathToTarget(loopA, destY, false, "resolve", 4)).toBe(false);
    expect(walkPathToTarget(path.relative(process.cwd(), destY), destY, false, "traverse")).toBe(true);

    // Raw `..` traversal: both symlink `ext -> dest/out/../../real` (POSIX raw symlink target) AND direct `dest/../bar` are blocked
    const realSkill = writeSkill(path.join(travHome.home, "real-out"), "y", "Real");
    if (process.platform !== "win32") {
      const extDotDot = path.join(travHome.home, "ext-dotdot");
      symlinkSync(`${destY}${path.sep}alias${path.sep}..${path.sep}..${path.sep}real-out`, extDotDot, dirLinkType);
      expect(() =>
        installSkillFromDir(extDotDot, {
          ...travHome.env,
          slug: "y",
          linkOnly: true,
          overwrite: true,
          harnesses: [],
        }),
      ).toThrow("cannot symlink skill");
    }
    const barBesideZ = writeSkill(path.join(travHome.home, "data", "bar"), "z", "Bar");
    expect(existsSync(path.join(barBesideZ, "SKILL.md"))).toBe(true);
    expect(() =>
      installSkillFromDir(`${destZ}${path.sep}..${path.sep}bar`, {
        ...travHome.env,
        slug: "z",
        linkOnly: true,
        overwrite: true,
        harnesses: [],
      }),
    ).toThrow("cannot symlink skill");
    expect(existsSync(path.join(realSkill, "SKILL.md"))).toBe(true);

    // Multi-hop managed link `harness -> alias -> canonical -> external` IS managed (discover="linked", unlink succeeds)
    const chainHome = makeHome();
    const chainExt = writeSkill(path.join(chainHome.home, "ext-chain-src"), "chain-s", "Chain");
    installSkillFromDir(chainExt, { ...chainHome.env, slug: "chain-s", linkOnly: true, harnesses: [] });
    const midAlias = path.join(chainHome.home, "mid-alias");
    symlinkSync(path.join(chainHome.home, ".agents", "skills", "chain-s"), midAlias, dirLinkType);
    mkdirSync(path.join(chainHome.home, ".claude", "skills"), { recursive: true });
    symlinkSync(midAlias, path.join(chainHome.home, ".claude", "skills", "chain-s"), dirLinkType);
    expect(
      discoverSkills(chainHome.env)
        .find((s) => s.slug === "chain-s")
        ?.links.find((l) => l.harness === "claude-code")?.status,
    ).toBe("linked");
    expect(unlinkSkill("chain-s", ["claude-code"], chainHome.env)).toEqual(["claude-code"]);

    // POSIX symlink-before-`..` tests (Windows NTFS junctions canonicalize targets and Win32 collapses `..` before dereferencing)
    if (process.platform !== "win32") {
      // Relative symlink `harness -> bridge/../demo` where `bridge -> /elsewhere/sub` lands OUTSIDE canonical -> unmanaged!
      const bridgeHome = makeHome();
      const elsewhereSub = path.join(bridgeHome.home, "elsewhere", "sub");
      mkdirSync(elsewhereSub, { recursive: true });
      const outsideDemo = writeSkill(path.join(bridgeHome.home, "elsewhere", "demo"), "demo", "Outside demo");
      const canonDemoSrc = writeSkill(path.join(bridgeHome.home, "src", "demo"), "demo", "Canonical demo");
      installSkillFromDir(canonDemoSrc, { ...bridgeHome.env, harnesses: [] });
      symlinkSync(elsewhereSub, path.join(bridgeHome.home, ".agents", "skills", "bridge"), dirLinkType);
      mkdirSync(path.join(bridgeHome.home, ".claude", "skills"), { recursive: true });
      symlinkSync(
        `..${path.sep}..${path.sep}.agents${path.sep}skills${path.sep}bridge${path.sep}..${path.sep}demo`,
        path.join(bridgeHome.home, ".claude", "skills", "demo"),
        dirLinkType,
      );
      expect(existsSync(path.join(outsideDemo, "SKILL.md"))).toBe(true);
      expect(() => unlinkSkill("demo", ["claude-code"], bridgeHome.env)).toThrow("refusing to remove unmanaged skill");

      // POSIX literal backslash in symlink target (`.agents/skills\demo`) is a filename char, NOT a separator -> unmanaged
      const bsHome = makeHome();
      const bsSrc = writeSkill(path.join(bsHome.home, "src", "demo"), "demo", "Canonical demo");
      installSkillFromDir(bsSrc, { ...bsHome.env, harnesses: [] });
      const bsLiteral = writeSkill(path.join(bsHome.home, ".agents", "skills\\demo"), "demo", "Literal backslash");
      mkdirSync(path.join(bsHome.home, ".claude", "skills"), { recursive: true });
      symlinkSync("../../.agents/skills\\demo", path.join(bsHome.home, ".claude", "skills", "demo"), "dir");
      expect(existsSync(path.join(bsLiteral, "SKILL.md"))).toBe(true);
      expect(
        discoverSkills(bsHome.env)
          .find((s) => s.slug === "demo")
          ?.links.find((l) => l.harness === "claude-code")?.status,
      ).not.toBe("linked");
      expect(() => unlinkSkill("demo", ["claude-code"], bsHome.env)).toThrow("refusing to remove unmanaged skill");

      // linkOnly with `..` traversing symlink (`~/.agents/skills/bridge/../foo` where `bridge -> ~/elsewhere/sub`):
      // links to the real POSIX-resolved `~/elsewhere/foo` (no ELOOP / no self-destruction), and refuses when resolving to dest
      const relLinkHome = makeHome();
      const relElsewhereSub = path.join(relLinkHome.home, "elsewhere", "sub");
      mkdirSync(relElsewhereSub, { recursive: true });
      const relElsewhereFoo = writeSkill(path.join(relLinkHome.home, "elsewhere", "foo"), "foo", "Real elsewhere foo");
      const relCanonFoo = writeSkill(path.join(relLinkHome.home, ".agents", "skills", "foo"), "foo", "Old canon foo");
      expect(existsSync(path.join(relCanonFoo, "SKILL.md"))).toBe(true);
      symlinkSync(relElsewhereSub, path.join(relLinkHome.home, ".agents", "skills", "bridge"), dirLinkType);
      const linkedDotDot = installSkillFromDir(
        `${path.join(relLinkHome.home, ".agents", "skills", "bridge")}${path.sep}..${path.sep}foo`,
        { ...relLinkHome.env, slug: "foo", linkOnly: true, overwrite: true, harnesses: [] },
      );
      expect(linkedDotDot.description).toBe("Real elsewhere foo");
      expect(readSymlinkTarget(path.join(relLinkHome.home, ".agents", "skills", "foo"))).toBe(
        path.join(path.dirname(linkedDotDot.linkedTarget!), "foo"),
      );
      expect(existsSync(path.join(relElsewhereFoo, "SKILL.md"))).toBe(true);

      // When `bridge-self/../bar` resolves to dest itself, or `broken-bridge/../bar` falls back to dest -> refused!
      const relCanonBar = writeSkill(path.join(relLinkHome.home, ".agents", "skills", "bar"), "bar", "Canon bar");
      mkdirSync(path.join(relLinkHome.home, ".agents", "skills", "sub-real"), { recursive: true });
      symlinkSync(
        path.join(relLinkHome.home, ".agents", "skills", "sub-real"),
        path.join(relLinkHome.home, "bridge-self"),
        dirLinkType,
      );
      expect(() =>
        installSkillFromDir(`${path.join(relLinkHome.home, "bridge-self")}${path.sep}..${path.sep}bar`, {
          ...relLinkHome.env,
          slug: "bar",
          linkOnly: true,
          overwrite: true,
          harnesses: [],
        }),
      ).toThrow("cannot symlink skill");
      symlinkSync(
        path.join(relLinkHome.home, "nonexistent-parent", "sub"),
        path.join(relLinkHome.home, ".agents", "skills", "broken-bridge"),
        dirLinkType,
      );
      expect(() =>
        installSkillFromDir(
          `${path.join(relLinkHome.home, ".agents", "skills", "broken-bridge")}${path.sep}..${path.sep}bar`,
          {
            ...relLinkHome.env,
            slug: "bar",
            linkOnly: true,
            overwrite: true,
            harnesses: [],
          },
        ),
      ).toThrow("cannot symlink skill");
      expect(existsSync(path.join(relCanonBar, "SKILL.md"))).toBe(true);
    }
    // Relative sourceDir (non-absolute) works cleanly
    const relPlainHome = makeHome();
    const relPlain = writeSkill(path.join(relPlainHome.home, "src", "rel-plain"), "rel-plain", "Relative");
    expect(
      installSkillFromDir(path.relative(process.cwd(), relPlain), { ...relPlainHome.env, harnesses: [] }).slug,
    ).toBe("rel-plain");

    // Byte-identical managed copy with benign frontmatter warning (missing description) unlinks cleanly without force
    const warnHome = makeHome();
    const warnSrc = path.join(warnHome.home, "src", "warn-copy");
    mkdirSync(warnSrc, { recursive: true });
    writeFileSync(path.join(warnSrc, "SKILL.md"), "---\nname: warn-copy\n---\nNo description.\n");
    installSkillFromDir(warnSrc, {
      ...warnHome.env,
      harnesses: ["claude-code"],
      linkDeps: {
        symlink: () => {
          throw new Error("EPERM");
        },
      },
    });
    expect(unlinkSkill("warn-copy", ["claude-code"], warnHome.env)).toEqual(["claude-code"]);

    // 16. adoptSkill refuses reserved slug "synced" in claude-code BEFORE moving or deleting source files,
    //     never matches ~/.claude/skills/synced as a candidate, AND protects it when another harness aliases .claude/skills
    const adoptSyncHome = makeHome();
    const claudeSyncedDir = writeSkill(path.join(adoptSyncHome.home, ".claude", "skills", "synced"), "synced", "C");
    mkdirSync(path.join(adoptSyncHome.home, ".codex"), { recursive: true });
    symlinkSync(
      path.join(adoptSyncHome.home, ".claude", "skills"),
      path.join(adoptSyncHome.home, ".codex", "skills"),
      dirLinkType,
    );
    expect(() => adoptSkill("synced", { ...adoptSyncHome.env, harnesses: ["cursor"] })).toThrow(
      'skill "synced" not found in any searched harness directory',
    );
    expect(existsSync(path.join(claudeSyncedDir, "SKILL.md"))).toBe(true);
    expect(discoverSkills(adoptSyncHome.env).some((s) => s.slug === "synced")).toBe(false);

    const cursorSynced = writeSkill(path.join(adoptSyncHome.home, ".cursor", "skills", "synced"), "synced", "Local");
    expect(() =>
      adoptSkill("synced", {
        ...adoptSyncHome.env,
        fromHarness: "cursor",
        harnesses: ["claude-code"],
      }),
    ).toThrow('skill slug "synced" is reserved in claude-code');
    expect(() =>
      adoptSkill("synced", {
        ...adoptSyncHome.env,
        fromHarness: "cursor",
        harnesses: ["codex"],
      }),
    ).toThrow('skill slug "synced" is reserved in claude-code');
    expect(() =>
      installSkillFromDir(cursorSynced, { ...adoptSyncHome.env, harnesses: ["codex"], overwrite: true }),
    ).toThrow('skill slug "synced" is reserved in claude-code');
    expect(existsSync(path.join(cursorSynced, "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(adoptSyncHome.home, ".agents", "skills", "synced"))).toBe(false);
    // Installing "synced" for cursor and removing it leaves aliased .codex/skills -> .claude/skills/synced intact
    installSkillFromDir(cursorSynced, { ...adoptSyncHome.env, harnesses: ["cursor"], overwrite: true });
    expect(removeSkill("synced", { ...adoptSyncHome.env, removeCanonical: true }).removedCanonical).toBe(true);
    expect(existsSync(path.join(claudeSyncedDir, "SKILL.md"))).toBe(true);

    // Dangling `.codex/skills -> .claude/skills` (before `.claude/skills` exists) still protects reserved slug "synced"
    const dangAliasHome = makeHome();
    mkdirSync(path.join(dangAliasHome.home, ".codex"), { recursive: true });
    symlinkSync(
      path.join(dangAliasHome.home, ".claude", "skills"),
      path.join(dangAliasHome.home, ".codex", "skills"),
      dirLinkType,
    );
    const dangSyncedSrc = writeSkill(path.join(dangAliasHome.home, "src", "synced"), "synced", "Synced");
    expect(() =>
      installSkillFromDir(dangSyncedSrc, { ...dangAliasHome.env, harnesses: ["codex"], overwrite: true }),
    ).toThrow('skill slug "synced" is reserved in claude-code');
  });
});
