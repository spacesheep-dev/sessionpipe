// SPDX-License-Identifier: Apache-2.0
// Canonical skills library (~/.agents/skills) + collections store (~/.config/sessionpipe/skills.json):
// discover across all harnesses, adopt into canonical library, install from folder or bundle,
// project via managed symlinks/copies, and manage collections without clobbering user edits.
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { extractSkillBundle, replacePathAtomic, writeSkillFilesAtomic } from "./archive.js";
import { hasUnsafeScanProblem, isIgnoredSkillName, isValidSlug, readSkillDir } from "./format.js";
import {
  canonicalSkillsDir,
  detectedHarnesses,
  harnessTargets,
  type LinkDeps,
  projectToHarness,
  readSymlinkTarget,
  removeProjection,
  safeRealpath,
  skillsStateFile,
} from "./harnesses.js";
import type {
  DiscoveredSkill,
  ManagedSkillRecord,
  SkillCollection,
  SkillHarnessId,
  SkillInventory,
  SkillLinkStatus,
  SkillSource,
  SkillsEnv,
  SkillsState,
} from "./types.js";

function emptyState(): SkillsState {
  return { version: 1, skills: {}, collections: [] };
}

export function readSkillsState(opts?: SkillsEnv): SkillsState {
  const file = skillsStateFile(opts);
  if (!existsSync(file)) return emptyState();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<SkillsState>;
    if (raw.version !== 1 || typeof raw.skills !== "object" || !raw.skills || !Array.isArray(raw.collections)) {
      return emptyState();
    }
    return {
      version: 1,
      skills: raw.skills,
      collections: raw.collections,
    };
  } catch {
    return emptyState();
  }
}

