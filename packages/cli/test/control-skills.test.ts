// SPDX-License-Identifier: Apache-2.0
// Remote skills management over the control channel (CONTROL.md §2 `skills`, §6 `skill`):
// every hello carries `skills` and validates against the strict schema; prompt-only bundles
// install on a day grant, bundles containing `scripts/` require a fresh passkey confirm,
// and link/unlink/adopt/remove update the local canonical library and refresh hello.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ControlCommand, SKILLS_SESSION } from "@sessionpipe/core/control";
import { validate } from "@sessionpipe/core/schema";
import { packSkillDir, packSkillFiles, skillsStateFile, upsertCollection } from "@sessionpipe/skills";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ControlDaemon, type DaemonDeps } from "../src/control/daemon.js";
import { FileProblem } from "../src/control/files.js";
import { bundleRequiresConfirm, helloSkills, runSkillCommand } from "../src/control/skills.js";
import type { ControlConfig } from "../src/control/store.js";
import { FakeReceiver } from "./helpers/receiver.js";

let tmp: string;
let rx: FakeReceiver;
let d: ControlDaemon | null = null;
let env: NodeJS.ProcessEnv;
let home: string;
let sock: string;

function writeSkillFixture(dir: string, slug: string, opts?: { withScript?: boolean }): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${slug}\ndescription: Skill ${slug}\n---\nInstructions.\n`);
  if (opts?.withScript) {
    mkdirSync(path.join(dir, "scripts"), { recursive: true });
    writeFileSync(path.join(dir, "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
  }
  return dir;
}

function config(): ControlConfig {
  return {
    name: "skills-box",
    mode: "safe",
    folders: [tmp],
    receivers: [
      {
        url: rx.url,
        control: `${rx.url}/api/sessionpipe/v1/control`,
        rpId: "localhost",
        machine: rx.machine,
        token: rx.token,
        keys: [{ ...rx.passkey.key, added_at: new Date().toISOString() }],
        paired_at: new Date().toISOString(),
      },
    ],
  };
}

async function startDaemon(skillsHome: string): Promise<ControlDaemon> {
  const deps: DaemonDeps = {
    now: Date.now,
    fetch,
    log: () => {},
    claudeDirs: () => [path.join(tmp, "claude-config")],
    claude: () => null,
    run: async () => ({ code: 0, signal: null, stdout: "", stderr: "", tooBig: false, timedOut: false }),
    sdk: null,
    env,
    fileRetryMs: [5],
    skillsEnv: { home: skillsHome, env: {} },
  };
  d = new ControlDaemon(config(), path.join(tmp, "state", "control"), sock, deps);
  await d.start();
  return d;
}

async function waitFor<T>(fn: () => T | undefined | false | null, ms = 4000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

beforeAll(async () => {
  rx = new FakeReceiver();
  await rx.start();
});
afterAll(async () => {
  await rx.stop();
});

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "sp-ctrl-skills-"));
  home = path.join(tmp, "home");
  mkdirSync(home, { recursive: true });
  sock =
    process.platform === "win32"
      ? `\\\\.\\pipe\\sp-ctrl-skills-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
      : path.join(tmp, "control.sock");
  env = {
    SESSIONPIPE_STATE: path.join(tmp, "state"),
    SESSIONPIPE_CONFIG: path.join(tmp, "config", "config.json"),
    HOME: home,
  };
  rx.acks.length = 0;
  rx.hellos.length = 0;
  rx.files.clear();
  rx.queue.clear();
  rx.fileMode = "plain";
  rx.fileFailures = 0;
});

