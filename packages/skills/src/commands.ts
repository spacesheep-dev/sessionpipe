// SPDX-License-Identifier: Apache-2.0
// CLI command runner for `sessionpipe skills …` and standalone `sessionpipe-skills`.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { packSkillDir } from "./archive.js";
import { type GitRunner, syncGitCollection } from "./git.js";
import { canonicalSkillsDir, detectedHarnesses, isSkillHarnessId, type LinkDeps } from "./harnesses.js";
import {
  adoptSkill,
  deleteCollection,
  discoverSkills,
  installSkillFromDir,
  linkSkill,
  listCollections,
  removeSkill,
  unlinkSkill,
  upsertCollection,
} from "./store.js";
import { SKILL_HARNESS_IDS, type SkillHarnessId, type SkillsEnv } from "./types.js";

export interface SkillsCliOptions extends SkillsEnv {
  git?: GitRunner;
  linkDeps?: LinkDeps;
}

const HELP = [
  "sessionpipe skills — manage Agent Skills across harnesses and devices",
  "",
  "Usage:",
  "  sessionpipe skills [list] [--json]",
  "  sessionpipe skills inspect <slug> [--json]",
  "  sessionpipe skills adopt <slug> [--from <harness>] [--harness <h,...>] [--collection <id>]",
  "  sessionpipe skills add <path|repo> [--slug <slug>] [--link] [--overwrite] [--ref <ref>]",
  "                                     [--subpath <dir>] [--collection <id>] [--harness <h,...>]",
  "  sessionpipe skills link <slug> [--harness <h,...>] [--force]",
  "  sessionpipe skills unlink <slug> [--harness <h,...>] [--force]",
  "  sessionpipe skills remove <slug> [--canonical] [--force]",
  "  sessionpipe skills pack <slug|path> [--out <file.tar.gz>] [--json]",
  "  sessionpipe skills collections [list|create <id> <name>|delete <id>|sync [id]] [--json]",
  "",
  `Harnesses: ${SKILL_HARNESS_IDS.join(", ")}`,
].join("\n");

function parseFlags(argv: readonly string[]): { pos: string[]; flags: Map<string, string | true> } {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  const valueFlags = new Set(["--from", "--harness", "--collection", "--slug", "--ref", "--subpath", "--out"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (valueFlags.has(a)) {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new Error(`${a} requires a value`);
      flags.set(a, next);
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      flags.set(a, true);
      continue;
    }
    pos.push(a);
  }
  return { pos, flags };
}

function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && (s[end - 1] === "/" || s[end - 1] === "\\")) end--;
  return s.slice(0, end);
}