export function writeSkillsState(state: SkillsState, opts?: SkillsEnv): void {
  const file = skillsStateFile(opts);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function listDirNames(dir: string): string[] {
  if (!isDirectory(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => !name.startsWith(".") && !isIgnoredSkillName(name))
      .sort((a, b) => a.localeCompare(b, "en"));
  } catch {
    return [];
  }
}

function listClaudeSyncedSlugs(claudeSkillsDir: string): { slug: string; dir: string }[] {
  const syncedRoot = path.join(claudeSkillsDir, "synced");
  if (!isDirectory(syncedRoot)) return [];
  const out: { slug: string; dir: string }[] = [];
  for (const bucket of listDirNames(syncedRoot)) {
    const bucketDir = path.join(syncedRoot, bucket);
    if (!isDirectory(bucketDir)) continue;
    for (const slug of listDirNames(bucketDir)) {
      out.push({ slug, dir: path.join(bucketDir, slug) });
    }
  }
  return out;
}

/** Discover all skills across the canonical ~/.agents/skills library and every harness directory. */
export function discoverSkills(opts?: SkillsEnv): DiscoveredSkill[] {
  const state = readSkillsState(opts);
  const canonRoot = canonicalSkillsDir(opts);
  const targets = harnessTargets(opts);
  const bySlug = new Map<string, DiscoveredSkill>();

  const collectionsFor = (slug: string): string[] =>
    state.collections.filter((c) => c.skills.includes(slug)).map((c) => c.id);

  // 1. Canonical library entries (~/.agents/skills/<slug>)
  for (const slug of listDirNames(canonRoot)) {
    const abs = path.join(canonRoot, slug);
    const scanned = readSkillDir(abs, slug);
    if (!scanned.meta) continue;
    const symTarget = readSymlinkTarget(abs);
    const source: SkillSource = symTarget ? "symlink" : "managed";
    const entry: DiscoveredSkill = {
      slug,
      name: scanned.meta.name,
      description: scanned.meta.description,
      hash: scanned.meta.hash,
      source,
      canonicalPath: abs,
      ...(symTarget ? { linkedTarget: symTarget } : {}),
      hasScripts: scanned.meta.hasScripts,
      hasReferences: scanned.meta.hasReferences,
      hasAssets: scanned.meta.hasAssets,
      fileCount: scanned.meta.fileCount,
      totalBytes: scanned.meta.totalBytes,
      harnesses: [],
      links: [],
      collections: collectionsFor(slug),
      problems: scanned.problems,
    };
    bySlug.set(slug, entry);
  }

  // 2. Scan each harness directory for links, copies, conflicts, or unmanaged discovered skills.
  const caseInsensitive = isCaseInsensitivePlatform(opts);
  const win32 = (opts?.platform ?? process.platform) === "win32";
  const isDefaultCanon = !opts?.skillsDir && !(opts?.env ?? process.env).SESSIONPIPE_SKILLS_DIR;
  for (const target of targets) {
    const harnessInstalled = existsSync(target.homeDir) || existsSync(target.skillsDir);
    for (const slug of listDirNames(target.skillsDir)) {
      if (isClaudeSyncedTarget(slug, target.skillsDir, opts)) continue;
      const entryPath = path.join(target.skillsDir, slug);
      const scanned = readSkillDir(entryPath, slug);
      if (!scanned.meta) continue;

      const symTarget = readSymlinkTarget(entryPath);
      const existing = bySlug.get(slug);

      if (existing?.canonicalPath) {
        const rec = state.skills[slug];
        let status: SkillLinkStatus["status"];
        if (isSameDirEntry(entryPath, existing.canonicalPath, caseInsensitive)) {
          status = "native";
        } else if (isManagedCanonicalLink(entryPath, symTarget, existing.canonicalPath, caseInsensitive, win32)) {
          status = "linked";
        } else if (rec?.managedCopies?.[target.id] === scanned.meta.hash) {
          status = "copied";
        } else if (scanned.meta.hash === existing.hash) {
          status = "unmanaged";
        } else {
          status = "conflict";
        }
        existing.links.push({
          harness: target.id,
          status,
          path: entryPath,
          ...(symTarget ? { target: symTarget } : {}),
          hash: scanned.meta.hash,
        });
        existing.harnesses.push(target.id);
      } else if (existing) {
        existing.links.push({
          harness: target.id,
          status: scanned.meta.hash === existing.hash ? "unmanaged" : "conflict",
          path: entryPath,
          ...(symTarget ? { target: symTarget } : {}),
          hash: scanned.meta.hash,
        });
        existing.harnesses.push(target.id);
      } else {
        bySlug.set(slug, {
          slug,
          name: scanned.meta.name,
          description: scanned.meta.description,
          hash: scanned.meta.hash,
          source: symTarget ? "symlink" : "discovered",
          ...(symTarget ? { linkedTarget: symTarget } : {}),
          hasScripts: scanned.meta.hasScripts,
          hasReferences: scanned.meta.hasReferences,
          hasAssets: scanned.meta.hasAssets,
          fileCount: scanned.meta.fileCount,
          totalBytes: scanned.meta.totalBytes,
          harnesses: [target.id],
          links: [
            {
              harness: target.id,
              status: "unmanaged",
              path: entryPath,
              ...(symTarget ? { target: symTarget } : {}),
              hash: scanned.meta.hash,
            },
          ],
          collections: collectionsFor(slug),
          problems: scanned.problems,
        });
      }
    }

    // Harnesses that natively read ~/.agents/skills see every canonical skill when installed.
    if (isDefaultCanon && target.readsCanonicalNatively && harnessInstalled) {
      for (const skill of bySlug.values()) {
        if (!skill.canonicalPath) continue;
        if (skill.links.some((l) => l.harness === target.id)) continue;
        skill.links.push({
          harness: target.id,
          status: "native",
          path: skill.canonicalPath,
          hash: skill.hash,
        });
        skill.harnesses.push(target.id);
      }
    }

    // Claude.ai synced skills under ~/.claude/skills/synced/<bucket>/<slug> (read-only discovery).
    if (target.id === "claude-code") {
      for (const synced of listClaudeSyncedSlugs(target.skillsDir)) {
        if (bySlug.has(synced.slug)) continue;
        const scanned = readSkillDir(synced.dir, synced.slug);
        if (!scanned.meta) continue;
        bySlug.set(synced.slug, {
          slug: synced.slug,
          name: scanned.meta.name,
          description: scanned.meta.description,
          hash: scanned.meta.hash,
          source: "claude-synced",
          hasScripts: scanned.meta.hasScripts,
          hasReferences: scanned.meta.hasReferences,
          hasAssets: scanned.meta.hasAssets,
          fileCount: scanned.meta.fileCount,
          totalBytes: scanned.meta.totalBytes,
          harnesses: ["claude-code"],
          links: [{ harness: "claude-code", status: "unmanaged", path: synced.dir, hash: scanned.meta.hash }],
          collections: collectionsFor(synced.slug),
          problems: scanned.problems,
        });
      }
    }
  }

  return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug, "en"));
}

