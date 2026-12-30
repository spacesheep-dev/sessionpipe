// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hashSkillFiles,
  isSafeRelPath,
  isValidSlug,
  parseFrontmatter,
  readSkillDir,
  sha256Hex,
} from "../src/format.js";
import { SKILL_LIMITS } from "../src/types.js";

const tmps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sp-skills-fmt-"));
  tmps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("slug and path validation", () => {
  it("validates slugs", () => {
    expect(isValidSlug("ux-writing")).toBe(true);
    expect(isValidSlug("a")).toBe(true);
    expect(isValidSlug("skill_1.2")).toBe(true);
    expect(isValidSlug("")).toBe(false);
    expect(isValidSlug("-bad")).toBe(false);
    expect(isValidSlug("BadCase")).toBe(false);
    expect(isValidSlug("a..b")).toBe(false);
    expect(isValidSlug("node_modules")).toBe(false);
    expect(isValidSlug("__macosx")).toBe(false);
  });

  it("validates safe relative POSIX paths", () => {
    expect(isSafeRelPath("SKILL.md")).toBe(true);
    expect(isSafeRelPath("scripts/run.sh")).toBe(true);
    expect(isSafeRelPath("")).toBe(false);
    expect(isSafeRelPath("/etc/passwd")).toBe(false);
    expect(isSafeRelPath("dir/")).toBe(false);
    expect(isSafeRelPath("a\\b")).toBe(false);
    expect(isSafeRelPath("a/../b")).toBe(false);
    expect(isSafeRelPath("./a")).toBe(false);
    expect(isSafeRelPath("a//b")).toBe(false);
    expect(isSafeRelPath("a\x00b")).toBe(false);
    expect(isSafeRelPath("a\x7fb")).toBe(false);
    expect(isSafeRelPath("SKILL.md:hidden")).toBe(false);
    expect(isSafeRelPath("dir/file:$DATA")).toBe(false);
    expect(isSafeRelPath("a".repeat(SKILL_LIMITS.pathBytes + 1))).toBe(false);
  });
});

