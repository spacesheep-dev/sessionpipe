// SPDX-License-Identifier: Apache-2.0
// Types and constants for sessionpipe-skills: canonical ~/.agents/skills library,
// multi-harness projections, collections, Git sync, and compact daemon inventory.

export const SKILL_HARNESS_IDS = ["claude-code", "codex", "gemini-cli", "antigravity", "cursor"] as const;
export type SkillHarnessId = (typeof SKILL_HARNESS_IDS)[number];

export const SKILL_LIMITS = {
  nameChars: 64,
  descriptionChars: 1024,
  files: 500,
  fileBytes: 5 * 1024 * 1024,
  bundleBytes: 25 * 1024 * 1024,
  pathBytes: 512,
} as const;

export type SkillSource = "managed" | "discovered" | "symlink" | "claude-synced";

export interface SkillFileEntry {
  /** POSIX relative path inside the skill folder (e.g. "SKILL.md", "scripts/run.sh"). */
  path: string;
  size: number;
  sha256: string;
  executable: boolean;
}

export interface SkillMeta {
  slug: string;
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  allowedTools?: string;
  metadata?: Record<string, string>;
  hasScripts: boolean;
  hasReferences: boolean;
  hasAssets: boolean;
  hasSpacesheepYaml: boolean;
  fileCount: number;
  totalBytes: number;
  /** Deterministic SHA-256 digest of sorted (path, sha256, executable) entries. */
  hash: string;
  files: SkillFileEntry[];
}

export type SkillLinkKind = "linked" | "native" | "copied" | "unmanaged" | "conflict";

export interface SkillLinkStatus {
  harness: SkillHarnessId;
  status: SkillLinkKind;
  path: string;
  target?: string;
  hash?: string;
}

export interface DiscoveredSkill {
  slug: string;
  name: string;
  description: string;
  hash: string;
  source: SkillSource;
  canonicalPath?: string;
  linkedTarget?: string;
  hasScripts: boolean;
  hasReferences: boolean;
  hasAssets: boolean;
  fileCount: number;
  totalBytes: number;
  harnesses: SkillHarnessId[];
  links: SkillLinkStatus[];
  collections: string[];
  problems: string[];
}

export type SkillCollectionSource =
  | { kind: "local" }
  | { kind: "git"; repo: string; ref?: string; subpath?: string; commit?: string; lastSyncedAt?: string }
  | { kind: "spacesheep"; account?: string };

export interface SkillCollection {
  id: string;
  name: string;
  description?: string;
  color?: string;
  source: SkillCollectionSource;
  skills: string[];
  defaultHarnesses?: SkillHarnessId[];
  autoSyncMachines?: string[];
}

export interface ManagedSkillRecord {
  slug: string;
  source: "managed" | "symlink";
  linkedTarget?: string;
  hash: string;
  installedAt: string;
  updatedAt: string;
  collectionId?: string;
  /** Hash of copies placed into harnesses when symlinks/junctions were unavailable. */
  managedCopies?: Partial<Record<SkillHarnessId, string>>;
}

export interface SkillsState {
  version: 1;
  skills: Record<string, ManagedSkillRecord>;
  collections: SkillCollection[];
}

/** Compact per-machine skill summary designed for daemon `hello.skills` advertisements. */
export interface SkillInventoryItem {
  slug: string;
  name: string;
  description: string;
  hash: string;
  harnesses: SkillHarnessId[];
  hasScripts?: boolean;
  source: SkillSource;
}

export interface SkillInventory {
  dir: string;
  harnesses: SkillHarnessId[];
  installed: SkillInventoryItem[];
}

export interface SkillsEnv {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Override canonical skills library directory (defaults to ~/.agents/skills). */
  skillsDir?: string;
  /** Override metadata/collections file path (defaults to ~/.config/sessionpipe/skills.json). */
  stateFile?: string;
}