/** Build the compact per-machine inventory for daemon `hello.skills`. */
export function buildSkillInventory(opts?: SkillsEnv): SkillInventory {
  const skills = discoverSkills(opts);
  return {
    dir: canonicalSkillsDir(opts),
    harnesses: detectedHarnesses(opts),
    installed: skills.map((s) => ({
      slug: s.slug,
      name: s.name,
      description: s.description,
      hash: s.hash,
      harnesses: s.harnesses,
      ...(s.hasScripts ? { hasScripts: true } : {}),
      source: s.source,
    })),
  };
}

function ensureManagedRecord(
  state: SkillsState,
  slug: string,
  source: "managed" | "symlink",
  hash: string,
  extra?: { linkedTarget?: string; collectionId?: string },
): ManagedSkillRecord {
  const now = new Date().toISOString();
  const prev = state.skills[slug];
  const rec: ManagedSkillRecord = {
    slug,
    source,
    hash,
    installedAt: prev?.installedAt ?? now,
    updatedAt: now,
    ...(extra?.linkedTarget ? { linkedTarget: extra.linkedTarget } : {}),
    ...(extra?.collectionId
      ? { collectionId: extra.collectionId }
      : prev?.collectionId
        ? { collectionId: prev.collectionId }
        : {}),
    ...(prev?.managedCopies ? { managedCopies: { ...prev.managedCopies } } : {}),
  };
  state.skills[slug] = rec;
  return rec;
}

function attachToCollection(state: SkillsState, collectionId: string, slug: string): void {
  const col = state.collections.find((c) => c.id === collectionId);
  if (col && !col.skills.includes(slug)) col.skills.push(slug);
}

function isCaseInsensitivePlatform(opts?: SkillsEnv): boolean {
  const platform = opts?.platform ?? process.platform;
  return platform === "win32" || platform === "darwin";
}

function canonicalSlotPath(p: string): string {
  const abs = path.resolve(p);
  const tail = [path.basename(abs)];
  let cur = path.dirname(abs);
  let real = safeRealpath(cur);
  while (real === null) {
    tail.push(path.basename(cur));
    cur = path.dirname(cur);
    real = safeRealpath(cur);
  }
  return path.join(real, ...tail.reverse());
}

function isSameDirEntry(a: string, b: string, caseInsensitive: boolean): boolean {
  const sa = canonicalSlotPath(a);
  const sb = canonicalSlotPath(b);
  return caseInsensitive ? sa.toLowerCase() === sb.toLowerCase() : sa === sb;
}

function readRawSymlink(p: string): string | null {
  try {
    return lstatSync(p).isSymbolicLink() ? readlinkSync(p) : null;
  } catch {
    return null;
  }
}

function splitRawSegments(raw: string, win32: boolean): string[] {
  return raw
    .split(win32 ? /[\\/]+/ : path.sep)
    .flatMap((s) => s.split("/"))
    .filter((s) => s !== "" && s !== ".");
}

/** POSIX-exact component-by-component symlink walker using raw `readlinkSync` (never lexically collapsing `..`).
 *  - `mode === "traverse"`: returns true if `startPath` visits `targetPath` at any step (fails closed `true` on `maxHops`).
 *  - `mode === "resolve"`: returns true if `startPath` resolves to `targetPath` (stopping when reached with no remaining segments; fails safe `false` on `maxHops`). */
