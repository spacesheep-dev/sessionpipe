// SPDX-License-Identifier: Apache-2.0
// Conformance fixtures, two checks:
//  1. Shape: every expected event in conformance/harness/** fits the protocol's JSON
//     Schemas (wildcards "*" substituted), and every delivery scenario parses.
//     This runs from M1 on, so a fixture can never contradict the schema.
//  2. Behaviour: when sessionpipe-conformance is built (M2+), every adapter fixture
//     is run through core's adapter and the events compared.
// Exits non-zero on any miss.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { envelope } from "./lib/envelope.mjs";
import { refuseLink, walkFiles as walk } from "./lib/walk.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// A symbolic link under conformance/ is an error (scripts/lib/walk.mjs): nothing outside is read.
const harness = walk(path.join(root, "conformance/harness")).filter((f) => f.endsWith(".json"));
const delivery = walk(path.join(root, "conformance/delivery")).filter((f) => f.endsWith(".json"));
if (!harness.length && !delivery.length) {
  console.log("conformance: no fixtures yet");
  process.exit(0);
}

const schemaMod = path.join(root, "packages/core/dist/schema.js");
if (!existsSync(schemaMod)) {
  console.error("conformance: build @sessionpipe/core first (npm run build)");
  process.exit(1);
}
const S = await import(pathToFileURL(schemaMod).href);

let failed = 0;
const rows = [];
for (const f of harness) {
  const rel = path.relative(root, f);
  const problems = [];
  // A fixture that is not JSON, or not the shape below, is a FAIL row, never a crash.
  let fx = null;
  try {
    fx = JSON.parse(readFileSync(f, "utf8"));
  } catch (e) {
    problems.push(`not JSON: ${e.message}`);
  }
  if (fx === null || typeof fx !== "object") {
    if (!problems.length) problems.push("not an object");
    failed++;
    rows.push([rel, "FAIL", problems.join(" | ")]);
    continue;
  }
  if (!fx.input || typeof fx.input.stdin !== "string" || !Array.isArray(fx.input.argv))
    problems.push("input.{argv,stdin} missing");
  // An empty `expect` is a payload the adapter must report nothing for; check 2 holds it to that.
  if (!Array.isArray(fx.expect)) problems.push("expect missing");
  for (const [i, e] of (Array.isArray(fx.expect) ? fx.expect : []).entries()) {
    if (e === null || typeof e !== "object") {
      problems.push(`expect[${i}] is not an object`);
      continue;
    }
    let ev;
    try {
      ev = envelope(e, S.TYPE_TIER);
    } catch (err) {
      problems.push(`expect[${i}] envelope: ${err.message}`);
      continue;
    }
    const envelopeProblems = S.validate("event", ev);
    if (envelopeProblems.length) problems.push(`expect[${i}] envelope: ${envelopeProblems.join("; ")}`);
    const dataSchema = S.dataSchema(e.type);
    if (dataSchema) {
      const dataProblems = S.problems(dataSchema, e.data);
      if (dataProblems.length) problems.push(`expect[${i}] data for ${e.type}: ${dataProblems.join("; ")}`);
    }
  }
  if (problems.length) failed++;
  rows.push([rel, problems.length ? "FAIL" : "ok", problems.join(" | ")]);
}
for (const f of delivery) {
  const rel = path.relative(root, f);
  try {
    const j = JSON.parse(readFileSync(f, "utf8"));
    if (!j.name || !Array.isArray(j.steps) || !j.steps.length) throw new Error("needs name and steps[]");
    rows.push([rel, "ok", ""]);
  } catch (e) {
    failed++;
    rows.push([rel, "FAIL", String(e.message)]);
  }
}

// Trigger scenarios (spec/CONTROL.md §14): every file parses and names its spec and its cases.
// What each case holds is checked by packages/core/test/trigger-fixtures.test.ts, and by an engine.
for (const f of walk(path.join(root, "conformance/triggers")).filter((f) => f.endsWith(".json"))) {
  const rel = path.relative(root, f);
  try {
    const j = JSON.parse(readFileSync(f, "utf8"));
    if (typeof j.spec !== "string" || !Array.isArray(j.cases) || !j.cases.length)
      throw new Error("needs spec and cases[]");
    if (j.cases.some((c) => !c || (typeof c.name !== "string" && typeof c.pattern !== "string")))
      throw new Error("every case needs a name");
    rows.push([rel, "ok", ""]);
  } catch (e) {
    failed++;
    rows.push([rel, "FAIL", String(e.message)]);
  }
}

