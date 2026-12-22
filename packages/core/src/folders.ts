// SPDX-License-Identifier: Apache-2.0
import path from "node:path";
import { HOME_RELATIVE_RE } from "./control/verify.js";
import { hiddenIn, hiddenProblem } from "./triggers/text.js";

export const MAX_EXCLUDE_FOLDERS = 100;
export const MAX_EXCLUDE_FOLDER_LEN = 1024;

export type RealPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly code: string };

export interface FolderEnv {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly resolveRealPath?: (absPath: string) => RealPathResult;
}

export type NormalizedFolder = string & { readonly __brand: "NormalizedFolder" };
export type CanonicalFolder = string & { readonly __brand: "CanonicalFolder" };

export type FolderValidation =
  | { readonly ok: true; readonly folder: CanonicalFolder; readonly expanded: string }
  | { readonly ok: false; readonly error: string };

export type SinkFolderFilter =
  | { readonly kind: "none" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "exclude"; readonly roots: readonly NormalizedFolder[]; readonly env: FolderEnv };

export type ExclusionVerdict =
  | { readonly excluded: false }
  | { readonly excluded: true; readonly reason: "matched" | "unknown_cwd" | "invalid_config" | "unresolvable_cwd" };

export type ExcludeChangeItem =
  | {
      readonly status: "added";
      readonly input: string;
      readonly folder: CanonicalFolder;
      readonly missing: boolean;
      readonly broad: boolean;
    }
  | { readonly status: "already"; readonly input: string; readonly folder: string }
  | { readonly status: "removed"; readonly input: string; readonly folder: string }
  | { readonly status: "absent"; readonly input: string; readonly folder: CanonicalFolder }
  | { readonly status: "rejected"; readonly input: string; readonly error: string };

export interface ExcludeChangeResult {
  readonly folders: string[];
  readonly changed: boolean;
  readonly items: ExcludeChangeItem[];
}

const pathFor = (platform: NodeJS.Platform) => (platform === "win32" ? path.win32 : path.posix);
const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_RE = /^\\\\[^\\/]+[\\/][^\\/]+/;
const HAS_DOTDOT_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;

function isForeignAbsolute(raw: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return raw.startsWith("/");
  return WIN_DRIVE_RE.test(raw) || raw.startsWith("\\\\");
}

// Strip trailing dots and spaces Windows ignores per segment without regex backtracking.
function untailed(seg: string): string {
  let end = seg.length;
  while (end > 0 && (seg[end - 1] === "." || seg[end - 1] === " ")) end--;
  return seg.slice(0, end);
}

function joinRaw(base: string, tail: string, platform: NodeJS.Platform): string {
  const sep = platform === "win32" ? "\\" : "/";
  const normalizedTail = platform === "win32" ? tail.replace(/\//g, "\\") : tail;
  const trimmed = base.endsWith("/") || (platform === "win32" && base.endsWith("\\")) ? base : base + sep;
  return trimmed + normalizedTail;
}

export function expandFolder(folder: string, home: string, platform: NodeJS.Platform): string {
  if (folder === "~") return home;
  if (!/^~[\\/]/.test(folder)) return folder;
  const tail = folder.slice(2);
  return tail ? joinRaw(home, tail, platform) : home;
}

export function canonicalFolder(abs: string, home: string, platform: NodeJS.Platform): CanonicalFolder {
  const P = pathFor(platform);
  const a = P.resolve(abs);
  const h = P.resolve(home);
  const fold = (p: string) => (platform === "win32" || platform === "darwin" ? p.toLowerCase() : p);
  if (fold(a) === fold(h)) return "~" as CanonicalFolder;
  const under = h.endsWith(P.sep) ? h : h + P.sep;
  if (!fold(a).startsWith(fold(under))) return a as CanonicalFolder;
  return `~/${a.slice(under.length).split(P.sep).join("/")}` as CanonicalFolder;
}

export function normalizeFolderPath(abs: string, platform: NodeJS.Platform): NormalizedFolder {
  const P = pathFor(platform);
  const win = platform === "win32";
  const fold = platform === "darwin" || win;
  let n = P.resolve(abs).normalize("NFC");
  if (win) n = n.split(P.sep).map(untailed).join(P.sep);
  return (fold ? n.toLowerCase() : n) as NormalizedFolder;
}

export function isFolderWithin(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const P = pathFor(platform);
  const r = P.relative(parent, child);
  return r === "" || (r !== ".." && !r.startsWith(`..${P.sep}`) && !P.isAbsolute(r));
}

export function isFolderPathShape(folder: string, platform?: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return WIN_DRIVE_RE.test(folder) || WIN_UNC_RE.test(folder) || HOME_RELATIVE_RE.test(folder);
  }
  if (platform !== undefined) {
    return folder.startsWith("/") || folder === "~" || folder.startsWith("~/");
  }
  return (
    folder.startsWith("/") || WIN_DRIVE_RE.test(folder) || WIN_UNC_RE.test(folder) || HOME_RELATIVE_RE.test(folder)
  );
}