export function walkPathToTarget(
  startPath: string,
  targetPath: string,
  caseInsensitive: boolean,
  mode: "traverse" | "resolve",
  maxHops = 40,
  win32 = process.platform === "win32",
): boolean {
  const parsed = path.parse(startPath);
  let cur: string;
  let queue: string[];
  if (parsed.root) {
    cur = parsed.root;
    queue = splitRawSegments(startPath.slice(parsed.root.length), win32);
  } else {
    const cwd = path.resolve(".");
    const cwdRoot = path.parse(cwd).root;
    cur = cwdRoot;
    queue = [...splitRawSegments(cwd.slice(cwdRoot.length), win32), ...splitRawSegments(startPath, win32)];
  }
  let hops = 0;

  while (true) {
    const matched = isSameDirEntry(cur, targetPath, caseInsensitive);
    if (matched && (mode === "traverse" || queue.length === 0)) return true;

    const raw = readRawSymlink(cur);
    if (raw !== null) {
      hops++;
      if (hops > maxHops) return mode === "traverse";
      const rawRoot = path.parse(raw).root;
      if (rawRoot) {
        cur = rawRoot;
        queue.unshift(...splitRawSegments(raw.slice(rawRoot.length), win32));
      } else {
        cur = path.dirname(cur);
        queue.unshift(...splitRawSegments(raw, win32));
      }
      continue;
    }

    if (queue.length === 0) return matched;
    const seg = queue.shift()!;
    cur = seg === ".." ? path.dirname(cur) : path.join(cur, seg);
  }
}

function isManagedCanonicalLink(
  dest: string,
  symTarget: string | null,
  canonPath: string,
  caseInsensitive: boolean,
  win32: boolean,
): boolean {
  if (!symTarget) return false;
  return walkPathToTarget(dest, canonPath, caseInsensitive, "resolve", 40, win32);
}

function isClaudeSyncedTarget(slug: string, targetSkillsDir: string, opts?: SkillsEnv): boolean {
  if (slug !== "synced") return false;
  const claudeTarget = harnessTargets(opts).find((t) => t.id === "claude-code")!;
  const caseInsensitive = isCaseInsensitivePlatform(opts);
  const win32 = (opts?.platform ?? process.platform) === "win32";
  return (
    isSameDirEntry(
      path.join(targetSkillsDir, "synced"),
      path.join(claudeTarget.skillsDir, "synced"),
      caseInsensitive,
    ) || walkPathToTarget(targetSkillsDir, claudeTarget.skillsDir, caseInsensitive, "resolve", 40, win32)
  );
}

export function assertAllowedHarnessSlug(slug: string, harnesses: readonly SkillHarnessId[], opts?: SkillsEnv): void {
  if (slug !== "synced") return;
  const targetMap = new Map(harnessTargets(opts).map((t) => [t.id, t]));
  for (const h of harnesses) {
    if (isClaudeSyncedTarget(slug, targetMap.get(h)!.skillsDir, opts)) {
      throw new Error('skill slug "synced" is reserved in claude-code (~/.claude/skills/synced)');
    }
  }
}

function isUnmodifiedManagedCopy(
  dest: string,
  slug: string,
  expectedHash: string | undefined,
  existingSym: string | null,
): boolean {
  if (!expectedHash || existingSym !== null) return false;
  const scanned = readSkillDir(dest, slug);
  return !hasUnsafeScanProblem(scanned.problems) && scanned.meta!.hash === expectedHash;
}

export function assertNoUnmanagedHarnessConflicts(
  slug: string,
  harnesses: readonly SkillHarnessId[],
  state: SkillsState,
  opts?: SkillsEnv,
): void {
  const canonPath = path.join(canonicalSkillsDir(opts), slug);
  const caseInsensitive = isCaseInsensitivePlatform(opts);
  const win32 = (opts?.platform ?? process.platform) === "win32";
  const targetMap = new Map(harnessTargets(opts).map((t) => [t.id, t]));
  const rec = state.skills[slug];

  for (const h of harnesses) {
    const target = targetMap.get(h)!;
    const dest = path.join(target.skillsDir, slug);
    const existingSym = readSymlinkTarget(dest);
    if (!existsSync(dest) && !existingSym) continue;
    if (isSameDirEntry(dest, canonPath, caseInsensitive)) continue;
    if (isManagedCanonicalLink(dest, existingSym, canonPath, caseInsensitive, win32)) continue;
    if (isUnmodifiedManagedCopy(dest, slug, rec?.managedCopies?.[h], existingSym)) continue;
    throw new Error(`refusing to overwrite unmanaged skill at ${dest} (pass force to replace)`);
  }
}