function parseHarnesses(raw: string | true | undefined, opts?: SkillsEnv): SkillHarnessId[] {
  if (typeof raw !== "string") {
    const found = detectedHarnesses(opts);
    return found.length > 0 ? found : [...SKILL_HARNESS_IDS];
  }
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const out: SkillHarnessId[] = [];
  for (const p of parts) {
    if (!isSkillHarnessId(p)) {
      throw new Error(`unknown harness "${p}" (expected one of ${SKILL_HARNESS_IDS.join(", ")})`);
    }
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/** Run `skills` subcommands. Writes human or `--json` output via `out`. */
export function skillsMain(
  argv: readonly string[],
  out: (line: string) => void = (s) => process.stdout.write(`${s}\n`),
  opts?: SkillsCliOptions,
): void {
  const { pos, flags } = parseFlags(argv);
  const json = flags.has("--json");
  if (flags.has("-h") || flags.has("--help") || pos[0] === "help") {
    out(HELP);
    return;
  }

  const sub = pos[0] ?? "list";

  switch (sub) {
    case "list": {
      const skills = discoverSkills(opts);
      if (json) {
        out(JSON.stringify({ dir: canonicalSkillsDir(opts), skills }, null, 2));
        return;
      }
      if (skills.length === 0) {
        out(`No skills found (canonical library: ${canonicalSkillsDir(opts)})`);
        return;
      }
      for (const s of skills) {
        const badges = [
          s.source,
          s.hasScripts ? "scripts" : null,
          s.harnesses.length ? s.harnesses.join(",") : "unlinked",
          s.collections.length ? `[${s.collections.join(",")}]` : null,
        ]
          .filter(Boolean)
          .join(" · ");
        out(`${s.slug}  (${s.hash.slice(0, 8)})  ${badges}`);
      }
      return;
    }

    case "inspect": {
      const slug = pos[1];
      if (!slug) throw new Error("usage: sessionpipe skills inspect <slug>");
      const found = discoverSkills(opts).find((s) => s.slug === slug);
      if (!found) throw new Error(`skill "${slug}" not found`);
      if (json) {
        out(JSON.stringify(found, null, 2));
        return;
      }
      out(`${found.name} (${found.slug})`);
      out(`  description: ${found.description}`);
      out(`  source: ${found.source} · hash: ${found.hash}`);
      out(`  files: ${found.fileCount} (${found.totalBytes} bytes)${found.hasScripts ? " · includes scripts/" : ""}`);
      for (const l of found.links) {
        out(`  ${l.harness}: ${l.status} (${l.path})`);
      }
      return;
    }

    case "adopt": {
      const slug = pos[1];
      if (!slug) throw new Error("usage: sessionpipe skills adopt <slug>");
      const fromRaw = flags.get("--from");
      let fromHarness: SkillHarnessId | undefined;
      if (typeof fromRaw === "string") {
        if (!isSkillHarnessId(fromRaw)) throw new Error(`unknown harness "${fromRaw}"`);
        fromHarness = fromRaw;
      }
      const harnesses = flags.has("--harness") ? parseHarnesses(flags.get("--harness"), opts) : undefined;
      const collectionId =
        typeof flags.get("--collection") === "string" ? (flags.get("--collection") as string) : undefined;
      const skill = adoptSkill(slug, {
        ...opts,
        ...(fromHarness ? { fromHarness } : {}),
        ...(harnesses ? { harnesses } : {}),
        ...(collectionId ? { collectionId } : {}),
      });
      if (json) out(JSON.stringify(skill, null, 2));
      else out(`Adopted ${skill.slug} → ${skill.canonicalPath} (${skill.harnesses.join(", ")})`);
      return;
    }

    case "add": {
      const target = pos[1];
      if (!target) throw new Error("usage: sessionpipe skills add <path|repo>");
      const harnesses = flags.has("--harness") ? parseHarnesses(flags.get("--harness"), opts) : undefined;
      const collectionId =
        typeof flags.get("--collection") === "string" ? (flags.get("--collection") as string) : undefined;
      const resolvedTarget = path.resolve(target);
      const hasGitFlags = flags.has("--ref") || flags.has("--subpath");
      const isBareOrMultiGit =
        hasGitFlags ||
        trimTrailingSlashes(target).toLowerCase().endsWith(".git") ||
        (existsSync(path.join(resolvedTarget, ".git")) &&
          !existsSync(path.join(resolvedTarget, "SKILL.md")) &&
          !existsSync(path.join(resolvedTarget, "skill.md")));
      const isLocalDir = existsSync(resolvedTarget) && !isBareOrMultiGit;
      if (isLocalDir) {
        const slug = typeof flags.get("--slug") === "string" ? (flags.get("--slug") as string) : undefined;
        const skill = installSkillFromDir(target, {
          ...opts,
          ...(slug ? { slug } : {}),
          ...(harnesses ? { harnesses } : {}),
          ...(collectionId ? { collectionId } : {}),
          linkOnly: flags.has("--link"),
          overwrite: flags.has("--overwrite"),
        });
        if (json) out(JSON.stringify(skill, null, 2));
        else out(`Installed ${skill.slug} (${skill.source}) → ${skill.harnesses.join(", ") || "canonical only"}`);
        return;
      }
      const ref = typeof flags.get("--ref") === "string" ? (flags.get("--ref") as string) : undefined;
      const subpath = typeof flags.get("--subpath") === "string" ? (flags.get("--subpath") as string) : undefined;
      const res = syncGitCollection(target, {
        ...opts,
        ...(ref ? { ref } : {}),
        ...(subpath ? { subpath } : {}),
        ...(collectionId ? { collectionId } : {}),
        ...(harnesses ? { harnesses } : {}),
        ...(flags.has("--overwrite") ? { overwrite: true } : {}),
      });
      if (json) out(JSON.stringify(res, null, 2));
      else
        out(
          `Synced ${res.installed.length} skill(s) into collection "${res.collection.id}" @ ${res.commit.slice(0, 7)}`,
        );
      return;
    }

    case "link": {
      const slug = pos[1];
      if (!slug) throw new Error("usage: sessionpipe skills link <slug> [--harness <h,...>]");
      const harnesses = parseHarnesses(flags.get("--harness"), opts);
      const links = linkSkill(slug, harnesses, { ...opts, force: flags.has("--force") });
      if (json) out(JSON.stringify({ slug, links }, null, 2));
      else out(`Linked ${slug}: ${links.map((l) => `${l.harness}=${l.status}`).join(", ")}`);
      return;
    }

    case "unlink": {
      const slug = pos[1];
      if (!slug) throw new Error("usage: sessionpipe skills unlink <slug> [--harness <h,...>]");
      const harnesses = parseHarnesses(flags.get("--harness"), opts);
      const removed = unlinkSkill(slug, harnesses, { ...opts, force: flags.has("--force") });
      if (json) out(JSON.stringify({ slug, removed }, null, 2));
      else out(`Unlinked ${slug}: ${removed.join(", ") || "none"}`);
      return;
    }

    case "remove": {
      const slug = pos[1];
      if (!slug) throw new Error("usage: sessionpipe skills remove <slug> [--canonical]");
      const res = removeSkill(slug, {
        ...opts,
        removeCanonical: flags.has("--canonical"),
        force: flags.has("--force"),
      });
      if (json) out(JSON.stringify({ slug, ...res }, null, 2));
      else
        out(
          `Removed ${slug} (unlinked: ${res.unlinked.join(", ") || "none"}${res.removedCanonical ? ", canonical deleted" : ""})`,
        );
      return;
    }

    case "pack": {
      const target = pos[1];
      if (!target) throw new Error("usage: sessionpipe skills pack <slug|path> [--out <file.tar.gz>]");
      const dir = existsSync(path.resolve(target)) ? path.resolve(target) : path.join(canonicalSkillsDir(opts), target);
      const packed = packSkillDir(dir);
      const outPath = typeof flags.get("--out") === "string" ? path.resolve(flags.get("--out") as string) : null;
      if (outPath) writeFileSync(outPath, packed.bytes);
      const summary = {
        slug: packed.slug,
        hash: packed.hash,
        bundleSha256: packed.bundleSha256,
        size: packed.size,
        ...(outPath ? { out: outPath } : {}),
      };
      if (json) out(JSON.stringify(summary, null, 2));
      else
        out(
          `Packed ${packed.slug}: ${packed.size} bytes · hash ${packed.hash.slice(0, 12)}${outPath ? ` → ${outPath}` : ""}`,
        );
      return;
    }

    case "collections": {
      const action = pos[1] ?? "list";
      if (action === "list") {
        const cols = listCollections(opts);
        if (json) {
          out(JSON.stringify({ collections: cols }, null, 2));
          return;
        }
        if (cols.length === 0) {
          out("No skill collections configured.");
          return;
        }
        for (const c of cols) {
          const src = c.source.kind === "git" ? `git:${c.source.repo}` : c.source.kind;
          out(`${c.id}  "${c.name}"  (${c.skills.length} skills · ${src})`);
        }
        return;
      }
      if (action === "create") {
        const id = pos[2];
        const name = pos[3];
        if (!id || !name) throw new Error("usage: sessionpipe skills collections create <id> <name>");
        const col = upsertCollection({ id, name, source: { kind: "local" }, skills: [] }, opts);
        if (json) out(JSON.stringify(col, null, 2));
        else out(`Created collection "${col.id}" (${col.name})`);
        return;
      }
      if (action === "delete") {
        const id = pos[2];
        if (!id) throw new Error("usage: sessionpipe skills collections delete <id>");
        const deleted = deleteCollection(id, opts);
        if (!deleted) throw new Error(`collection "${id}" not found`);
        if (json) out(JSON.stringify({ deleted: id }, null, 2));
        else out(`Deleted collection "${id}"`);
        return;
      }
      if (action === "sync") {
        const filterId = pos[2];
        const cols = listCollections(opts).filter((c) => c.source.kind === "git" && (!filterId || c.id === filterId));
        if (cols.length === 0)
          throw new Error(filterId ? `git collection "${filterId}" not found` : "no git collections to sync");
        const results = cols.map((c) => {
          const src = c.source as Extract<typeof c.source, { kind: "git" }>;
          return syncGitCollection(src.repo, {
            ...opts,
            ...(src.ref ? { ref: src.ref } : {}),
            ...(src.subpath ? { subpath: src.subpath } : {}),
            collectionId: c.id,
            collectionName: c.name,
            ...(c.defaultHarnesses ? { harnesses: c.defaultHarnesses } : {}),
            ...(flags.has("--overwrite") ? { overwrite: true } : {}),
          });
        });
        if (json) out(JSON.stringify({ synced: results }, null, 2));
        else {
          for (const r of results) {
            out(`Synced "${r.collection.id}": ${r.installed.length} skill(s) @ ${r.commit.slice(0, 7)}`);
          }
        }
        return;
      }
      throw new Error(`unknown collections action "${action}"`);
    }

    default:
      throw new Error(`unknown skills subcommand "${sub}" (try --help)`);
  }
}
