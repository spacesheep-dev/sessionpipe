// SPDX-License-Identifier: Apache-2.0
// Agent Skills (SKILL.md) parser, validator, safe directory scanner, and deterministic
// content hasher. Pure Node builtins, zero runtime dependencies.
import { createHash } from "node:crypto";
import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { SKILL_LIMITS, type SkillFileEntry, type SkillMeta } from "./types.js";

/** Lowercase slug matching folder names and URL/collection references. */
export const SKILL_SLUG_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export const SKILL_IGNORED_NAMES = new Set([".git", "node_modules", ".DS_Store", "__MACOSX"]);
const SKILL_IGNORED_LOWER = new Set([...SKILL_IGNORED_NAMES].map((n) => n.toLowerCase()));
const MAX_WALK_DIRS = 1024;

export function isIgnoredSkillName(name: string): boolean {
  return SKILL_IGNORED_LOWER.has(name.toLowerCase());
}

export function isValidSlug(slug: string): boolean {
  return SKILL_SLUG_RE.test(slug) && !slug.includes("..") && !isIgnoredSkillName(slug);
}

/** Strict relative POSIX path check: no leading slash, backslashes, colons, NUL, control chars, or dot segments. */
export function isSafeRelPath(relPath: string): boolean {
  if (!relPath || Buffer.byteLength(relPath, "utf8") > SKILL_LIMITS.pathBytes) return false;
  if (relPath.startsWith("/") || relPath.endsWith("/") || relPath.includes("\\") || relPath.includes(":")) return false;
  for (let i = 0; i < relPath.length; i++) {
    const code = relPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const parts = relPath.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return false;
  }
  return true;
}

const UNSAFE_PROBLEM_RE =
  /^(?:symlink |broken symlink|unsafe file path|unsupported file type|exceeds |file |skill exceeds |skill path |skill directory |unreadable |missing SKILL\.md)/;

/** True when `readSkillDir` problems indicate a security, limit, or readability violation. */
export function hasUnsafeScanProblem(problems: readonly string[]): boolean {
  return problems.some((p) => UNSAFE_PROBLEM_RE.test(p));
}

const META_KEY_RE = /^[A-Za-z0-9_.-]+$/;
const FIELD_KEY_RE = /^[A-Za-z0-9_-]+$/;

function splitMappingLine(line: string, keyRe: RegExp): { key: string; value: string } | null {
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  const key = line.slice(0, colon).trimEnd();
  if (!keyRe.test(key)) return null;
  return { key, value: line.slice(colon + 1).trim() };
}

export interface ParsedFrontmatter {
  fields: Record<string, string>;
  metadata: Record<string, string>;
  body: string;
  problems: string[];
}

function unquoteScalar(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\ntr])/g, (_, ch: string) => {
      if (ch === "n") return "\n";
      if (ch === "t") return "\t";
      if (ch === "r") return "\r";
      return ch;
    });
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/** Index of the quote that closes `s`, which opens with `"` or `'`; -1 when it stays open. */
function closingQuote(s: string): number {
  const q = s[0];
  for (let j = 1; j < s.length; j++) {
    if (q === '"' && s[j] === "\\") j++;
    else if (s[j] === q) {
      if (q === "'" && s[j + 1] === "'") j++;
      else return j;
    }
  }
  return -1;
}