/** Project a canonical skill into the specified harnesses, refusing to clobber unmanaged edits unless forced. */
export function linkSkill(
  slug: string,
  harnesses: readonly SkillHarnessId[],
  opts?: SkillsEnv & { force?: boolean; linkDeps?: LinkDeps },
): SkillLinkStatus[] {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  assertAllowedHarnessSlug(slug, harnesses, opts);
  const canonPath = path.join(canonicalSkillsDir(opts), slug);
  const scanned = readSkillDir(canonPath, slug);
  if (!scanned.meta) throw new Error(`skill "${slug}" is not in canonical library: ${scanned.problems.join("; ")}`);

  const state = readSkillsState(opts);
  if (!opts?.force) {
    assertNoUnmanagedHarnessConflicts(slug, harnesses, state, opts);
  }
  const symTarget = readSymlinkTarget(canonPath);
  const rec = ensureManagedRecord(state, slug, symTarget ? "symlink" : "managed", scanned.meta.hash, {
    ...(symTarget ? { linkedTarget: symTarget } : {}),
  });
  const targetMap = new Map(harnessTargets(opts).map((t) => [t.id, t]));
  const platform = opts?.platform ?? process.platform;
  const win32 = platform === "win32";
  const caseInsensitive = isCaseInsensitivePlatform(opts);
  const results: SkillLinkStatus[] = [];

  for (const h of harnesses) {
    const target = targetMap.get(h)!;
    const dest = path.join(target.skillsDir, slug);
    const existingSym = readSymlinkTarget(dest);

    if (isSameDirEntry(dest, canonPath, caseInsensitive)) {
      results.push({ harness: h, status: "native", path: dest, hash: scanned.meta.hash });
      continue;
    }
    if (isManagedCanonicalLink(dest, existingSym, canonPath, caseInsensitive, win32)) {
      results.push({ harness: h, status: "linked", path: dest, target: existingSym!, hash: scanned.meta.hash });
      continue;
    }

    if (existsSync(dest) || existingSym) {
      removeProjection(dest);
    }

    const mode = projectToHarness(canonPath, dest, platform, opts?.linkDeps);
    if (mode === "copied") {
      rec.managedCopies = { ...rec.managedCopies, [h]: scanned.meta.hash };
    } else if (rec.managedCopies) {
      delete rec.managedCopies[h];
    }
    results.push({
      harness: h,
      status: mode,
      path: dest,
      ...(mode === "linked" ? { target: canonPath } : {}),
      hash: scanned.meta.hash,
    });
  }

  writeSkillsState(state, opts);
  return results;
}

/** Remove managed projections for `slug` from the specified harnesses (never deletes unmanaged files unless forced). */
export function unlinkSkill(
  slug: string,
  harnesses: readonly SkillHarnessId[],
  opts?: SkillsEnv & { force?: boolean },
): SkillHarnessId[] {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  assertAllowedHarnessSlug(slug, harnesses, opts);
  const state = readSkillsState(opts);
  const canonPath = path.join(canonicalSkillsDir(opts), slug);
  const caseInsensitive = isCaseInsensitivePlatform(opts);
  const win32 = (opts?.platform ?? process.platform) === "win32";
  const targetMap = new Map(harnessTargets(opts).map((t) => [t.id, t]));
  const rec = state.skills[slug];
  const toRemove: { harness: SkillHarnessId; dest: string }[] = [];

  for (const h of harnesses) {
    const target = targetMap.get(h)!;
    const dest = path.join(target.skillsDir, slug);
    const sym = readSymlinkTarget(dest);
    if (!existsSync(dest) && !sym) continue;
    if (isSameDirEntry(dest, canonPath, caseInsensitive)) continue;

    const isManagedLink = isManagedCanonicalLink(dest, sym, canonPath, caseInsensitive, win32);
    const isManagedCopy = isUnmodifiedManagedCopy(dest, slug, rec?.managedCopies?.[h], sym);
    if (!isManagedLink && !isManagedCopy && !opts?.force) {
      throw new Error(`refusing to remove unmanaged skill at ${dest} (pass force to remove)`);
    }
    toRemove.push({ harness: h, dest });
  }

  const removed: SkillHarnessId[] = [];
  for (const item of toRemove) {
    removeProjection(item.dest);
    if (rec?.managedCopies) delete rec.managedCopies[item.harness];
    removed.push(item.harness);
  }

  writeSkillsState(state, opts);
  return removed;
}