describe("parseFrontmatter", () => {
  it("parses quoted scalars, folded/literal blocks, comments, and metadata", () => {
    const md = [
      "---",
      "# comment line",
      "",
      'name: "my-skill\\nline\\t\\r\\"\\\\"',
      "description: >",
      "  First line of",
      "",
      "  folded description.",
      "license: 'Apache''s 2.0'",
      "compatibility: |",
      "  Node 20+",
      "  macOS",
      "allowed-tools: Read, Bash",
      "metadata:",
      "  author: team",
      "  ignored non-kv line",
      "  version: 1.0",
      "not a valid mapping",
      "---",
      "# Body heading",
      "Instructions here.",
    ].join("\r\n");

    const parsed = parseFrontmatter(md);
    expect(parsed.fields.name).toBe('my-skill\nline\t\r"\\');
    expect(parsed.fields.description).toBe("First line of folded description.");
    expect(parsed.fields.license).toBe("Apache's 2.0");
    expect(parsed.fields.compatibility).toBe("Node 20+\nmacOS");
    expect(parsed.fields["allowed-tools"]).toBe("Read, Bash");
    expect(parsed.metadata).toEqual({ author: "team", version: "1.0" });
    expect(parsed.body).toBe("# Body heading\nInstructions here.");
    expect(parsed.problems).toEqual(["frontmatter line 18 is not a key: value mapping"]);
  });

  it("reports missing opening or closing frontmatter fences", () => {
    expect(parseFrontmatter("# No frontmatter").problems).toEqual(["SKILL.md is missing YAML frontmatter (---)"]);
    expect(parseFrontmatter("---\nname: x\n").problems).toEqual(["SKILL.md frontmatter is not closed with ---"]);
  });

  it("handles literal block reaching the closing fence and rejects invalid/indented keys in linear time", () => {
    const parsed = parseFrontmatter("---\nname: x\ndescription: |-\n  hello\n---\nbody");
    expect(parsed.fields.description).toBe("hello");
    expect(parsed.problems).toEqual([]);

    const badKeys = parseFrontmatter(
      `---\nname: ok\ndescription: ok\n  indented: val\nbad key: val\n${"a".repeat(20_000)} ${" ".repeat(20_000)}\n---\n`,
    );
    expect(badKeys.problems).toHaveLength(3);
  });

  it("folds plain and quoted scalars continued on indented lines, as YAML does", () => {
    const parsed = parseFrontmatter(
      [
        "---",
        "name: a plain",
        "  name over",
        "",
        "",
        "  three lines",
        "description: \"Quoted: it's",
        "    # not a comment",
        "",
        '  over lines \\"x\\"" # trailing comment',
        "license: 'single",
        "  it''s'",
        "compatibility:",
        "  starts on the next line",
        "  and goes on",
        "  # a comment ends it",
        "---",
      ].join("\n"),
    );
    expect(parsed.fields).toEqual({
      name: "a plain name over\n\nthree lines",
      description: 'Quoted: it\'s # not a comment\nover lines "x"',
      license: "single it's",
      compatibility: "starts on the next line and goes on",
    });
    expect(parsed.problems).toEqual([]);
  });

  it("reads block lists, indented or at the key's column, as items joined with commas", () => {
    const parsed = parseFrontmatter(
      [
        "---",
        "name: x",
        "allowed-tools:",
        "  - Read",
        "  -",
        "",
        '  - "Bash(git:*)"',
        "compatibility:",
        "- 'Node 20'",
        "# comment",
        "- macOS",
        "license:",
        "description: d",
        "---",
      ].join("\n"),
    );
    expect(parsed.fields["allowed-tools"]).toBe("Read, Bash(git:*)");
    expect(parsed.fields.compatibility).toBe("Node 20, macOS");
    expect(parsed.fields.license).toBe("");
    expect(parsed.fields.description).toBe("d");
    expect(parsed.problems).toEqual([]);
  });

  it("reads a value on the lines after a comment that follows its key", () => {
    const parsed = parseFrontmatter(
      [
        "---",
        "name: # the name",
        "  x",
        "allowed-tools: # what it needs",
        "  - Read",
        "  - Bash",
        "compatibility:",
        "  # comment before the first item",
        "  - Node 20",
        "license: # none yet",
        "description: d",
        "metadata: # extra",
        "  owner: docs",
        "---",
      ].join("\n"),
    );
    expect(parsed.fields).toEqual({
      name: "x",
      "allowed-tools": "Read, Bash",
      compatibility: "Node 20",
      license: "",
      description: "d",
    });
    expect(parsed.metadata).toEqual({ owner: "docs" });
    expect(parsed.problems).toEqual([]);
  });

  it("reads block scalars whatever their header carries, and folds nothing into an invalid one", () => {
    for (const header of ["|", "|-", "|+", "|2", "|2+", "|+2", "| # note", "|2- # note"]) {
      const parsed = parseFrontmatter(`---\nname: x\ndescription: ${header}\n  First line\n    second\n---\n`);
      expect(parsed.fields.description, header).toBe("First line\n  second");
      expect(parsed.problems, header).toEqual([]);
    }
    for (const header of [">", ">+", ">2", "> # note"]) {
      const parsed = parseFrontmatter(`---\nname: x\ndescription: ${header}\n  First line\n  second\n---\n`);
      expect(parsed.fields.description, header).toBe("First line second");
      expect(parsed.problems, header).toEqual([]);
    }
    expect(parseFrontmatter("---\ndescription: |2\n    indented\n---\n").fields.description).toBe("  indented");
    for (const header of ["|x", ">0", "|2 3"]) {
      const parsed = parseFrontmatter(`---\nname: x\ndescription: ${header}\n  First line\n---\n`);
      expect(parsed.fields.description, header).toBe(header);
      expect(parsed.problems, header).toEqual(["frontmatter line 4 is not a key: value mapping"]);
    }
  });

  it("reads a quoted value on the next line even when it contains a colon", () => {
    const read = (...value: string[]) => {
      const parsed = parseFrontmatter(["---", "description:", ...value, "---"].join("\n"));
      return [parsed.fields.description, parsed.problems.length];
    };
    expect(read('  "Use when: the user asks for a review"')).toEqual(["Use when: the user asks for a review", 0]);
    expect(read("  'Use when: it''s", "  late'")).toEqual(["Use when: it's late", 0]);
    expect(read('  "quoted key": value')).toEqual(["", 1]);
    expect(read("  'quoted key' :")).toEqual(["", 1]);
    expect(read("  |", "  text")).toEqual(["", 2]);
  });

  it("does not fold lines into a plain value that a comment has ended", () => {
    const parsed = parseFrontmatter("---\nname: x # note\n  more\ndescription: a\n  b # note\n  c\n---\n");
    expect(parsed.fields).toEqual({ name: "x # note", description: "a b # note" });
    expect(parsed.problems).toEqual([
      "frontmatter line 3 is not a key: value mapping",
      "frontmatter line 6 is not a key: value mapping",
    ]);
  });

  it("still reports lines YAML cannot read as part of a value", () => {
    const parsed = parseFrontmatter(
      [
        "---",
        'name: "never closed',
        "  still open",
        "description:",
        "  nested: mapping",
        "license: 'closed",
        "  later'",
        "  stray",
        "compatibility:",
        "",
        'version: "ends early',
        '  here" then more',
        "---",
      ].join("\n"),
    );
    expect(parsed.fields.name).toBe('"never closed');
    expect(parsed.fields.description).toBe("");
    expect(parsed.fields.license).toBe("closed later");
    expect(parsed.fields.compatibility).toBe("");
    expect(parsed.fields.version).toBe('"ends early');
    expect(parsed.problems).toEqual([
      "frontmatter line 3 is not a key: value mapping",
      "frontmatter line 5 is not a key: value mapping",
      "frontmatter line 8 is not a key: value mapping",
      "frontmatter line 12 is not a key: value mapping",
    ]);
  });
});