// Control vectors: every signed message fits control.json (the receiver's envelope
// fields aside), and every command a vector expects to verify fits control-command.json,
// as every key a vector expects to enroll fits control-key.json.
const vectors = walk(path.join(root, "conformance/control-vectors")).filter((f) => f.endsWith(".json"));
// The receiver's envelope fields aside: a vector carries only what the device signed and sent.
const carried = {
  ...S.SCHEMAS.control,
  required: S.SCHEMAS.control.required.filter((k) => !["id", "at", "expires_at"].includes(k)),
};
for (const f of vectors) {
  const rel = path.relative(root, f);
  const problems = [];
  try {
    const v = JSON.parse(readFileSync(f, "utf8"));
    if (!v.name || !v.input || !v.expect || typeof v.expect.ok !== "boolean")
      problems.push("needs name, input, expect.ok");
    if (v.input?.signed) {
      const shape = S.problems(carried, v.input.signed);
      // Broken vectors may break the command, never the envelope's own types.
      if (shape.length && typeof v.input.signed.cmd === "string" && v.input.signed.cmd.length <= 12_000)
        problems.push(`signed: ${shape.join("; ")}`);
      if (v.expect.ok) {
        const c = S.validate("control-command", JSON.parse(v.input.signed.cmd));
        if (c.length) problems.push(`cmd: ${c.join("; ")}`);
      }
    } else if (v.input?.proof) {
      // Like a command: a broken vector may bring a key no machine takes, but a key a
      // vector expects to enroll fits control-key.json.
      if (v.expect.ok && S.validate("control-key", v.input.key).length)
        problems.push("key does not fit control-key.json");
    } else problems.push("input needs signed or proof");
  } catch (e) {
    problems.push(String(e.message));
  }
  if (problems.length) failed++;
  rows.push([rel, problems.length ? "FAIL" : "ok", problems.join(" | ")]);
}