export interface InstallOptions extends SkillsEnv {
  slug?: string;
  harnesses?: readonly SkillHarnessId[];
  linkOnly?: boolean;
  overwrite?: boolean;
  forceHarnesses?: boolean;
  collectionId?: string;
  linkDeps?: LinkDeps;
}

/** Install a skill from a local folder into ~/.agents/skills/<slug> and link to harnesses. */
export function installSkillFromDir(sourceDir: string, opts?: InstallOptions): DiscoveredSkill {
  const platform = opts?.platform ?? process.platform;
  const win32 = platform === "win32";
  const caseInsensitive = isCaseInsensitivePlatform(opts);
  const rawSource = path.isAbsolute(sourceDir) ? sourceDir : `${process.cwd()}${path.sep}${sourceDir}`;
  const hasDotDot = splitRawSegments(rawSource, win32).includes("..");
  const linkTarget = hasDotDot ? (safeRealpath(rawSource) ?? path.resolve(sourceDir)) : path.resolve(sourceDir);
  const slug = opts?.slug ?? path.basename(linkTarget);
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);

  const canonRoot = canonicalSkillsDir(opts);
  const dest = path.join(canonRoot, slug);
  if (
    opts?.linkOnly &&
    (walkPathToTarget(rawSource, dest, caseInsensitive, "traverse", 40, win32) ||
      walkPathToTarget(linkTarget, dest, caseInsensitive, "traverse", 40, win32))
  ) {
    throw new Error(`cannot symlink skill "${slug}" to itself (${dest})`);
  }

  const scanned = readSkillDir(linkTarget, slug);
  if (!scanned.meta || hasUnsafeScanProblem(scanned.problems)) {
    throw new Error(`invalid skill at ${linkTarget}: ${scanned.problems.join("; ")}`);
  }

  const destSym = readSymlinkTarget(dest);
  const destExists = existsSync(dest) || destSym !== null;
  if (destExists && !opts?.overwrite) {
    throw new Error(`skill "${slug}" already exists in ${canonRoot} (pass overwrite to replace)`);
  }

  const harnesses = opts?.harnesses ?? detectedHarnesses(opts);
  assertAllowedHarnessSlug(slug, harnesses, opts);
  const state = readSkillsState(opts);
  const forceHarnesses = opts?.forceHarnesses ?? !!opts?.overwrite;
  if (!forceHarnesses && harnesses.length > 0) {
    assertNoUnmanagedHarnessConflicts(slug, harnesses, state, opts);
  }

  mkdirSync(canonRoot, { recursive: true });
  if (opts?.linkOnly) {
    replacePathAtomic(dest, () => symlinkSync(linkTarget, dest, platform === "win32" ? "junction" : "dir"));
  } else {
    writeSkillFilesAtomic(scanned.files, dest);
  }

  ensureManagedRecord(state, slug, opts?.linkOnly ? "symlink" : "managed", scanned.meta.hash, {
    ...(opts?.linkOnly ? { linkedTarget: linkTarget } : {}),
    ...(opts?.collectionId ? { collectionId: opts.collectionId } : {}),
  });
  if (opts?.collectionId) attachToCollection(state, opts.collectionId, slug);
  writeSkillsState(state, opts);

  if (harnesses.length > 0) {
    linkSkill(slug, harnesses, { ...opts, force: forceHarnesses });
  }
  return discoverSkills(opts).find((s) => s.slug === slug)!;
}

export interface InstallBundleOptions extends SkillsEnv {
  expectedHash?: string;
  harnesses?: readonly SkillHarnessId[];
  overwrite?: boolean;
  collectionId?: string;
  linkDeps?: LinkDeps;
}