describe("hashSkillFiles and readSkillDir", () => {
  it("computes deterministic hashes independent of input order and sensitive to exec bit", () => {
    const a = { path: "SKILL.md", size: 1, sha256: sha256Hex("a"), executable: false };
    const b = { path: "scripts/go.sh", size: 1, sha256: sha256Hex("b"), executable: true };
    const c = { path: "scripts/go.sh", size: 1, sha256: sha256Hex("b"), executable: false };
    expect(hashSkillFiles([a, b])).toBe(hashSkillFiles([b, a]));
    expect(hashSkillFiles([a, a])).toBe(hashSkillFiles([a, a]));
    expect(hashSkillFiles([a, b])).not.toBe(hashSkillFiles([a, c]));
  });

  it("scans a full skill directory with scripts, references, assets, spacesheep.yaml, and internal symlinks", () => {
    const root = makeTmp();
    const skillDir = path.join(root, "design-kit");
    mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    mkdirSync(path.join(skillDir, "references"), { recursive: true });
    mkdirSync(path.join(skillDir, "assets"), { recursive: true });
    mkdirSync(path.join(skillDir, ".git"), { recursive: true });
    mkdirSync(path.join(skillDir, "sub"), { recursive: true });

    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: design-kit\ndescription: Design guidelines\nlicense: MIT\ncompatibility: All\nallowed-tools: Read\nmetadata:\n  tier: core\n---\nUse it.\n",
    );
    const scriptPath = path.join(skillDir, "scripts", "check.sh");
    writeFileSync(scriptPath, "#!/bin/sh\necho ok\n");
    chmodSync(scriptPath, 0o755);
    writeFileSync(path.join(skillDir, "references", "guide.md"), "# Guide\n");
    writeFileSync(path.join(skillDir, "assets", "logo.txt"), "logo");
    writeFileSync(path.join(skillDir, "spacesheep.yaml"), "title: Design\n");
    writeFileSync(path.join(skillDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(skillDir, ".DS_Store"), "junk");
    writeFileSync(path.join(skillDir, "sub", "note.txt"), "hello");
    if (process.platform !== "win32") {
      symlinkSync(path.join(skillDir, "sub", "note.txt"), path.join(skillDir, "link-file.txt"));
    }
    symlinkSync(
      path.join(skillDir, "sub"),
      path.join(skillDir, "link-dir"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const res = readSkillDir(skillDir);
    expect(res.problems).toEqual([]);
    expect(res.meta).not.toBeNull();
    expect(res.meta?.slug).toBe("design-kit");
    expect(res.meta?.hasScripts).toBe(true);
    expect(res.meta?.hasReferences).toBe(true);
    expect(res.meta?.hasAssets).toBe(true);
    expect(res.meta?.hasSpacesheepYaml).toBe(true);
    expect(res.meta?.license).toBe("MIT");
    expect(res.meta?.compatibility).toBe("All");
    expect(res.meta?.allowedTools).toBe("Read");
    expect(res.meta?.metadata).toEqual({ tier: "core" });
    if (process.platform !== "win32") {
      expect(res.files.some((f) => f.path === "link-file.txt")).toBe(true);
    }
    expect(res.files.some((f) => f.path === "link-dir/note.txt")).toBe(true);
    expect(res.files.some((f) => f.path.includes(".git"))).toBe(false);
  });

  it("supports lowercase skill.md and reports missing/invalid directories, slugs, and fields", () => {
    const root = makeTmp();
    const fileAsDir = path.join(root, "not-a-dir");
    writeFileSync(fileAsDir, "hi");
    expect(readSkillDir(fileAsDir).problems).toContain("skill path is not a directory");
    expect(readSkillDir(path.join(root, "missing")).problems).toContain("skill directory cannot be read");

    const emptyDir = path.join(root, "BadSlug");
    mkdirSync(emptyDir);
    expect(readSkillDir(emptyDir).problems).toEqual(['invalid skill slug "BadSlug"', "missing SKILL.md"]);

    const lowerDir = path.join(root, "lower-skill");
    mkdirSync(lowerDir);
    writeFileSync(
      path.join(lowerDir, "skill.md"),
      `---\nname: ${"x".repeat(SKILL_LIMITS.nameChars + 1)}\ndescription: ${"y".repeat(SKILL_LIMITS.descriptionChars + 1)}\n---\n`,
    );
    const over = readSkillDir(lowerDir);
    expect(over.problems).toContain(`name exceeds ${SKILL_LIMITS.nameChars} characters`);
    expect(over.problems).toContain(`description exceeds ${SKILL_LIMITS.descriptionChars} characters`);

    const missingFields = path.join(root, "missing-fields");
    mkdirSync(missingFields);
    writeFileSync(path.join(missingFields, "SKILL.md"), "---\nlicense: MIT\n---\n");
    const mf = readSkillDir(missingFields);
    expect(mf.meta?.name).toBe("missing-fields");
    expect(mf.problems).toContain("SKILL.md frontmatter missing name");
    expect(mf.problems).toContain("SKILL.md frontmatter missing description");
  });

  it.runIf(process.platform !== "win32")(
    "rejects escaping symlinks, broken symlinks, unsafe paths, and enforces limits",
    () => {
      const root = makeTmp();
      const outside = path.join(root, "outside.txt");
      writeFileSync(outside, "secret");

      const skillDir = path.join(root, "sec-skill");
      mkdirSync(skillDir);
      writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: sec-skill\ndescription: ok\n---\n");
      symlinkSync(outside, path.join(skillDir, "escape.txt"));
      symlinkSync(path.join(skillDir, "does-not-exist"), path.join(skillDir, "broken.txt"));

      // Deep unsafe path exceeding pathBytes
      const seg = "a".repeat(120);
      let cur = skillDir;
      for (let i = 0; i < 5; i++) {
        cur = path.join(cur, seg);
        mkdirSync(cur);
      }
      writeFileSync(path.join(cur, "deep.txt"), "x");

      // Non-regular file (FIFO on POSIX) — both direct and behind a symlink must not hang readFileSync
      if (process.platform !== "win32") {
        const pipePath = path.join(skillDir, "pipe");
        execFileSync("mkfifo", [pipePath]);
        symlinkSync(pipePath, path.join(skillDir, "pipe-link"));
      }

      const res = readSkillDir(skillDir);
      expect(res.problems.some((p) => p.includes("symlink escapes skill directory"))).toBe(true);
      expect(res.problems.some((p) => p.includes("broken symlink"))).toBe(true);
      expect(res.problems.some((p) => p.includes("unsafe file path"))).toBe(true);
      if (process.platform !== "win32") {
        expect(res.problems).toContain('unsupported file type "pipe"');
        expect(res.problems).toContain('unsupported file type "pipe-link"');
      }
    },
  );

  it("enforces file count, per-file byte, and total bundle byte limits", () => {
    const root = makeTmp();
    const manyDir = path.join(root, "many-files");
    mkdirSync(manyDir);
    writeFileSync(path.join(manyDir, "SKILL.md"), "---\nname: many-files\ndescription: ok\n---\n");
    for (let i = 0; i < SKILL_LIMITS.files; i++) {
      writeFileSync(path.join(manyDir, `f-${String(i).padStart(3, "0")}.txt`), "x");
    }
    expect(readSkillDir(manyDir).problems.some((p) => p.includes("maximum file count"))).toBe(true);

    const bigFileDir = path.join(root, "big-file");
    mkdirSync(bigFileDir);
    writeFileSync(path.join(bigFileDir, "SKILL.md"), "---\nname: big-file\ndescription: ok\n---\n");
    writeFileSync(path.join(bigFileDir, "huge.bin"), Buffer.alloc(SKILL_LIMITS.fileBytes + 1));
    expect(readSkillDir(bigFileDir).problems.some((p) => p.includes(`exceeds ${SKILL_LIMITS.fileBytes}`))).toBe(true);

    const bigTotalDir = path.join(root, "big-total");
    mkdirSync(bigTotalDir);
    writeFileSync(path.join(bigTotalDir, "SKILL.md"), "---\nname: big-total\ndescription: ok\n---\n");
    const chunk = Buffer.alloc(SKILL_LIMITS.fileBytes);
    for (let i = 0; i < 6; i++) writeFileSync(path.join(bigTotalDir, `z-${i}.bin`), chunk);
    const bigRes = readSkillDir(bigTotalDir);
    expect(bigRes.problems.some((p) => p.includes(`${SKILL_LIMITS.bundleBytes} bytes total`))).toBe(true);
    expect(bigRes.meta).not.toBeNull();
    expect(bigRes.meta!.totalBytes).toBeLessThanOrEqual(SKILL_LIMITS.bundleBytes);
  });

  it("detects directory symlink cycles without hanging or duplicating files", () => {
    const root = makeTmp();
    const skillDir = path.join(root, "cycle-skill");
    mkdirSync(path.join(skillDir, "sub"), { recursive: true });
    writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: cycle-skill\ndescription: Cycle test\n---\n");
    writeFileSync(path.join(skillDir, "sub", "a.txt"), "hello");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    // Two root-pointing cycles would cause exponential recursion without cycle detection
    symlinkSync(skillDir, path.join(skillDir, "loop-a"), linkType);
    symlinkSync(skillDir, path.join(skillDir, "loop-b"), linkType);
    symlinkSync(skillDir, path.join(skillDir, "sub", "up"), linkType);

    const res = readSkillDir(skillDir);
    expect(res.problems).toContain('symlink cycle "loop-a"');
    expect(res.problems).toContain('symlink cycle "loop-b"');
    expect(res.problems).toContain('symlink cycle "sub/up"');
    expect(res.files.map((f) => f.path)).toEqual(["SKILL.md", "sub/a.txt"]);

    // Case-variant symlink cycle on case-insensitive FS (macOS/Windows) still caught via realpathSync.native
    if (process.platform === "darwin" || process.platform === "win32") {
      const caseDir = path.join(root, "case-cycle");
      mkdirSync(path.join(caseDir, "sub"), { recursive: true });
      writeFileSync(path.join(caseDir, "SKILL.md"), "---\nname: case-cycle\ndescription: Case cycle\n---\n");
      symlinkSync(path.join(caseDir, "SUB"), path.join(caseDir, "sub", "loop"), linkType);
      expect(readSkillDir(caseDir).problems).toContain('symlink cycle "sub/loop"');
    }

    // Exponential symlink diamond DAG (2^11 = 2048 visits > MAX_WALK_DIRS) terminates quickly and flags limit
    const dagDir = path.join(root, "dag-skill");
    mkdirSync(dagDir, { recursive: true });
    writeFileSync(path.join(dagDir, "SKILL.md"), "---\nname: dag-skill\ndescription: DAG\n---\n");
    for (let i = 0; i <= 11; i++) mkdirSync(path.join(dagDir, `d${i}`), { recursive: true });
    for (let i = 0; i < 11; i++) {
      symlinkSync(path.join(dagDir, `d${i + 1}`), path.join(dagDir, `d${i}`, "a"), linkType);
      symlinkSync(path.join(dagDir, `d${i + 1}`), path.join(dagDir, `d${i}`, "b"), linkType);
    }
    const dagRes = readSkillDir(dagDir);
    expect(dagRes.problems.some((p) => p.includes("exceeds maximum directory count"))).toBe(true);
  });

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "records unreadable directories and files as problems instead of throwing",
    () => {
      const root = makeTmp();
      const skillDir = path.join(root, "perm-skill");
      const lockedSub = path.join(skillDir, "locked-sub");
      const lockedFile = path.join(skillDir, "secret.txt");
      const lockedRoot = path.join(root, "locked-root");
      mkdirSync(lockedSub, { recursive: true });
      mkdirSync(lockedRoot, { recursive: true });
      writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: perm-skill\ndescription: ok\n---\n");
      writeFileSync(lockedFile, "nope");

      chmodSync(lockedSub, 0o000);
      chmodSync(lockedFile, 0o000);
      chmodSync(lockedRoot, 0o000);
      try {
        const res = readSkillDir(skillDir);
        expect(res.problems).toContain('unreadable directory "locked-sub"');
        expect(res.problems).toContain('unreadable file "secret.txt"');

        const rootRes = readSkillDir(lockedRoot);
        expect(rootRes.problems).toContain('unreadable directory "."');
      } finally {
        chmodSync(lockedSub, 0o755);
        chmodSync(lockedFile, 0o644);
        chmodSync(lockedRoot, 0o755);
      }
    },
  );
});