const sinkExcludeFile = path.join(root, "conformance/sender-sink-exclude-folder.json");
refuseLink(sinkExcludeFile);
if (existsSync(sinkExcludeFile)) {
  const rel = path.relative(root, sinkExcludeFile);
  try {
    const j = JSON.parse(readFileSync(sinkExcludeFile, "utf8"));
    if (
      typeof j.spec !== "string" ||
      !j.spec ||
      !Array.isArray(j.sinks) ||
      !j.sinks.length ||
      !Array.isArray(j.steps) ||
      !j.steps.length
    ) {
      throw new Error("needs spec, non-empty sinks[], and non-empty steps[]");
    }
    const sinkNames = new Set();
    for (const [i, s] of j.sinks.entries()) {
      if (!s || typeof s !== "object" || typeof s.name !== "string" || !s.name || !/^[A-Za-z0-9_.-]+$/.test(s.name))
        throw new Error(`sinks[${i}] needs a safe non-empty name`);
      if (sinkNames.has(s.name)) throw new Error(`duplicate sink name "${s.name}"`);
      sinkNames.add(s.name);
      if (typeof s.tier !== "number" || !Number.isInteger(s.tier) || s.tier < 0 || s.tier > 3)
        throw new Error(`sinks[${i}].tier must be 0..3`);
      if (typeof s.pii !== "boolean") throw new Error(`sinks[${i}].pii must be boolean`);
      if (
        s.exclude_folders !== undefined &&
        (!Array.isArray(s.exclude_folders) || s.exclude_folders.some((d) => typeof d !== "string"))
      )
        throw new Error(`sinks[${i}].exclude_folders must be string[]`);
    }
    if (j.dirs !== undefined && (!Array.isArray(j.dirs) || j.dirs.some((d) => typeof d !== "string")))
      throw new Error("dirs must be string[]");
    if (
      j.symlinks !== undefined &&
      (!Array.isArray(j.symlinks) ||
        j.symlinks.some((l) => !l || typeof l.link !== "string" || typeof l.target !== "string"))
    )
      throw new Error("symlinks must be {link, target}[]");
    const SUPPORTED_PLATFORMS = new Set(["darwin", "linux", "win32"]);
    const STEP_KEYS = new Set(["name", "append", "set_exclude_folders", "reset_cursors", "expect"]);
    const APPEND_KEYS = new Set(["session", "seq", "type", "cwd", "parent_id", "harness"]);
    const isKnownSinkKey = (k) => {
      if (sinkNames.has(k)) return true;
      const idx = k.lastIndexOf("_");
      return idx > 0 && sinkNames.has(k.slice(0, idx)) && SUPPORTED_PLATFORMS.has(k.slice(idx + 1));
    };
    for (const [i, step] of j.steps.entries()) {
      if (!step || typeof step !== "object" || Array.isArray(step) || typeof step.name !== "string" || !step.name)
        throw new Error(`steps[${i}] needs a non-empty name`);
      for (const k of Object.keys(step)) {
        if (!STEP_KEYS.has(k)) throw new Error(`steps[${i}] has unknown key "${k}"`);
      }
      if (step.append !== undefined) {
        if (!Array.isArray(step.append)) throw new Error(`steps[${i}].append must be an array`);
        for (const [evIdx, ev] of step.append.entries()) {
          if (
            !ev ||
            typeof ev !== "object" ||
            Array.isArray(ev) ||
            typeof ev.session !== "string" ||
            !ev.session ||
            typeof ev.seq !== "number" ||
            !Number.isInteger(ev.seq) ||
            ev.seq < 0 ||
            typeof ev.type !== "string" ||
            !ev.type
          ) {
            throw new Error(`steps[${i}].append[${evIdx}] needs session, non-negative integer seq, and type`);
          }
          for (const k of Object.keys(ev)) {
            if (!APPEND_KEYS.has(k)) throw new Error(`steps[${i}].append[${evIdx}] has unknown key "${k}"`);
          }
          if (ev.cwd !== undefined && typeof ev.cwd !== "string")
            throw new Error(`steps[${i}].append[${evIdx}].cwd must be a string`);
          if (ev.parent_id !== undefined && typeof ev.parent_id !== "string")
            throw new Error(`steps[${i}].append[${evIdx}].parent_id must be a string`);
          if (ev.harness !== undefined && typeof ev.harness !== "string")
            throw new Error(`steps[${i}].append[${evIdx}].harness must be a string`);
        }
      }
      if (step.set_exclude_folders !== undefined) {
        if (
          !step.set_exclude_folders ||
          typeof step.set_exclude_folders !== "object" ||
          Array.isArray(step.set_exclude_folders)
        )
          throw new Error(`steps[${i}].set_exclude_folders must be an object`);
        for (const [k, v] of Object.entries(step.set_exclude_folders)) {
          if (!sinkNames.has(k)) throw new Error(`steps[${i}].set_exclude_folders references unknown sink "${k}"`);
          if (!Array.isArray(v) || v.some((d) => typeof d !== "string"))
            throw new Error(`steps[${i}].set_exclude_folders.${k} must be string[]`);
        }
      }
      if (step.reset_cursors !== undefined) {
        if (
          !Array.isArray(step.reset_cursors) ||
          step.reset_cursors.some((k) => typeof k !== "string" || !sinkNames.has(k))
        )
          throw new Error(`steps[${i}].reset_cursors must name declared sinks`);
      }
      if (!step.expect || typeof step.expect !== "object" || Array.isArray(step.expect))
        throw new Error(`steps[${i}].expect must be an object`);
      for (const [k, v] of Object.entries(step.expect)) {
        if (!isKnownSinkKey(k)) throw new Error(`steps[${i}].expect references unknown sink "${k}"`);
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
          throw new Error(`steps[${i}].expect.${k} must be string[]`);
      }
    }
    rows.push([rel, "ok", ""]);
  } catch (e) {
    failed++;
    rows.push([rel, "FAIL", String(e.message)]);
  }
}

// Behaviour, once the runner exists.
const runner = path.join(root, "packages/conformance/dist/index.js");
let ran = false;
if (existsSync(runner)) {
  const mod = await import(pathToFileURL(runner).href);
  if (typeof mod.runAdapterFixtures === "function") {
    ran = true;
    const result = await mod.runAdapterFixtures(harness);
    console.log(result.table);
    if (result.failed) failed += result.failed;
  }
}

// A fixture's name and its error are a contributor's words: no control character reaches the terminal.
const shown = (s) => s.replace(/\p{Cc}/gu, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
const w = Math.max(...rows.map((r) => r[0].length));
for (const [f, s, why] of rows) console.log(`${s.padEnd(4)} ${shown(f).padEnd(w)} ${shown(why)}`);
console.log(
  `conformance: ${rows.length} fixture(s) checked against the schema${ran ? " and the adapters" : " (adapters land in M2)"}, ${failed} failed`,
);
process.exitCode = failed ? 1 : 0;
