// SPDX-License-Identifier: Apache-2.0
// Pure-TypeScript POSIX ustar .tar.gz packer and hardened unpacker for skill bundles.
// Zero external dependencies and zero shell calls: validates checksums, entry types,
// relative paths, file/byte limits, and optional expected content hash before writing.
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  hashSkillFiles,
  hasUnsafeScanProblem,
  isIgnoredSkillName,
  isSafeRelPath,
  readSkillDir,
  type ScannedSkillFile,
  sha256Hex,
} from "./format.js";
import { SKILL_LIMITS, type SkillFileEntry, type SkillMeta } from "./types.js";

const BLOCK = 512;
const MAX_TAR_BYTES = SKILL_LIMITS.bundleBytes + SKILL_LIMITS.files * BLOCK * 2 + BLOCK * 4;

export interface BundleFile {
  path: string;
  bytes: Uint8Array;
  executable?: boolean;
}

export interface PackedBundle {
  slug: string;
  hash: string;
  bundleSha256: string;
  size: number;
  bytes: Buffer;
  meta: SkillMeta;
}

function writeString(buf: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, "utf8");
  bytes.copy(buf, offset, 0, Math.min(bytes.length, length));
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = value.toString(8).padStart(length - 1, "0");
  writeString(buf, offset, length - 1, str);
  buf[offset + length - 1] = 0;
}

function splitUstarPath(relPath: string): { prefix: string; name: string } {
  const bytes = Buffer.byteLength(relPath, "utf8");
  if (bytes <= 100) return { prefix: "", name: relPath };
  let slash = relPath.lastIndexOf("/");
  while (slash > 0) {
    const prefix = relPath.slice(0, slash);
    const name = relPath.slice(slash + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { prefix, name };
    }
    slash = relPath.lastIndexOf("/", slash - 1);
  }
  throw new Error(`path exceeds ustar limits: "${relPath}"`);
}

function tarHeader(relPath: string, size: number, executable: boolean): Buffer {
  const { prefix, name } = splitUstarPath(relPath);
  const h = Buffer.alloc(BLOCK);
  writeString(h, 0, 100, name);
  writeOctal(h, 100, 8, executable ? 0o755 : 0o644);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, size);
  writeOctal(h, 136, 12, 0); // deterministic mtime 0
  h.fill(0x20, 148, 156); // checksum placeholder spaces
  h[156] = 0x30; // '0' regular file
  writeString(h, 257, 6, "ustar\0");
  writeString(h, 263, 2, "00");
  if (prefix) writeString(h, 345, 155, prefix);

  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i]!;
  const chk = sum.toString(8).padStart(6, "0");
  writeString(h, 148, 6, chk);
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