export function isBroadExcludeFolder(expanded: string, home: string, platform: NodeJS.Platform): boolean {
  const P = pathFor(platform);
  const norm = normalizeFolderPath(expanded, platform);
  const normHome = normalizeFolderPath(home, platform);
  const normRoot = normalizeFolderPath(P.parse(norm).root, platform);
  return norm === normHome || norm === normRoot;
}

export function validateExcludeFolder(
  raw: string,
  env: Pick<FolderEnv, "home" | "platform"> & { readonly cwd?: string },
): FolderValidation {
  if (!raw) return { ok: false, error: "folder path cannot be empty" };
  if (raw.length > MAX_EXCLUDE_FOLDER_LEN)
    return { ok: false, error: `folder path is longer than ${MAX_EXCLUDE_FOLDER_LEN} characters` };
  const hidden = hiddenIn(raw);
  if (hidden) return { ok: false, error: hiddenProblem("the folder holds", hidden) };
  const badTilde = env.platform === "win32" ? /^~(?![\\/]|$)/ : /^~(?![/]|$)/;
  if (badTilde.test(raw)) return { ok: false, error: "only ~ and ~/... are supported, not ~user" };
  const P = pathFor(env.platform);
  if (isForeignAbsolute(raw, env.platform)) {
    return { ok: false, error: "folder must be an absolute path for this platform or under ~" };
  }
  let expanded: string;
  if (isFolderPathShape(raw, env.platform)) {
    const rawExpanded = expandFolder(raw, env.home, env.platform);
    expanded = HAS_DOTDOT_RE.test(rawExpanded) ? rawExpanded : P.resolve(rawExpanded);
  } else if (env.cwd !== undefined) {
    const rawExpanded = joinRaw(env.cwd, raw, env.platform);
    expanded = HAS_DOTDOT_RE.test(rawExpanded) ? rawExpanded : P.resolve(env.cwd, raw);
  } else {
    return { ok: false, error: "folder must be an absolute path or under ~" };
  }
  const folder = canonicalFolder(expanded, env.home, env.platform);
  if (folder.length > MAX_EXCLUDE_FOLDER_LEN)
    return { ok: false, error: `resolved folder path is longer than ${MAX_EXCLUDE_FOLDER_LEN} characters` };
  return { ok: true, folder, expanded };
}

export function compileSinkFolderFilter(excludeFolders: unknown, env: FolderEnv): SinkFolderFilter {
  if (excludeFolders === undefined) return { kind: "none" };
  if (!Array.isArray(excludeFolders)) return { kind: "invalid", reason: "exclude_folders must be a list of folders" };
  if (excludeFolders.length === 0) return { kind: "none" };
  if (excludeFolders.length > MAX_EXCLUDE_FOLDERS)
    return { kind: "invalid", reason: `exclude_folders has more than ${MAX_EXCLUDE_FOLDERS} entries` };

  const P = pathFor(env.platform);
  const roots: NormalizedFolder[] = [];
  const seen = new Set<string>();
  const addRoot = (p: string): void => {
    const norm = normalizeFolderPath(p, env.platform);
    if (!seen.has(norm)) {
      seen.add(norm);
      roots.push(norm);
    }
  };
  for (const [i, entry] of excludeFolders.entries()) {
    if (typeof entry !== "string") return { kind: "invalid", reason: `exclude_folders[${i}] must be a string` };
    const v = validateExcludeFolder(entry, { home: env.home, platform: env.platform });
    if (!v.ok) return { kind: "invalid", reason: `exclude_folders[${i}]: ${v.error}` };
    const hasDotDot = HAS_DOTDOT_RE.test(v.expanded);
    if (!hasDotDot) addRoot(v.expanded);
    if (env.resolveRealPath) {
      const r = env.resolveRealPath(v.expanded);
      if (!r.ok) return { kind: "invalid", reason: `exclude_folders[${i}] could not be resolved (${r.code})` };
      addRoot(r.path);
      if (!hasDotDot) {
        const parent = P.dirname(v.expanded);
        if (parent !== v.expanded) {
          const pr = env.resolveRealPath(parent);
          if (pr.ok) addRoot(P.join(pr.path, P.basename(v.expanded)));
        }
      }
    } else if (hasDotDot) {
      addRoot(v.expanded);
    }
  }
  return { kind: "exclude", roots, env };
}