/** Verify and extract a `.tar.gz` skill bundle into ~/.agents/skills/<slug> and link to harnesses. */
export function installSkillBundle(
  slug: string,
  bundleBytes: Uint8Array,
  opts?: InstallBundleOptions,
): DiscoveredSkill {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  const canonRoot = canonicalSkillsDir(opts);
  const dest = path.join(canonRoot, slug);
  const destExists = existsSync(dest) || readSymlinkTarget(dest) !== null;
  if (destExists && !opts?.overwrite) {
    throw new Error(`skill "${slug}" already exists in ${canonRoot} (pass overwrite to replace)`);
  }

  const harnesses = opts?.harnesses ?? detectedHarnesses(opts);
  assertAllowedHarnessSlug(slug, harnesses, opts);
  const state = readSkillsState(opts);
  if (!opts?.overwrite && harnesses.length > 0) {
    assertNoUnmanagedHarnessConflicts(slug, harnesses, state, opts);
  }

  const unpacked = extractSkillBundle(bundleBytes, dest, opts?.expectedHash);
  ensureManagedRecord(state, slug, "managed", unpacked.hash, {
    ...(opts?.collectionId ? { collectionId: opts.collectionId } : {}),
  });
  if (opts?.collectionId) attachToCollection(state, opts.collectionId, slug);
  writeSkillsState(state, opts);

  if (harnesses.length > 0) {
    linkSkill(slug, harnesses, { ...opts, force: !!opts?.overwrite });
  }
  return discoverSkills(opts).find((s) => s.slug === slug)!;
}

export interface AdoptOptions extends SkillsEnv {
  fromHarness?: SkillHarnessId;
  harnesses?: readonly SkillHarnessId[];
  collectionId?: string;
  force?: boolean;
  linkDeps?: LinkDeps;
}

/** Promote an existing harness-local skill into ~/.agents/skills/<slug> and link across harnesses.
 *  If the harness entry was already a symlink (e.g. a dev repo checkout), the canonical entry
 *  preserves that symlink target rather than duplicating files. Already-adopted skills are
 *  idempotently re-linked without touching their canonical files; conflicting copies in other
 *  harnesses are preserved unless `force` is set. */
export function adoptSkill(slug: string, opts?: AdoptOptions): DiscoveredSkill {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  const targets = harnessTargets(opts);
  const candidates = opts?.fromHarness ? targets.filter((t) => t.id === opts.fromHarness) : targets;

  let foundPath: string | null = null;
  let foundHarness: SkillHarnessId | null = null;
  for (const t of candidates) {
    if (isClaudeSyncedTarget(slug, t.skillsDir, opts)) continue;
    const p = path.join(t.skillsDir, slug);
    if (existsSync(p) && readSkillDir(p, slug).meta) {
      foundPath = p;
      foundHarness = t.id;
      break;
    }
  }
  if (!foundPath || !foundHarness) {
    throw new Error(`skill "${slug}" not found in any searched harness directory`);
  }

  const linkTargets = opts?.harnesses ?? [...new Set([...detectedHarnesses(opts), foundHarness])];
  assertAllowedHarnessSlug(slug, linkTargets, opts);

  const symTarget = readSymlinkTarget(foundPath);
  const canonRoot = canonicalSkillsDir(opts);
  const canonPath = path.join(canonRoot, slug);
  mkdirSync(canonRoot, { recursive: true });

  const scanned = readSkillDir(foundPath, slug);
  if (hasUnsafeScanProblem(scanned.problems)) {
    throw new Error(`cannot adopt skill "${slug}": ${scanned.problems.join("; ")}`);
  }

  const canonReal = safeRealpath(canonPath);
  const foundReal = safeRealpath(foundPath);
  const alreadyCanonical = symTarget === canonPath || (canonReal !== null && foundReal === canonReal);

  let recordSource: "managed" | "symlink";
  let recordTarget: string | undefined;
  if (alreadyCanonical) {
    const canonSym = readSymlinkTarget(canonPath);
    recordSource = canonSym ? "symlink" : "managed";
    recordTarget = canonSym ?? undefined;
  } else {
    const canonExists = existsSync(canonPath) || readSymlinkTarget(canonPath) !== null;
    if (canonExists && !opts?.force) {
      throw new Error(`skill "${slug}" already exists in ${canonRoot} (pass force to replace)`);
    }
    const platform = opts?.platform ?? process.platform;
    if (symTarget) {
      replacePathAtomic(canonPath, () => symlinkSync(symTarget, canonPath, platform === "win32" ? "junction" : "dir"));
      rmSync(foundPath, { recursive: true, force: true });
      recordSource = "symlink";
      recordTarget = symTarget;
    } else {
      writeSkillFilesAtomic(scanned.files, canonPath);
      rmSync(foundPath, { recursive: true, force: true });
      recordSource = "managed";
    }
  }

  const state = readSkillsState(opts);
  ensureManagedRecord(state, slug, recordSource, scanned.meta!.hash, {
    ...(recordTarget ? { linkedTarget: recordTarget } : {}),
    ...(opts?.collectionId ? { collectionId: opts.collectionId } : {}),
  });
  if (opts?.collectionId) attachToCollection(state, opts.collectionId, slug);
  writeSkillsState(state, opts);

  for (const h of linkTargets) {
    if (h === foundHarness || opts?.force) {
      linkSkill(slug, [h], { ...opts, force: true });
    } else {
      const dest = path.join(targets.find((t) => t.id === h)!.skillsDir, slug);
      if (!existsSync(dest) && readSymlinkTarget(dest) === null) {
        linkSkill(slug, [h], { ...opts, force: false });
      }
    }
  }
  return discoverSkills(opts).find((s) => s.slug === slug)!;
}