/** A line YAML would read as a mapping entry, never as the rest of a plain scalar. */
const MAPPING_LIKE_RE = /:(?:\s|$)/;
const COMMENT_RE = /\s#/;
const LIST_ITEM_RE = /^-(?:\s|$)/;
/** Block scalar header: `|` or `>`, an indent digit and a chomping sign in either order, a comment. */
const BLOCK_HEADER_RE = /^[|>](?:([1-9])[+-]?|[+-]([1-9])?)?(?:\s+#.*)?$/;

/** Whether a line that could start a scalar is a mapping entry: a quoted one only if `:` follows its closing quote. */
function isMappingEntry(t: string): boolean {
  if (t[0] !== '"' && t[0] !== "'") return MAPPING_LIKE_RE.test(t);
  const close = closingQuote(t);
  return close > 0 && /^\s*:(?:\s|$)/.test(t.slice(close + 1));
}

/**
 * Fold the indented lines after `from - 1` into `first` as YAML folds a flow scalar: a
 * single line break becomes a space, each blank line a line break. `more` says whether a
 * trimmed line still belongs to the value. Returns the folded text and its last line.
 */
function foldLines(
  lines: readonly string[],
  from: number,
  end: number,
  first: string,
  more: (trimmed: string) => boolean,
): { text: string; last: number } {
  let text = first;
  let last = from - 1;
  let blanks = 0;
  for (let j = from; j < end; j++) {
    const line = lines[j]!;
    const t = line.trim();
    if (!t) {
      blanks++;
      continue;
    }
    if (line === line.trimStart() || !more(t)) break;
    text += blanks > 0 ? "\n".repeat(blanks) : " ";
    text += t;
    blanks = 0;
    last = j;
  }
  return { text, last };
}

/** Parse YAML frontmatter between the first two `---` delimiters in SKILL.md. */
export function parseFrontmatter(markdown: string): ParsedFrontmatter {
  const text = markdown.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { fields: {}, metadata: {}, body: text, problems: ["SKILL.md is missing YAML frontmatter (---)"] };
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      end = i;
      break;
    }
  }
  if (end < 0) {
    return { fields: {}, metadata: {}, body: text, problems: ["SKILL.md frontmatter is not closed with ---"] };
  }

  const fields: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  const problems: string[] = [];
  let inMetadata = false;

  for (let i = 1; i < end; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#")) continue;

    if (inMetadata && line !== line.trimStart()) {
      const m = splitMappingLine(line.trimStart(), META_KEY_RE);
      if (m) metadata[m.key] = unquoteScalar(m.value);
      continue;
    }
    inMetadata = false;

    const match = splitMappingLine(line, FIELD_KEY_RE);
    if (!match) {
      problems.push(`frontmatter line ${i + 1} is not a key: value mapping`);
      continue;
    }
    const key = match.key;
    // Only a comment after the key: the value is empty, or starts on a later line.
    const rawVal = match.value.startsWith("#") ? "" : match.value;

    if (key === "metadata" && rawVal === "") {
      inMetadata = true;
      continue;
    }

    const block = BLOCK_HEADER_RE.exec(rawVal);
    if (block) {
      const blockLines: string[] = [];
      let baseIndent = Number(block[1] ?? block[2] ?? -1);
      while (i + 1 < end) {
        const next = lines[i + 1]!;
        if (!next.trim()) {
          blockLines.push("");
          i++;
          continue;
        }
        const indent = next.length - next.trimStart().length;
        if (indent === 0) break;
        if (baseIndent < 0) baseIndent = indent;
        blockLines.push(next.slice(Math.min(indent, baseIndent)));
        i++;
      }
      const joined = rawVal.startsWith(">")
        ? blockLines.join(" ").replace(/\s+/g, " ").trim()
        : blockLines.join("\n").trimEnd();
      fields[key] = joined;
      continue;
    }

    // A value may start on the next line: a block list, or an indented scalar.
    let raw = rawVal;
    let start = i;
    if (raw === "") {
      let j = i + 1;
      while (j < end && (!lines[j]!.trim() || lines[j]!.trimStart().startsWith("#"))) j++;
      const next = lines[j]!;
      const t = next.trim();
      const indent = next.length - next.trimStart().length;
      if (LIST_ITEM_RE.test(t)) {
        const items: string[] = [];
        for (; j < end; j++) {
          const item = lines[j]!;
          const it = item.trim();
          if (!it || it.startsWith("#")) continue;
          if (item.length - item.trimStart().length !== indent || !LIST_ITEM_RE.test(it)) break;
          const value = unquoteScalar(it.slice(1));
          if (value) items.push(value);
        }
        fields[key] = items.join(", ");
        i = j - 1;
        continue;
      }
      if (j < end && indent > 0 && !/^[|>]/.test(t) && !isMappingEntry(t)) {
        raw = t;
        start = j;
      }
    }

    const quote = raw[0];
    if ((quote === '"' || quote === "'") && closingQuote(raw) < 0) {
      let open = true;
      const folded = foldLines(lines, start + 1, end, raw, (t) => {
        if (!open) return false;
        open = closingQuote(quote + t) < 0;
        return true;
      });
      const close = closingQuote(folded.text);
      if (close > 0 && /^(?:\s+#.*|\s*)$/.test(folded.text.slice(close + 1))) {
        fields[key] = unquoteScalar(folded.text.slice(0, close + 1));
        i = folded.last;
        continue;
      }
      raw = rawVal;
      start = i;
    }

    // Nothing folds into an empty or closed value, nor into `|` or `>`, which cannot open a plain scalar.
    if (/^(?:$|["'|>])/.test(raw)) {
      fields[key] = unquoteScalar(raw);
      i = start;
      continue;
    }
    // A comment ends a plain scalar, so a line after `text # note` is not part of it.
    let open = !COMMENT_RE.test(raw);
    const folded = foldLines(lines, start + 1, end, raw, (t) => {
      if (!open || t.startsWith("#") || MAPPING_LIKE_RE.test(t)) return false;
      open = !COMMENT_RE.test(t);
      return true;
    });
    fields[key] = folded.text;
    i = folded.last;
  }

  const body = lines
    .slice(end + 1)
    .join("\n")
    .trimStart();
  return { fields, metadata, body, problems };
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Deterministic content hash of a skill's files (sorted by POSIX path). */
export function hashSkillFiles(files: readonly SkillFileEntry[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const h = createHash("sha256");
  for (const f of sorted) {
    h.update(`${f.path}\0${f.sha256}\0${f.executable ? "1" : "0"}\n`);
  }
  return h.digest("hex");
}

export interface ScannedSkillFile extends SkillFileEntry {
  bytes: Buffer;
}

export interface ReadSkillResult {
  meta: SkillMeta | null;
  files: ScannedSkillFile[];
  problems: string[];
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
}

/** Scan, validate, and hash a skill folder on disk. */
export function readSkillDir(dir: string, slugOverride?: string): ReadSkillResult {
  const problems: string[] = [];
  const slug = slugOverride ?? path.basename(dir);
  if (!isValidSlug(slug)) problems.push(`invalid skill slug "${slug}"`);

  let rootReal: string;
  try {
    rootReal = realpathSync.native(dir);
    if (!statSync(rootReal).isDirectory()) {
      return { meta: null, files: [], problems: [...problems, "skill path is not a directory"] };
    }
  } catch {
    return { meta: null, files: [], problems: [...problems, "skill directory cannot be read"] };
  }

  const files: ScannedSkillFile[] = [];
  const ancestors = new Set<string>([rootReal]);
  let totalBytes = 0;
  let visitedDirs = 0;
  let dirLimitHit = false;

  const walk = (absDir: string, relPrefix: string, dirReal: string): void => {
    visitedDirs++;
    if (visitedDirs > MAX_WALK_DIRS) {
      dirLimitHit = true;
      problems.push(`exceeds maximum directory count (${MAX_WALK_DIRS})`);
      return;
    }

    let entries: Dirent[];
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    } catch {
      problems.push(`unreadable directory "${relPrefix || "."}"`);
      return;
    }

    for (const entry of entries) {
      if (dirLimitHit) return;
      if (isIgnoredSkillName(entry.name)) continue;
      const absPath = path.join(absDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (!isSafeRelPath(relPath)) {
        problems.push(`unsafe file path "${relPath}"`);
        continue;
      }

      try {
        const lst = lstatSync(absPath);
        if (lst.isSymbolicLink()) {
          let targetReal: string;
          try {
            targetReal = realpathSync.native(absPath);
          } catch {
            problems.push(`broken symlink "${relPath}"`);
            continue;
          }
          if (!isInsideRoot(rootReal, targetReal)) {
            problems.push(`symlink escapes skill directory: "${relPath}"`);
            continue;
          }
          const st = statSync(targetReal);
          if (st.isDirectory()) {
            if (ancestors.has(targetReal)) {
              problems.push(`symlink cycle "${relPath}"`);
              continue;
            }
            ancestors.add(targetReal);
            walk(absPath, relPath, targetReal);
            ancestors.delete(targetReal);
            continue;
          }
          if (!st.isFile()) {
            problems.push(`unsupported file type "${relPath}"`);
            continue;
          }
          addFile(targetReal, relPath, st.mode, st.size);
          continue;
        }

        if (lst.isDirectory()) {
          const childReal = path.join(dirReal, entry.name);
          ancestors.add(childReal);
          walk(absPath, relPath, childReal);
          ancestors.delete(childReal);
          continue;
        }
        if (!lst.isFile()) {
          problems.push(`unsupported file type "${relPath}"`);
          continue;
        }
        addFile(absPath, relPath, lst.mode, lst.size);
      } catch {
        problems.push(`unreadable file "${relPath}"`);
      }
    }
  };

  const addFile = (absPath: string, relPath: string, mode: number, size: number): void => {
    if (files.length >= SKILL_LIMITS.files) {
      problems.push(`exceeds maximum file count (${SKILL_LIMITS.files})`);
      return;
    }
    if (size > SKILL_LIMITS.fileBytes) {
      problems.push(`file "${relPath}" exceeds ${SKILL_LIMITS.fileBytes} bytes`);
      return;
    }
    if (totalBytes + size > SKILL_LIMITS.bundleBytes) {
      problems.push(`skill exceeds ${SKILL_LIMITS.bundleBytes} bytes total`);
      return;
    }
    const bytes = readFileSync(absPath);
    totalBytes += bytes.length;
    files.push({
      path: relPath,
      size: bytes.length,
      sha256: sha256Hex(bytes),
      executable: (mode & 0o111) !== 0,
      bytes,
    });
  };

  walk(rootReal, "", rootReal);

  const skillFile = files.find((f) => f.path === "SKILL.md") ?? files.find((f) => f.path === "skill.md");
  if (!skillFile) {
    return { meta: null, files, problems: [...problems, "missing SKILL.md"] };
  }

  const parsed = parseFrontmatter(skillFile.bytes.toString("utf8"));
  problems.push(...parsed.problems);

  const name = (parsed.fields.name || slug).trim();
  const description = (parsed.fields.description || "").trim();
  if (!parsed.fields.name) problems.push("SKILL.md frontmatter missing name");
  if (name.length > SKILL_LIMITS.nameChars) problems.push(`name exceeds ${SKILL_LIMITS.nameChars} characters`);
  if (!description) problems.push("SKILL.md frontmatter missing description");
  if (description.length > SKILL_LIMITS.descriptionChars) {
    problems.push(`description exceeds ${SKILL_LIMITS.descriptionChars} characters`);
  }

  const fileEntries: SkillFileEntry[] = files.map(({ bytes: _b, ...entry }) => entry);
  const hash = hashSkillFiles(fileEntries);
  const meta: SkillMeta = {
    slug,
    name,
    description,
    ...(parsed.fields.license ? { license: parsed.fields.license } : {}),
    ...(parsed.fields.compatibility ? { compatibility: parsed.fields.compatibility } : {}),
    ...(parsed.fields["allowed-tools"] ? { allowedTools: parsed.fields["allowed-tools"] } : {}),
    ...(Object.keys(parsed.metadata).length > 0 ? { metadata: parsed.metadata } : {}),
    hasScripts: files.some((f) => f.path.startsWith("scripts/")),
    hasReferences: files.some((f) => f.path.startsWith("references/")),
    hasAssets: files.some((f) => f.path.startsWith("assets/")),
    hasSpacesheepYaml: files.some((f) => f.path === "spacesheep.yaml"),
    fileCount: files.length,
    totalBytes,
    hash,
    files: fileEntries,
  };
  return { meta, files, problems };
}