afterEach(async () => {
  if (d) {
    await d.stop();
    d = null;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("control skills unit helpers", () => {
  it("builds helloSkills inventory and handles runSkillCommand edge errors", async () => {
    mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    writeSkillFixture(path.join(home, ".agents", "skills", "guide"), "guide", { withScript: true });
    upsertCollection({ id: "core", name: "Core", source: { kind: "local" }, skills: ["guide"] }, { home, env: {} });

    const inv = helloSkills({ home, env: {} });
    expect(inv.harnesses).toEqual(["claude-code"]);
    expect(inv.items).toHaveLength(1);
    expect(inv.items[0]).toMatchObject({
      slug: "guide",
      name: "guide",
      source: "managed",
      has_scripts: true,
      collections: ["core"],
    });

    // Unknown action falls through cleanly
    const unknownAction = await runSkillCommand(
      {
        v: 1,
        t: "sessionpipe.control",
        machine: rx.machine,
        kind: "skill",
        session: SKILLS_SESSION,
        skill_action: "bogus" as never,
        skill_slug: "guide",
        nonce: "n".repeat(22),
        iat: 1,
      },
      { via: "grant", fetchBundle: async () => new Uint8Array(), env: { home, env: {} } },
    );
    expect(unknownAction).toMatchObject({ outcome: "refused", code: "bad_fields" });

    // Unknown harness in link, adopt skill_from, and FileProblem on fetch
    const badLink = await runSkillCommand(
      {
        v: 1,
        t: "sessionpipe.control",
        machine: rx.machine,
        kind: "skill",
        session: SKILLS_SESSION,
        skill_action: "link",
        skill_slug: "guide",
        skill_harnesses: ["not-a-harness"],
        nonce: "n".repeat(22),
        iat: 1,
      },
      { via: "grant", fetchBundle: async () => new Uint8Array(), env: { home, env: {} } },
    );
    expect(badLink).toMatchObject({ outcome: "refused", code: "skill" });

    const badAdopt = await runSkillCommand(
      {
        v: 1,
        t: "sessionpipe.control",
        machine: rx.machine,
        kind: "skill",
        session: SKILLS_SESSION,
        skill_action: "adopt",
        skill_slug: "guide",
        skill_from: "not-a-harness",
        nonce: "n".repeat(22),
        iat: 1,
      },
      { via: "grant", fetchBundle: async () => new Uint8Array(), env: { home, env: {} } },
    );
    expect(badAdopt).toMatchObject({ outcome: "refused", code: "skill" });

    const fileErr = await runSkillCommand(
      {
        v: 1,
        t: "sessionpipe.control",
        machine: rx.machine,
        kind: "skill",
        session: SKILLS_SESSION,
        skill_action: "install",
        skill_slug: "guide",
        files: [{ name: "guide.tar.gz", type: "application/gzip", size: 10, sha256: "A".repeat(43) }],
        nonce: "n".repeat(22),
        iat: 1,
      } as ControlCommand,
      {
        via: "grant",
        fetchBundle: async () => {
          throw new FileProblem("404 missing");
        },
        env: { home, env: {} },
      },
    );
    expect(fileErr).toEqual({ outcome: "failed", code: "file", detail: "404 missing" });
  });

  it("filters invalid slugs/collections, truncates unicode names safely, and survives discovery errors", () => {
    mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    // Invalid slug in harness folder must be omitted from hello.skills
    writeSkillFixture(path.join(home, ".claude", "skills", "MyInvalidSlug"), "MyInvalidSlug");
    // Valid slug with >128 surrogate-pair chars and an empty-name skill
    const emojiDir = path.join(home, ".agents", "skills", "emoji-skill");
    mkdirSync(emojiDir, { recursive: true });
    writeFileSync(path.join(emojiDir, "SKILL.md"), `---\nname: ${"🚀".repeat(140)}\ndescription: Emoji\n---\nHi\n`);
    const blankDir = path.join(home, ".agents", "skills", "blank-name");
    mkdirSync(blankDir, { recursive: true });
    writeFileSync(path.join(blankDir, "SKILL.md"), `---\nname: "   "\ndescription: Blank\n---\nHi\n`);
    // Simulate a hand-edited skills.json with an invalid collection id
    const statePath = skillsStateFile({ home, env: {} });
    mkdirSync(path.dirname(statePath), { recursive: true });
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        collections: [{ id: "Bad Collection!", name: "Bad", source: { kind: "local" }, skills: ["emoji-skill"] }],
        skills: {},
      }),
    );

    const inv = helloSkills({ home, env: {} });
    expect(inv.items.map((i) => i.slug)).toEqual(["blank-name", "emoji-skill"]);
    expect(inv.items[0]!.name).toBe("blank-name");
    expect(Array.from(inv.items[1]!.name)).toHaveLength(128);
    expect(inv.items[1]!.collections).toBeUndefined();

    // Non-dir skillsDir and unexpected discovery errors never throw
    const notADir = path.join(tmp, "not-a-dir");
    writeFileSync(notADir, "file");
    expect(helloSkills({ home, env: {}, skillsDir: notADir })).toEqual({ items: [], harnesses: ["claude-code"] });
    expect(
      helloSkills({
        home,
        env: {},
        get skillsDir(): string {
          throw new Error("unexpected discovery error");
        },
      }),
    ).toEqual({ items: [], harnesses: ["claude-code"] });
  });

  it("gates executable or non-prompt bundle files behind passkey confirm and pre-checks unmanaged conflicts", async () => {
    expect(
      bundleRequiresConfirm([
        { path: "SKILL.md", executable: false },
        { path: "references/guide.md", executable: false },
        { path: "assets/diagram.svg", executable: false },
      ]),
    ).toBe(false);
    expect(bundleRequiresConfirm([{ path: "SKILL.md" }, { path: "Scripts/Run.sh" }])).toBe(true);
    expect(bundleRequiresConfirm([{ path: "SKILL.md" }, { path: "run.sh" }])).toBe(true);
    expect(bundleRequiresConfirm([{ path: "SKILL.md" }, { path: "references/doc.md", executable: true }])).toBe(true);

    // Unmanaged skill in ~/.claude/skills/foo blocks non-overwrite install BEFORE writing canonical ~/.agents/skills/foo
    mkdirSync(path.join(home, ".codex", "skills"), { recursive: true });
    writeSkillFixture(path.join(home, ".claude", "skills", "foo"), "foo");
    const packedBytes = packSkillFiles([
      { path: "SKILL.md", bytes: new TextEncoder().encode("---\nname: foo\ndescription: x\n---\n") },
    ]);
    const res = await runSkillCommand(
      {
        v: 1,
        t: "sessionpipe.control",
        machine: rx.machine,
        kind: "skill",
        session: SKILLS_SESSION,
        skill_action: "install",
        skill_slug: "foo",
        skill_harnesses: ["codex", "claude-code"],
        files: [{ name: "foo.tar.gz", type: "application/gzip", size: packedBytes.length, sha256: "A".repeat(43) }],
        nonce: "n".repeat(22),
        iat: 1,
      } as ControlCommand,
      { via: "grant", fetchBundle: async () => packedBytes, env: { home, env: {} } },
    );
    expect(res).toMatchObject({ outcome: "refused", code: "skill" });
    expect(existsSync(path.join(home, ".agents", "skills", "foo"))).toBe(false);

    // Unmanaged skill in a native-reading harness (~/.codex/skills/codex-conflict) also blocks BEFORE writing canonical
    writeSkillFixture(path.join(home, ".codex", "skills", "codex-conflict"), "codex-conflict");
    const codexRes = await runSkillCommand(
      {
        v: 1,
        t: "sessionpipe.control",
        machine: rx.machine,
        kind: "skill",
        session: SKILLS_SESSION,
        skill_action: "install",
        skill_slug: "codex-conflict",
        skill_harnesses: ["codex"],
        files: [{ name: "foo.tar.gz", type: "application/gzip", size: packedBytes.length, sha256: "A".repeat(43) }],
        nonce: "n".repeat(22),
        iat: 1,
      } as ControlCommand,
      { via: "grant", fetchBundle: async () => packedBytes, env: { home, env: {} } },
    );
    expect(codexRes).toMatchObject({ outcome: "refused", code: "skill" });
    expect(existsSync(path.join(home, ".agents", "skills", "codex-conflict"))).toBe(false);

    // An existing canonical symlink passes pre-flight cleanly (then installSkillBundle refuses only because canonical exists)
    rmSync(path.join(home, ".claude", "skills", "foo"), { recursive: true, force: true });
    const first = await runSkillCommand(
      {
        v: 1,
        t: "sessionpipe.control",
        machine: rx.machine,
        kind: "skill",
        session: SKILLS_SESSION,
        skill_action: "install",
        skill_slug: "foo",
        skill_harnesses: ["claude-code"],
        files: [{ name: "foo.tar.gz", type: "application/gzip", size: packedBytes.length, sha256: "A".repeat(43) }],
        nonce: "n".repeat(22),
        iat: 1,
      } as ControlCommand,
      { via: "grant", fetchBundle: async () => packedBytes, env: { home, env: {} } },
    );
    expect(first).toMatchObject({ outcome: "delivered" });
    const second = await runSkillCommand(
      {
        v: 1,
        t: "sessionpipe.control",
        machine: rx.machine,
        kind: "skill",
        session: SKILLS_SESSION,
        skill_action: "install",
        skill_slug: "foo",
        skill_harnesses: ["claude-code"],
        files: [{ name: "foo.tar.gz", type: "application/gzip", size: packedBytes.length, sha256: "A".repeat(43) }],
        nonce: "n".repeat(22),
        iat: 1,
      } as ControlCommand,
      { via: "grant", fetchBundle: async () => packedBytes, env: { home, env: {} } },
    );
    expect(second).toMatchObject({ outcome: "refused", code: "skill" });
  });
});

