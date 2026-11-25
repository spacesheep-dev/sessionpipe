// SPDX-License-Identifier: Apache-2.0
// One source per fact: schemas/v1/*.json, packages/core/gen/*.ts, and shared/doors.json are
// GENERATED from proto/sessionpipe/v1/*.proto. `npm run schemas` rewrites them; `--check` exits 1
// when a committed file differs from what the proto says (CI runs that), and so does `buf lint`.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build, lint } from "./buf.js";
import { docFiles } from "./docs.js";
import { doorsJsonFile, doorsModuleFile } from "./doors.js";
import { schemaFiles } from "./jsonschema.js";
import { localSchemasFile } from "./local.js";
import { Descriptors } from "./read.js";
import { registryFile } from "./registry.js";
import { configSchemasModuleFile, schemasModuleFile } from "./schemasmodule.js";
import { CONFIG_FILES, typesFile } from "./types.js";

export interface RunOptions {
  /** The repository root. */
  root: string;
  /** Compare and report instead of writing. */
  check: boolean;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

const SCHEMAS_DIR = "schemas/v1";
const DOCS_DIR = "website/src/generated";
/** The generated modules and tables outside schemas/v1, and what writes each. */
const MODULES: Record<string, (d: Descriptors) => string> = {
  "packages/core/gen/v1.ts": (d) => typesFile(d),
  "packages/core/gen/local.ts": (d) => typesFile(d, ["local"]),
  "packages/core/gen/local-schemas.ts": localSchemasFile,
  "packages/core/gen/registry.ts": registryFile,
  "packages/core/gen/schemas.ts": schemasModuleFile,
  "packages/core/gen/doors.ts": doorsModuleFile,
  "shared/doors.json": doorsJsonFile,
  "packages/core/gen/config.ts": (d) =>
    typesFile(d, CONFIG_FILES, {
      about: "The machine's own files' shapes as TypeScript (config.proto): never on the wire.",
      from: "./v1.js",
    }),
  "packages/core/gen/config-schemas.ts": configSchemasModuleFile,
};

/** Throws when `rel`, or a folder on the way to it from the root, is a symbolic link. The
 *  generated files are read, rewritten and deleted by name: through a link, that would be a
 *  file somewhere else on the machine. Parts that are not there yet are fine. */
function refuseLinks(root: string, rel: string): void {
  let at = root;
  for (const part of rel.split("/")) {
    at = path.join(at, part);
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(
        `${path.relative(root, at)} is a symbolic link; generated files are plain files in plain folders`,
      );
  }
}

/** Lint, generate, then write or check. Returns the exit code. */
export function run(o: RunOptions): number {
  const log = o.log ?? console.log;
  const error = o.error ?? console.error;
  lint({ root: o.root });
  const d = new Descriptors(build({ root: o.root }));
  const generated: Record<string, string> = { ...schemaFiles(d), ...docFiles(d) };
  for (const [rel, write] of Object.entries(MODULES)) generated[rel] = write(d);

  const schemasDir = path.join(o.root, SCHEMAS_DIR);
  const docsDir = path.join(o.root, DOCS_DIR);
  for (const rel of [SCHEMAS_DIR, DOCS_DIR, ...Object.keys(generated)]) refuseLinks(o.root, rel);
  const existing: Record<string, string> = {};
  if (existsSync(schemasDir))
    for (const f of readdirSync(schemasDir).filter((n) => n.endsWith(".json"))) {
      refuseLinks(o.root, `${SCHEMAS_DIR}/${f}`);
      existing[`${SCHEMAS_DIR}/${f}`] = readFileSync(path.join(schemasDir, f), "utf8");
    }
  if (existsSync(docsDir))
    for (const f of readdirSync(docsDir).filter((n) => n.endsWith(".md"))) {
      refuseLinks(o.root, `${DOCS_DIR}/${f}`);
      existing[`${DOCS_DIR}/${f}`] = readFileSync(path.join(docsDir, f), "utf8");
    }
  for (const rel of Object.keys(MODULES))
    if (existsSync(path.join(o.root, rel))) existing[rel] = readFileSync(path.join(o.root, rel), "utf8");

  let drift = 0;
  for (const rel of [...new Set([...Object.keys(existing), ...Object.keys(generated)])].sort()) {
    const want = generated[rel];
    const have = existing[rel];
    if (want === have) continue;
    drift++;
    const abs = path.join(o.root, rel);
    if (o.check)
      error(
        `${rel}: ${want === undefined ? "committed but no longer generated" : have === undefined ? "missing" : "out of date"}`,
      );
    else if (want === undefined) rmSync(abs);
    else {
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, want);
    }
  }
  const n = Object.keys(generated).length;
  if (o.check && drift) {
    error(`\n${drift} generated file(s) differ from the proto. Run: npm run schemas`);
    return 1;
  }
  log(
    o.check
      ? `schemas/v1, packages/core/gen and shared/doors.json in sync with proto/ (${n} files)`
      : `wrote ${n} file(s) from proto/ into schemas/v1/, packages/core/gen/ and shared/doors.json`,
  );
  return 0;
}