/** Deterministically pack validated files into a gzipped POSIX ustar archive. */
export function packSkillFiles(files: readonly BundleFile[]): Buffer {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path, "en"));
  const chunks: Buffer[] = [];
  for (const f of sorted) {
    if (!isSafeRelPath(f.path)) throw new Error(`unsafe path "${f.path}"`);
    const data = Buffer.from(f.bytes);
    chunks.push(tarHeader(f.path, data.length, !!f.executable));
    if (data.length > 0) {
      chunks.push(data);
      const rem = data.length % BLOCK;
      if (rem !== 0) chunks.push(Buffer.alloc(BLOCK - rem));
    }
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

/** Scan, validate, and pack a skill directory into a content-addressed `.tar.gz` bundle. */
export function packSkillDir(dir: string, slugOverride?: string): PackedBundle {
  const res = readSkillDir(dir, slugOverride);
  if (!res.meta || hasUnsafeScanProblem(res.problems)) {
    throw new Error(`cannot pack skill: ${res.problems.join("; ")}`);
  }
  const bytes = packSkillFiles(res.files);
  return {
    slug: res.meta.slug,
    hash: res.meta.hash,
    bundleSha256: sha256Hex(bytes),
    size: bytes.length,
    bytes,
    meta: res.meta,
  };
}

function readString(buf: Buffer, offset: number, length: number): string {
  const end = buf.indexOf(0, offset);
  const sliceEnd = end >= 0 && end < offset + length ? end : offset + length;
  return buf.subarray(offset, sliceEnd).toString("utf8");
}

function readOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readString(buf, offset, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`invalid tar octal field "${raw}"`);
  return Number.parseInt(raw, 8);
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < BLOCK; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

export interface UnpackedBundle {
  files: ScannedSkillFile[];
  hash: string;
  totalBytes: number;
}

/** Verify and unpack a `.tar.gz` skill bundle in memory without touching disk. */
export function unpackSkillBundle(bundleBytes: Uint8Array, expectedHash?: string): UnpackedBundle {
  const tar = gunzipSync(bundleBytes, { maxOutputLength: MAX_TAR_BYTES });
  if (tar.length % BLOCK !== 0) throw new Error("corrupt tar archive: length is not a multiple of 512");

  const files: ScannedSkillFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let offset = 0;

  while (offset + BLOCK <= tar.length) {
    if (isZeroBlock(tar, offset)) break;

    const storedChecksum = readOctal(tar, offset + 148, 8);
    let computed = 0;
    for (let i = 0; i < BLOCK; i++) {
      computed += i >= 148 && i < 156 ? 0x20 : tar[offset + i]!;
    }
    if (computed !== storedChecksum) throw new Error("corrupt tar header checksum");

    const name = readString(tar, offset, 100);
    const prefix = readString(tar, offset + 345, 155);
    const rawPath = prefix ? `${prefix}/${name}` : name;
    const mode = readOctal(tar, offset + 100, 8);
    const size = readOctal(tar, offset + 124, 12);
    const typeFlag = tar[offset + 156]!;
    offset += BLOCK;

    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (offset + padded > tar.length) throw new Error("truncated tar entry");

    // Directory entries ('5') are harmless and skipped; symlinks/hardlinks/devices are rejected.
    if (typeFlag === 0x35) {
      offset += padded;
      continue;
    }
    if (typeFlag !== 0x30 && typeFlag !== 0x00) {
      throw new Error(`unsupported tar entry type ${typeFlag} for "${rawPath}"`);
    }

    const cleanPath = rawPath.replace(/^\.\//, "");
    if (!isSafeRelPath(cleanPath) || cleanPath.split("/").some((seg) => isIgnoredSkillName(seg))) {
      throw new Error(`unsafe archive path "${rawPath}"`);
    }
    const normPath = cleanPath.normalize("NFC").toLowerCase();
    if (seen.has(normPath)) throw new Error(`duplicate archive path "${cleanPath}"`);
    seen.add(normPath);

    if (files.length >= SKILL_LIMITS.files) {
      throw new Error(`archive exceeds maximum file count (${SKILL_LIMITS.files})`);
    }
    if (size > SKILL_LIMITS.fileBytes) {
      throw new Error(`archive file "${cleanPath}" exceeds ${SKILL_LIMITS.fileBytes} bytes`);
    }
    totalBytes += size;
    if (totalBytes > SKILL_LIMITS.bundleBytes) {
      throw new Error(`archive exceeds ${SKILL_LIMITS.bundleBytes} bytes total`);
    }

    const data = Buffer.from(tar.subarray(offset, offset + size));
    files.push({
      path: cleanPath,
      size,
      sha256: sha256Hex(data),
      executable: (mode & 0o111) !== 0,
      bytes: data,
    });
    offset += padded;
  }

  const hasSkillMd = files.some((f) => f.path === "SKILL.md" || f.path === "skill.md");
  if (!hasSkillMd) throw new Error("archive is missing SKILL.md");

  const entries: SkillFileEntry[] = files.map(({ bytes: _b, ...e }) => e);
  const hash = hashSkillFiles(entries);
  if (expectedHash && hash !== expectedHash) {
    throw new Error(`skill hash mismatch: expected ${expectedHash}, got ${hash}`);
  }
  return { files, hash, totalBytes };
}

/** Atomically replace `destPath` by moving any existing entry to a hidden backup sibling first,
 *  restoring the backup if `placeNew` throws so neither old nor new versions are lost. */
export function replacePathAtomic(
  destPath: string,
  placeNew: () => void,
  cleanupBackup: (backup: string) => void = (b) => rmSync(b, { recursive: true, force: true }),
): void {
  const parent = path.dirname(destPath);
  mkdirSync(parent, { recursive: true });
  let hadExisting = false;
  try {
    lstatSync(destPath);
    hadExisting = true;
  } catch {
    hadExisting = false;
  }
  const backup = hadExisting
    ? path.join(parent, `.${path.basename(destPath)}.bak-${process.pid}-${randomBytes(4).toString("hex")}`)
    : null;
  if (backup) renameSync(destPath, backup);
  try {
    placeNew();
  } catch (err) {
    if (backup) renameSync(backup, destPath);
    throw err;
  }
  if (backup) {
    try {
      cleanupBackup(backup);
    } catch {
      // New version is already published; ignore best-effort backup cleanup failure.
    }
  }
}

/** Atomically write validated skill files into `destDir` using a hidden staging directory. */
export function writeSkillFilesAtomic(
  files: readonly { path: string; bytes: Uint8Array; executable?: boolean }[],
  destDir: string,
): void {
  const parent = path.dirname(destDir);
  mkdirSync(parent, { recursive: true });
  const staging = path.join(parent, `.${path.basename(destDir)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(staging, { recursive: true });
  try {
    for (const f of files) {
      const target = path.join(staging, ...f.path.split("/"));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, f.bytes);
      if (f.executable) chmodSync(target, 0o755);
    }
    replacePathAtomic(destDir, () => renameSync(staging, destDir));
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

/** Atomically extract a verified skill bundle into `destDir`. */
export function extractSkillBundle(bundleBytes: Uint8Array, destDir: string, expectedHash?: string): UnpackedBundle {
  const unpacked = unpackSkillBundle(bundleBytes, expectedHash);
  writeSkillFilesAtomic(unpacked.files, destDir);
  return unpacked;
}