export function isSessionExcluded(
  filter: SinkFolderFilter,
  sessionCwd: string | undefined,
  opts?: { readonly real?: boolean },
): ExclusionVerdict {
  switch (filter.kind) {
    case "none":
      return { excluded: false };
    case "invalid":
      return { excluded: true, reason: "invalid_config" };
    case "exclude": {
      if (!sessionCwd || !isFolderPathShape(sessionCwd, filter.env.platform))
        return { excluded: true, reason: "unknown_cwd" };
      let target = expandFolder(sessionCwd, filter.env.home, filter.env.platform);
      if (!opts?.real && filter.env.resolveRealPath) {
        const r = filter.env.resolveRealPath(target);
        if (!r.ok) return { excluded: true, reason: "unresolvable_cwd" };
        target = r.path;
      }
      const normCwd = normalizeFolderPath(target, filter.env.platform);
      return filter.roots.some((root) => isFolderWithin(normCwd, root, filter.env.platform))
        ? { excluded: true, reason: "matched" }
        : { excluded: false };
    }
  }
}

function matchKey(expanded: string, env: FolderEnv): NormalizedFolder {
  if (env.resolveRealPath) {
    const r = env.resolveRealPath(expanded);
    if (r.ok) return normalizeFolderPath(r.path, env.platform);
  }
  return normalizeFolderPath(expanded, env.platform);
}

export function changeExcludeFolders(
  current: readonly string[],
  op: "add" | "remove" | "clear",
  dirs: readonly string[],
  env: FolderEnv & {
    readonly cwd: string;
    readonly statKind?: (abs: string) => "dir" | "file" | "missing";
  },
): ExcludeChangeResult {
  if (op === "clear") {
    return {
      folders: [],
      changed: current.length > 0,
      items: current.map((folder) => ({ status: "removed", input: folder, folder })),
    };
  }

  let next = [...current];
  let changed = false;
  const items: ExcludeChangeItem[] = [];

  for (const raw of dirs) {
    const v = validateExcludeFolder(raw, { home: env.home, platform: env.platform, cwd: env.cwd });
    if (!v.ok) {
      items.push({ status: "rejected", input: raw, error: v.error });
      continue;
    }

    if (op === "add") {
      let resolved = v.expanded;
      if (env.resolveRealPath) {
        const r = env.resolveRealPath(v.expanded);
        if (!r.ok) {
          items.push({ status: "rejected", input: raw, error: `could not resolve path (${r.code})` });
          continue;
        }
        resolved = r.path;
      }
      const kind = env.statKind?.(resolved) ?? "dir";
      if (kind === "file") {
        items.push({ status: "rejected", input: raw, error: "is a file, not a folder" });
        continue;
      }
      const targetKey = normalizeFolderPath(resolved, env.platform);
      const existing = next.find((e) => matchKey(expandFolder(e, env.home, env.platform), env) === targetKey);
      if (existing !== undefined) {
        items.push({ status: "already", input: raw, folder: existing });
        continue;
      }
      if (next.length >= MAX_EXCLUDE_FOLDERS) {
        items.push({
          status: "rejected",
          input: raw,
          error: `at most ${MAX_EXCLUDE_FOLDERS} excluded folders are allowed`,
        });
        continue;
      }
      let folder = v.folder;
      if (
        env.resolveRealPath &&
        (HAS_DOTDOT_RE.test(v.expanded) ||
          normalizeFolderPath(resolved, env.platform) !== normalizeFolderPath(v.expanded, env.platform))
      ) {
        const homeRes = env.resolveRealPath(env.home);
        const realHome = homeRes.ok ? homeRes.path : env.home;
        folder = canonicalFolder(resolved, realHome, env.platform);
      }
      if (folder.length > MAX_EXCLUDE_FOLDER_LEN) {
        items.push({
          status: "rejected",
          input: raw,
          error: `resolved folder path is longer than ${MAX_EXCLUDE_FOLDER_LEN} characters`,
        });
        continue;
      }
      next.push(folder);
      changed = true;
      items.push({
        status: "added",
        input: raw,
        folder,
        missing: kind === "missing",
        broad: isBroadExcludeFolder(resolved, env.home, env.platform),
      });
      continue;
    }

    const targetKey = matchKey(v.expanded, env);
    let removed: string | undefined;
    const kept: string[] = [];
    for (const existing of next) {
      if (matchKey(expandFolder(existing, env.home, env.platform), env) === targetKey) {
        removed ??= existing;
      } else {
        kept.push(existing);
      }
    }
    if (removed !== undefined) {
      next = kept;
      changed = true;
      items.push({ status: "removed", input: raw, folder: removed });
    } else {
      items.push({ status: "absent", input: raw, folder: v.folder });
    }
  }

  return { folders: next, changed, items };
}
