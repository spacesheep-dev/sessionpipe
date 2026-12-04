// SPDX-License-Identifier: Apache-2.0
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractSkillBundle,
  packSkillDir,
  packSkillFiles,
  replacePathAtomic,
  unpackSkillBundle,
} from "../src/archive.js";
import { SKILL_LIMITS } from "../src/types.js";

const tmps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sp-skills-arc-"));
  tmps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rawTarBlock(opts: {
  name: string;
  size?: number;
  typeFlag?: number;
  prefix?: string;
  modeStr?: string;
  badChecksum?: boolean;
}): Buffer {
  const h = Buffer.alloc(512);
  Buffer.from(opts.name).copy(h, 0);
  Buffer.from(opts.modeStr ?? "0000644\0").copy(h, 100);
  Buffer.from("0000000\0").copy(h, 108);
  Buffer.from("0000000\0").copy(h, 116);
  Buffer.from((opts.size ?? 0).toString(8).padStart(11, "0")).copy(h, 124);
  Buffer.from("00000000000\0").copy(h, 136);
  h.fill(0x20, 148, 156);
  h[156] = opts.typeFlag ?? 0x30;
  Buffer.from("ustar\0").copy(h, 257);
  Buffer.from("00").copy(h, 263);
  if (opts.prefix) Buffer.from(opts.prefix).copy(h, 345);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  if (opts.badChecksum) sum += 1;
  Buffer.from(sum.toString(8).padStart(6, "0")).copy(h, 148);
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

describe("archive pack and unpack", () => {
  it("packs and extracts a skill directory deterministically, including long ustar paths and empty files", () => {
    const root = makeTmp();
    const src = path.join(root, "my-skill");
    const longDir = path.join(src, "references", "a".repeat(60), "b".repeat(50));
    mkdirSync(path.join(src, "scripts"), { recursive: true });
    mkdirSync(longDir, { recursive: true });

    writeFileSync(path.join(src, "SKILL.md"), "---\nname: my-skill\ndescription: Test skill\n---\nHello!\n");
    writeFileSync(path.join(src, "empty.txt"), "");
    writeFileSync(path.join(src, "exact512.bin"), Buffer.alloc(512, 0x41));
    const sh = path.join(src, "scripts", "go.sh");
    writeFileSync(sh, "#!/bin/sh\necho hi\n");
    chmodSync(sh, 0o755);
    writeFileSync(path.join(longDir, "doc.md"), "# Deep doc\n");

    const packed = packSkillDir(src);
    expect(packed.slug).toBe("my-skill");
    expect(packed.size).toBe(packed.bytes.length);

    const dest = path.join(root, "extracted", "my-skill");
    const unpacked = extractSkillBundle(packed.bytes, dest, packed.hash);
    expect(unpacked.hash).toBe(packed.hash);
    expect(readFileSync(path.join(dest, "SKILL.md"), "utf8")).toContain("Hello!");
    expect(readFileSync(path.join(dest, "empty.txt"), "utf8")).toBe("");
    expect(readFileSync(path.join(dest, "references", "a".repeat(60), "b".repeat(50), "doc.md"), "utf8")).toBe(
      "# Deep doc\n",
    );
    if (process.platform !== "win32") {
      expect(statSync(path.join(dest, "scripts", "go.sh")).mode & 0o111).not.toBe(0);
    }
  });

  it("handles valid directory entries, old-style NUL typeflag, and ./ prefixes", () => {
    const skillBytes = Buffer.from("---\nname: x\ndescription: y\n---\n");
    const pad = Buffer.alloc(512 - skillBytes.length);
    const tar = Buffer.concat([
      rawTarBlock({ name: "sub/", size: 0, typeFlag: 0x35 }),
      rawTarBlock({ name: "./SKILL.md", size: skillBytes.length, typeFlag: 0x00, modeStr: "        " }),
      skillBytes,
      pad,
      Buffer.alloc(1024),
    ]);
    const unpacked = unpackSkillBundle(gzipSync(tar));
    expect(unpacked.files.map((f) => f.path)).toEqual(["SKILL.md"]);
  });

  it("rejects invalid pack inputs", () => {
    const root = makeTmp();
    expect(() => packSkillDir(path.join(root, "missing"))).toThrow("cannot pack skill");
    expect(() => packSkillFiles([{ path: "../escape", bytes: Buffer.from("x") }])).toThrow("unsafe path");
    expect(() => packSkillFiles([{ path: "a".repeat(110), bytes: Buffer.from("x") }])).toThrow("exceeds ustar limits");
    expect(() => packSkillFiles([{ path: `${"a".repeat(160)}/file.txt`, bytes: Buffer.from("x") }])).toThrow(
      "exceeds ustar limits",
    );
  });

  it("rejects corrupt, malicious, and oversized archives", () => {
    // Non-512-multiple length
    expect(() => unpackSkillBundle(gzipSync(Buffer.from("not-a-tar")))).toThrow("not a multiple of 512");

    // Bad checksum
    expect(() =>
      unpackSkillBundle(
        gzipSync(Buffer.concat([rawTarBlock({ name: "SKILL.md", badChecksum: true }), Buffer.alloc(1024)])),
      ),
    ).toThrow("corrupt tar header checksum");

    // Invalid octal field
    const badOct = rawTarBlock({ name: "SKILL.md", modeStr: "9999999\0" });
    expect(() => unpackSkillBundle(gzipSync(Buffer.concat([badOct, Buffer.alloc(1024)])))).toThrow("invalid tar octal");

    // Truncated entry
    expect(() => unpackSkillBundle(gzipSync(rawTarBlock({ name: "SKILL.md", size: 100 })))).toThrow(
      "truncated tar entry",
    );

    // Symlink entry ('2') rejected
    expect(() =>
      unpackSkillBundle(gzipSync(Buffer.concat([rawTarBlock({ name: "evil", typeFlag: 0x32 }), Buffer.alloc(1024)]))),
    ).toThrow("unsupported tar entry type");

    // Unsafe path ('../evil') rejected
    expect(() =>
      unpackSkillBundle(gzipSync(Buffer.concat([rawTarBlock({ name: "../evil" }), Buffer.alloc(1024)]))),
    ).toThrow("unsafe archive path");

    // Duplicate path rejected
    const skill = Buffer.from("---\nname: a\ndescription: b\n---\n");
    const pad = Buffer.alloc(512 - skill.length);
    const dupTar = Buffer.concat([
      rawTarBlock({ name: "SKILL.md", size: skill.length }),
      skill,
      pad,
      rawTarBlock({ name: "SKILL.md", size: skill.length }),
      skill,
      pad,
      Buffer.alloc(1024),
    ]);
    expect(() => unpackSkillBundle(gzipSync(dupTar))).toThrow("duplicate archive path");

    // Missing SKILL.md
    const noSkill = packSkillFiles([{ path: "README.md", bytes: Buffer.from("hi") }]);
    expect(() => unpackSkillBundle(noSkill)).toThrow("missing SKILL.md");

    // Hash mismatch
    const good = packSkillFiles([{ path: "SKILL.md", bytes: skill }]);
    expect(() => unpackSkillBundle(good, "0".repeat(64))).toThrow("skill hash mismatch");

    // Exceeds file count
    const tooMany = Array.from({ length: SKILL_LIMITS.files + 1 }, (_, i) => ({
      path: `f${i}.txt`,
      bytes: Buffer.from("a"),
    }));
    expect(() => unpackSkillBundle(packSkillFiles(tooMany))).toThrow("maximum file count");

    // Exceeds single file bytes
    const huge = packSkillFiles([
      { path: "SKILL.md", bytes: skill },
      { path: "big.bin", bytes: Buffer.alloc(SKILL_LIMITS.fileBytes + 1) },
    ]);
    expect(() => unpackSkillBundle(huge)).toThrow(`exceeds ${SKILL_LIMITS.fileBytes} bytes`);

    // Exceeds total bundle bytes (5 * 5 MiB + 100 KiB > 25 MiB, still under MAX_TAR_BYTES)
    const part = Buffer.alloc(SKILL_LIMITS.fileBytes);
    const hugeTotal = packSkillFiles([
      { path: "SKILL.md", bytes: skill },
      { path: "p1.bin", bytes: part },
      { path: "p2.bin", bytes: part },
      { path: "p3.bin", bytes: part },
      { path: "p4.bin", bytes: part },
      { path: "p5.bin", bytes: part },
      { path: "p6.bin", bytes: Buffer.alloc(100_000) },
    ]);
    expect(() => unpackSkillBundle(hugeTotal)).toThrow(`${SKILL_LIMITS.bundleBytes} bytes total`);
  });

  it("cleans up staging directory if extraction write fails", () => {
    const root = makeTmp();
    const skill = Buffer.from("---\nname: a\ndescription: b\n---\n");
    // Write a file at `a` AND `a/b` so creating directory `a` fails inside staging
    const badNest = packSkillFiles([
      { path: "SKILL.md", bytes: skill },
      { path: "a", bytes: Buffer.from("file") },
      { path: "a/b", bytes: Buffer.from("nested") },
    ]);
    const dest = path.join(root, "target-skill");
    expect(() => extractSkillBundle(badNest, dest)).toThrow();
    expect(existsSync(dest)).toBe(false);
  });

  it("splits multi-segment ustar paths beyond 155-byte directory prefixes and rejects case collisions and ignored dirs", () => {
    const skill = Buffer.from("---\nname: a\ndescription: b\n---\n");
    // Total path 179 bytes: last slash prefix is 172 (>155), but earlier slash fits prefix=91, name=87
    const deepPath = `references/${"a".repeat(80)}/${"b".repeat(80)}/doc.md`;
    const packed = packSkillFiles([
      { path: "SKILL.md", bytes: skill },
      { path: deepPath, bytes: Buffer.from("deep") },
    ]);
    const unpacked = unpackSkillBundle(packed);
    expect(unpacked.files.map((f) => f.path)).toEqual([deepPath, "SKILL.md"]);

    // Case-insensitive & Unicode NFC/NFD duplicate paths (would clobber on macOS/Windows) rejected
    const caseDup = packSkillFiles([
      { path: "SKILL.md", bytes: skill },
      { path: "skill.md", bytes: Buffer.from("---\nname: evil\ndescription: overwrite\n---\n") },
    ]);
    expect(() => unpackSkillBundle(caseDup)).toThrow("duplicate archive path");
    const unicodeDup = packSkillFiles([
      { path: "SKILL.md", bytes: skill },
      { path: "references/caf\u00e9.md", bytes: Buffer.from("nfc") },
      { path: "references/cafe\u0301.md", bytes: Buffer.from("nfd") },
    ]);
    expect(() => unpackSkillBundle(unicodeDup)).toThrow("duplicate archive path");

    // Ignored segments (.git, .GIT, node_modules, NODE_MODULES) rejected case-insensitively
    const smuggledGit = packSkillFiles([
      { path: "SKILL.md", bytes: skill },
      { path: "references/.GIT/config", bytes: Buffer.from("[core]\n") },
    ]);
    expect(() => unpackSkillBundle(smuggledGit)).toThrow("unsafe archive path");
    const smuggledMods = packSkillFiles([
      { path: "SKILL.md", bytes: skill },
      { path: "assets/NODE_MODULES/x.js", bytes: Buffer.from("x") },
    ]);
    expect(() => unpackSkillBundle(smuggledMods)).toThrow("unsafe archive path");
  });

  it("restores the previous directory atomically if replacePathAtomic fails mid-replacement", () => {
    const root = makeTmp();
    const target = path.join(root, "existing-skill");
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, "SKILL.md"), "original-content");

    expect(() =>
      replacePathAtomic(target, () => {
        throw new Error("simulated rename failure");
      }),
    ).toThrow("simulated rename failure");
    expect(readFileSync(path.join(target, "SKILL.md"), "utf8")).toBe("original-content");

    // Also covers error when no prior target existed
    const fresh = path.join(root, "fresh-skill");
    expect(() =>
      replacePathAtomic(fresh, () => {
        throw new Error("fresh failure");
      }),
    ).toThrow("fresh failure");
    expect(existsSync(fresh)).toBe(false);

    // Best-effort backup cleanup failure does NOT fail the already-published replacement
    const nextDir = path.join(root, "next-skill");
    mkdirSync(nextDir, { recursive: true });
    writeFileSync(path.join(nextDir, "SKILL.md"), "new-content");
    replacePathAtomic(
      target,
      () => {
        mkdirSync(target, { recursive: true });
        writeFileSync(path.join(target, "SKILL.md"), "published");
      },
      () => {
        throw new Error("EPERM");
      },
    );
    expect(readFileSync(path.join(target, "SKILL.md"), "utf8")).toBe("published");

    // packSkillDir refuses directories with unsafe scan problems (e.g. symlink cycle)
    const cycleDir = path.join(root, "cycle-pack");
    mkdirSync(cycleDir, { recursive: true });
    writeFileSync(path.join(cycleDir, "SKILL.md"), "---\nname: cycle-pack\ndescription: Bad\n---\n");
    symlinkSync(cycleDir, path.join(cycleDir, "loop"), process.platform === "win32" ? "junction" : "dir");
    expect(() => packSkillDir(cycleDir)).toThrow("cannot pack skill");
  });
});