/** Unlink a skill from all harnesses and optionally remove its canonical folder. */
export function removeSkill(
  slug: string,
  opts?: SkillsEnv & { removeCanonical?: boolean; force?: boolean },
): { unlinked: SkillHarnessId[]; removedCanonical: boolean } {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  const canonPath = path.join(canonicalSkillsDir(opts), slug);
  const canonExists = existsSync(canonPath) || readSymlinkTarget(canonPath) !== null;
  if (opts?.removeCanonical && canonExists) {
    const state = readSkillsState(opts);
    const isManaged = !!state.skills[slug] || lstatSync(canonPath).isSymbolicLink();
    if (!isManaged && !opts.force) {
      throw new Error(`refusing to remove unmanaged canonical skill at ${canonPath} (pass force to remove)`);
    }
  }

  const allHarnesses = harnessTargets(opts)
    .filter((t) => !isClaudeSyncedTarget(slug, t.skillsDir, opts))
    .map((t) => t.id);
  const unlinked = unlinkSkill(slug, allHarnesses, opts);

  let removedCanonical = false;
  if (opts?.removeCanonical && canonExists) {
    const state = readSkillsState(opts);
    rmSync(canonPath, { recursive: true, force: true });
    delete state.skills[slug];
    for (const col of state.collections) {
      col.skills = col.skills.filter((s) => s !== slug);
    }
    writeSkillsState(state, opts);
    removedCanonical = true;
  }

  return { unlinked, removedCanonical };
}

// ----- Collections CRUD -----

export function listCollections(opts?: SkillsEnv): SkillCollection[] {
  return readSkillsState(opts).collections;
}

export function upsertCollection(collection: SkillCollection, opts?: SkillsEnv): SkillCollection {
  if (!isValidSlug(collection.id)) throw new Error(`invalid collection id "${collection.id}"`);
  if (!collection.name.trim()) throw new Error("collection name is required");
  const normalized: SkillCollection = {
    ...collection,
    name: collection.name.trim(),
    skills: [...new Set(collection.skills.filter(isValidSlug))],
  };
  const state = readSkillsState(opts);
  const idx = state.collections.findIndex((c) => c.id === normalized.id);
  if (idx >= 0) state.collections[idx] = normalized;
  else state.collections.push(normalized);
  writeSkillsState(state, opts);
  return normalized;
}

export function deleteCollection(collectionId: string, opts?: SkillsEnv): boolean {
  const state = readSkillsState(opts);
  const before = state.collections.length;
  state.collections = state.collections.filter((c) => c.id !== collectionId);
  if (state.collections.length === before) return false;
  writeSkillsState(state, opts);
  return true;
}