describe("control daemon skills integration", () => {
  it("reports hello.skills, enforces passkey confirm for scripts, and runs install/link/unlink/adopt/remove", async () => {
    mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    mkdirSync(path.join(home, ".gemini", "skills"), { recursive: true });

    await startDaemon(home);
    const firstHello = await waitFor(() => rx.hellos[0]);
    expect(validate("control-hello", firstHello)).toEqual([]);
    expect(firstHello.skills).toEqual({ items: [], harnesses: ["claude-code", "gemini-cli"] });

    const sendSkill = async (fields: Record<string, unknown>, confirm = false) => {
      const q = await rx.send({ kind: "skill", session: SKILLS_SESSION, text: undefined, ...fields }, { confirm });
      return waitFor(() => rx.acks.find((a) => a.id === q.id && a.outcome !== "taken"));
    };

    // 1. Prompt-only skill installs cleanly on a normal day grant
    const promptDir = writeSkillFixture(path.join(tmp, "src", "notes"), "notes");
    const promptPacked = packSkillDir(promptDir, "notes");
    const promptFile = await rx.upload("notes.tar.gz", "application/gzip", promptPacked.bytes);

    const hellosBefore = rx.hellos.length;
    const installPrompt = await sendSkill({
      skill_action: "install",
      skill_slug: "notes",
      files: [promptFile],
      skill_harnesses: ["claude-code"],
      skill_hash: promptPacked.hash,
    });
    expect(installPrompt).toMatchObject({ outcome: "delivered" });
    expect(existsSync(path.join(home, ".agents", "skills", "notes", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(home, ".claude", "skills", "notes"))).toBe(true);

    // Daemon sent a refreshed hello right after install
    const refreshedHello = await waitFor(() => rx.hellos[hellosBefore]);
    expect(validate("control-hello", refreshedHello)).toEqual([]);
    expect((refreshedHello.skills as { items: { slug: string }[] }).items.map((i) => i.slug)).toEqual(["notes"]);

    // 2. Skill with scripts/ is REFUSED on a day grant, and nothing is written
    const scriptDir = writeSkillFixture(path.join(tmp, "src", "runner"), "runner", { withScript: true });
    const scriptPacked = packSkillDir(scriptDir, "runner");
    const scriptFile = await rx.upload("runner.tar.gz", "application/gzip", scriptPacked.bytes);

    const refusedScript = await sendSkill(
      {
        skill_action: "install",
        skill_slug: "runner",
        files: [scriptFile],
      },
      false,
    );
    expect(refusedScript).toMatchObject({ outcome: "refused", code: "confirm_required" });
    expect(existsSync(path.join(home, ".agents", "skills", "runner"))).toBe(false);

    // 3. Same scripts/ skill succeeds when signed with a fresh passkey confirm
    const confirmedScript = await sendSkill(
      {
        skill_action: "install",
        skill_slug: "runner",
        files: [scriptFile],
      },
      true,
    );
    expect(confirmedScript).toMatchObject({ outcome: "delivered" });
    expect(existsSync(path.join(home, ".agents", "skills", "runner", "scripts", "run.sh"))).toBe(true);

    // 4. Overwrite existing skill with confirm
    const overwriteRes = await sendSkill(
      {
        skill_action: "install",
        skill_slug: "runner",
        files: [scriptFile],
        skill_overwrite: true,
      },
      true,
    );
    expect(overwriteRes).toMatchObject({ outcome: "delivered" });

    // 5. Missing bundle file fails cleanly with code "file"
    const missingRes = await sendSkill({
      skill_action: "install",
      skill_slug: "missing-skill",
      files: [{ name: "missing.tar.gz", type: "application/gzip", size: 64, sha256: "B".repeat(43) }],
    });
    expect(missingRes).toMatchObject({ outcome: "failed", code: "file" });

    // 6. Link (default & overwrite) and unlink across harnesses
    const linkPlain = await sendSkill({
      skill_action: "link",
      skill_slug: "notes",
      skill_harnesses: ["gemini-cli"],
    });
    expect(linkPlain).toMatchObject({ outcome: "delivered" });
    expect(existsSync(path.join(home, ".gemini", "skills", "notes"))).toBe(true);

    const linkRes = await sendSkill({
      skill_action: "link",
      skill_slug: "notes",
      skill_harnesses: ["gemini-cli"],
      skill_overwrite: true,
    });
    expect(linkRes).toMatchObject({ outcome: "delivered" });

    const unlinkRes = await sendSkill({
      skill_action: "unlink",
      skill_slug: "notes",
      skill_harnesses: ["gemini-cli"],
    });
    expect(unlinkRes).toMatchObject({ outcome: "delivered" });
    expect(existsSync(path.join(home, ".gemini", "skills", "notes"))).toBe(false);

    const unlinkAgain = await sendSkill({
      skill_action: "unlink",
      skill_slug: "notes",
      skill_harnesses: ["gemini-cli"],
    });
    expect(unlinkAgain).toMatchObject({ outcome: "delivered", detail: "unlinked notes: none" });

    // 7. Adopt a harness-local skill
    writeSkillFixture(path.join(home, ".claude", "skills", "local-one"), "local-one");
    const adoptRes = await sendSkill({
      skill_action: "adopt",
      skill_slug: "local-one",
      skill_from: "claude-code",
      skill_harnesses: ["claude-code", "gemini-cli"],
    });
    expect(adoptRes).toMatchObject({ outcome: "delivered" });
    expect(existsSync(path.join(home, ".agents", "skills", "local-one", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(home, ".gemini", "skills", "local-one"))).toBe(true);

    // Adopt with default fromHarness/harnesses
    writeSkillFixture(path.join(home, ".claude", "skills", "local-two"), "local-two");
    const adoptDefault = await sendSkill({
      skill_action: "adopt",
      skill_slug: "local-two",
    });
    expect(adoptDefault).toMatchObject({ outcome: "delivered" });

    // 8. Remove (unlink only, then delete canonical)
    const removeLinks = await sendSkill({
      skill_action: "remove",
      skill_slug: "notes",
    });
    expect(removeLinks).toMatchObject({ outcome: "delivered", detail: "removed notes" });
    expect(existsSync(path.join(home, ".agents", "skills", "notes"))).toBe(true);

    const removeAll = await sendSkill({
      skill_action: "remove",
      skill_slug: "notes",
      skill_remove_canonical: true,
    });
    expect(removeAll).toMatchObject({ outcome: "delivered", detail: "removed notes (canonical deleted)" });
    expect(existsSync(path.join(home, ".agents", "skills", "notes"))).toBe(false);

    // 9. Refused skill error through daemon (nonexistent link target) refreshes hello cleanly
    const refusedLink = await sendSkill({
      skill_action: "link",
      skill_slug: "does-not-exist",
      skill_harnesses: ["claude-code"],
    });
    expect(refusedLink).toMatchObject({ outcome: "refused", code: "skill" });
  });
});
