// SPDX-License-Identifier: Apache-2.0
// Remote skills management for the control daemon (spec/CONTROL.md §2 `skills`, §6 `skill`):
// reports the machine's skills inventory in `hello` and executes signed `skill` commands
// against the local canonical library (`~/.agents/skills`) and installed harnesses.
import type { ControlCommand, ControlFile } from "@sessionpipe/core/control";
import {
  adoptSkill,
  detectedHarnesses,
  discoverSkills,
  installSkillBundle,
  isSkillHarnessId,
  isValidSlug,
  linkSkill,
  removeSkill,
  type SkillHarnessId,
  type SkillsEnv,
  unlinkSkill,
  unpackSkillBundle,
} from "@sessionpipe/skills";
import { FileProblem } from "./files.js";

const HELLO_SKILLS_MAX = 200;
const HELLO_COLLECTIONS_MAX = 20;
const HELLO_NAME_MAX_CHARS = 128;

export interface HelloSkillItem {
  slug: string;
  name: string;
  hash: string;
  harnesses: SkillHarnessId[];
  source: "managed" | "symlink" | "discovered" | "claude-synced";
  has_scripts?: boolean;
  collections?: string[];
}

export interface HelloSkills {
  items: HelloSkillItem[];
  harnesses: SkillHarnessId[];
}

export type SkillOutcome =
  | { outcome: "delivered"; detail: string }
  | { outcome: "refused" | "failed"; code: string; detail: string };

/** Truncate a skill display name by Unicode code points so surrogate pairs are never split. */
function safeHelloName(name: string, fallbackSlug: string): string {
  const trimmed = Array.from(name.trim()).slice(0, HELLO_NAME_MAX_CHARS).join("").trim();
  return trimmed || fallbackSlug;
}

/** Build the compact `hello.skills` inventory (CONTROL.md §2 `skills`). Never carries local paths
 *  and never throws if local skill folders contain unreadable entries. */
export function helloSkills(env?: SkillsEnv): HelloSkills {
  const harnesses = detectedHarnesses(env);
  try {
    const items = discoverSkills(env)
      .filter((s) => isValidSlug(s.slug))
      .slice(0, HELLO_SKILLS_MAX)
      .map((s) => {
        const collections = s.collections.filter((c) => isValidSlug(c)).slice(0, HELLO_COLLECTIONS_MAX);
        return {
          slug: s.slug,
          name: safeHelloName(s.name, s.slug),
          hash: s.hash,
          harnesses: s.harnesses,
          source: s.source,
          ...(s.hasScripts ? { has_scripts: true } : {}),
          ...(collections.length ? { collections } : {}),
        };
      });
    return { items, harnesses };
  } catch {
    return { items: [], harnesses };
  }
}

/** Returns true when a bundle carries runnable or non-prompt files (any executable bit, or any
 *  path outside `SKILL.md`, `references/`, and `assets/`, matched case-insensitively). */
export function bundleRequiresConfirm(files: readonly { path: string; executable?: boolean }[]): boolean {
  for (const f of files) {
    if (f.executable) return true;
    const lower = f.path.toLowerCase();
    if (lower === "skill.md" || lower.startsWith("references/") || lower.startsWith("assets/")) continue;
    return true;
  }
  return false;
}

function toSkillHarnesses(ids: readonly string[]): SkillHarnessId[] {
  const out: SkillHarnessId[] = [];
  for (const id of ids) {
    if (!isSkillHarnessId(id)) throw new Error(`unknown skill harness "${id}"`);
    out.push(id);
  }
  return out;
}

export interface SkillRunContext {
  via: "grant" | "confirm";
  fetchBundle: (file: ControlFile) => Promise<Uint8Array>;
  env?: SkillsEnv | undefined;
}

/** Run one verified `skill` control command (CONTROL.md §6 `skill`).
 *  Installing any skill bundle that contains executable or non-prompt files requires an explicit
 *  passkey `confirm` (never a day grant), checked against the unpacked bundle before touching disk. */
export async function runSkillCommand(cmd: ControlCommand, ctx: SkillRunContext): Promise<SkillOutcome> {
  const slug = cmd.skill_slug as string;
  try {
    switch (cmd.skill_action) {
      case "install": {
        const file = (cmd.files as ControlFile[])[0] as ControlFile;
        const bytes = await ctx.fetchBundle(file);
        const unpacked = unpackSkillBundle(bytes, cmd.skill_hash);
        if (bundleRequiresConfirm(unpacked.files) && ctx.via !== "confirm") {
          return {
            outcome: "refused",
            code: "confirm_required",
            detail: "installing a skill with scripts or runnable files needs a fresh confirm, not a day grant",
          };
        }
        const harnesses = cmd.skill_harnesses ? toSkillHarnesses(cmd.skill_harnesses) : detectedHarnesses(ctx.env);
        const installed = installSkillBundle(slug, bytes, {
          ...ctx.env,
          harnesses,
          ...(cmd.skill_hash ? { expectedHash: cmd.skill_hash } : {}),
          ...(cmd.skill_overwrite ? { overwrite: true } : {}),
        });
        return { outcome: "delivered", detail: `installed ${installed.slug} (${installed.hash.slice(0, 8)})` };
      }
      case "link": {
        const harnesses = toSkillHarnesses(cmd.skill_harnesses as string[]);
        linkSkill(slug, harnesses, { ...ctx.env, ...(cmd.skill_overwrite ? { force: true } : {}) });
        return { outcome: "delivered", detail: `linked ${slug} → ${harnesses.join(", ")}` };
      }
      case "unlink": {
        const harnesses = toSkillHarnesses(cmd.skill_harnesses as string[]);
        const removed = unlinkSkill(slug, harnesses, ctx.env);
        return {
          outcome: "delivered",
          detail: `unlinked ${slug}: ${removed.length ? removed.join(", ") : "none"}`,
        };
      }
      case "adopt": {
        let fromHarness: SkillHarnessId | undefined;
        if (cmd.skill_from !== undefined) {
          if (!isSkillHarnessId(cmd.skill_from)) throw new Error(`unknown skill harness "${cmd.skill_from}"`);
          fromHarness = cmd.skill_from;
        }
        const harnesses = cmd.skill_harnesses ? toSkillHarnesses(cmd.skill_harnesses) : undefined;
        const adopted = adoptSkill(slug, {
          ...ctx.env,
          ...(fromHarness ? { fromHarness } : {}),
          ...(harnesses ? { harnesses } : {}),
        });
        return { outcome: "delivered", detail: `adopted ${adopted.slug} (${adopted.hash.slice(0, 8)})` };
      }
      case "remove": {
        const removed = removeSkill(slug, {
          ...ctx.env,
          ...(cmd.skill_remove_canonical ? { removeCanonical: true } : {}),
        });
        return {
          outcome: "delivered",
          detail: `removed ${slug}${removed.removedCanonical ? " (canonical deleted)" : ""}`,
        };
      }
    }
  } catch (e) {
    if (e instanceof FileProblem) return { outcome: "failed", code: "file", detail: e.message };
    return { outcome: "refused", code: "skill", detail: (e as Error).message };
  }
  return { outcome: "refused", code: "bad_fields", detail: `unknown skill action ${String(cmd.skill_action)}` };
}
