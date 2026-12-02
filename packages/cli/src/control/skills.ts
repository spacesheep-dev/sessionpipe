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

/** Build the compact `hello.skills` inventory (CONTROL.md §2 `skills`). Never carries local paths. */
export function helloSkills(env?: SkillsEnv): HelloSkills {
  const skills = discoverSkills(env);
  return {
    items: skills.slice(0, HELLO_SKILLS_MAX).map((s) => ({
      slug: s.slug,
      name: s.name.slice(0, 128),
      hash: s.hash,
      harnesses: s.harnesses,
      source: s.source,
      ...(s.hasScripts ? { has_scripts: true } : {}),
      ...(s.collections.length ? { collections: s.collections.slice(0, HELLO_COLLECTIONS_MAX) } : {}),
    })),
    harnesses: detectedHarnesses(env),
  };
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
 *  Installing any skill bundle that contains `scripts/` requires an explicit passkey
 *  `confirm` (never a day grant), checked against the unpacked bundle before touching disk. */
export async function runSkillCommand(cmd: ControlCommand, ctx: SkillRunContext): Promise<SkillOutcome> {
  const slug = cmd.skill_slug as string;
  try {
    switch (cmd.skill_action) {
      case "install": {
        const file = (cmd.files as ControlFile[])[0] as ControlFile;
        const bytes = await ctx.fetchBundle(file);
        const unpacked = unpackSkillBundle(bytes, cmd.skill_hash);
        const hasScripts = unpacked.files.some((f) => f.path.startsWith("scripts/"));
        if (hasScripts && ctx.via !== "confirm") {
          return {
            outcome: "refused",
            code: "confirm_required",
            detail: "installing a skill with scripts/ needs a fresh confirm, not a day grant",
          };
        }
        const harnesses = cmd.skill_harnesses ? toSkillHarnesses(cmd.skill_harnesses) : undefined;
        const installed = installSkillBundle(slug, bytes, {
          ...ctx.env,
          ...(harnesses ? { harnesses } : {}),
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
