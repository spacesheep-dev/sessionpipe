// SPDX-License-Identifier: Apache-2.0
// The generator's own rules, on small protos compiled for the test: what it refuses, and the
// shapes the wire protos don't use yet (a map of words, a float with a ceiling). The parity tests
// cover the rest through the real proto. Together they keep tools/doors at the 100 % rule.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { build, lint } from "../src/buf.js";
import { adaptersTableDoc, protocolEventsDoc } from "../src/docs.js";
import { buildDoors } from "../src/doors.js";
import { messageSchema, schemaFiles } from "../src/jsonschema.js";
import { run } from "../src/main.js";
import { Descriptors, enumWordByNumber, eventTypes, firstSentence, kindOf, typeTiers } from "../src/read.js";
import { registryFile } from "../src/registry.js";
import { typesFile } from "../src/types.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const protoDir = path.join(root, "proto");

/** A buf module of one file, `sessionpipe/v1/test.proto`, beside our options and the vendored rules. */
function compile(body: string, { options = true } = {}): Descriptors {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sp-doors-"));
  writeFileSync(path.join(dir, "buf.yaml"), "version: v2\nmodules:\n  - path: .\n");
  for (const sub of ["buf", "google", "sessionpipe/v1/options.proto"])
    cpSync(path.join(protoDir, sub), path.join(dir, sub), { recursive: true });
  const imports = options
    ? 'import "buf/validate/validate.proto";\nimport "google/api/field_behavior.proto";\nimport "google/protobuf/struct.proto";\nimport "sessionpipe/v1/options.proto";\n'
    : "";
  writeFileSync(
    path.join(dir, "sessionpipe/v1/test.proto"),
    `syntax = "proto3";\npackage sessionpipe.v1;\n${imports}${body}`,
  );
  if (!options) rmSync(path.join(dir, "sessionpipe/v1/options.proto"));
  return new Descriptors(build({ root, protoDir: dir }));
}
const message = (d: Descriptors, name: string) => d.message(name);

describe("buf", () => {
  it("a binary that isn't there is an error; a failed lint says buf's words", () => {
    // Without a shell (every platform but Windows), spawning a path that isn't there is ENOENT.
    expect(() => build({ root, buf: path.join(root, "no-such-buf"), platform: "linux" })).toThrow(/ENOENT/);
    // Windows runs buf.cmd through a shell; from a root with no node_modules the shell reports it missing, on every OS.
    const bare = mkdtempSync(path.join(os.tmpdir(), "sp-doors-bare-"));
    expect(() => build({ root: bare, protoDir, platform: "win32", env: process.env })).toThrow(/buf build failed/);
    const dir = mkdtempSync(path.join(os.tmpdir(), "sp-doors-lint-"));
    writeFileSync(path.join(dir, "buf.yaml"), "version: v2\nmodules:\n  - path: .\nlint:\n  use:\n    - COMMENTS\n");
    writeFileSync(path.join(dir, "x.proto"), 'syntax = "proto3";\npackage x.v1;\nmessage Uncommented {}\n');
    expect(() => lint({ root, protoDir: dir })).toThrow(/buf lint failed/);
  });
});

describe("reading the descriptors", () => {
  it("refuses a descriptor set without the options it reads", () => {
    expect(() => compile("message Plain { string a = 1; }", { options: false })).toThrow(
      /no extension sessionpipe.v1.format/,
    );
  });
  it("names a message the proto hasn't got", () => {
    expect(() => compile("message Here {}").message("Elsewhere")).toThrow(/no message sessionpipe.v1.Elsewhere/);
  });
  it("an event type's data keys arrive by tier; a field below its message's tier is refused; an unfiltered type has no list", () => {
    const d = compile(
      "message A { option (sessionpipe.v1.tier) = 1; string x = 1; string y = 2 [(sessionpipe.v1.at_tier) = 3]; }\n" +
        "message Raw { option (sessionpipe.v1.tier) = 3; option (sessionpipe.v1.unfiltered) = true; }\n" +
        'message EventData { A a = 1 [json_name = "a.b"]; Raw raw = 2; }\n' +
        "message Session { string id = 1; int64 seq = 2; }\nenum HarnessName { HARNESS_NAME_UNSPECIFIED = 0; HARNESS_NAME_X = 1; }",
    );
    expect(eventTypes(d)).toEqual({ "a.b": { tier: 1, allow: { 1: ["x"], 3: ["y"] } }, raw: { tier: 3, allow: null } });
    expect(typeTiers(d)).toEqual({ "a.b": 1, raw: 3 });
    expect(registryFile(d)).toContain('"a.b": { 1: ["x"], 3: ["y"] },');
    expect(registryFile(d)).not.toContain('"raw": {');
    expect(registryFile(d)).toContain('export const SESSION_KEYS = ["id", "seq"] as const;');
    expect(registryFile(d)).toContain('export const HARNESS_NAMES = ["x"] as const;');
    const low = compile(
      "message B { option (sessionpipe.v1.tier) = 2; string x = 1 [(sessionpipe.v1.at_tier) = 1]; }\nmessage EventData { B b = 1; }",
    );
    expect(() => eventTypes(low)).toThrow(/B.x: at_tier 1 is below the message's tier 2/);
  });
  it("every event type needs a tier on its message", () => {
    expect(() => typeTiers(compile("message NoTier {}\nmessage EventData { NoTier a = 1; }"))).toThrow(
      /EventData.a: no tier/,
    );
    expect(() => typeTiers(compile("message EventData { string a = 1; }"))).toThrow(/EventData.a: no tier/);
  });
  it("a map's kind is its value's: a word, a message or a scalar", () => {
    const d = compile(
      "enum Kind { KIND_UNSPECIFIED = 0; KIND_A = 1; }\nmessage M {}\nmessage Maps { map<string, string> s = 1; map<string, Kind> e = 2; map<string, M> m = 3; }",
    );
    const [s, e, m] = message(d, "Maps").fields;
    expect(kindOf(s!)).toEqual({ scalar: 9 });
    expect("enum" in kindOf(e!)).toBe(true);
    expect("message" in kindOf(m!)).toBe(true);
    expect(messageSchema(d, message(d, "Maps"))).toEqual({
      type: "object",
      properties: {
        s: { type: "object", propertyNames: { type: "string" }, additionalProperties: { type: "string" } },
        e: { type: "object", propertyNames: { type: "string" }, additionalProperties: { type: "string", enum: ["a"] } },
        m: {
          type: "object",
          propertyNames: { type: "string" },
          additionalProperties: { type: "object", properties: {} },
        },
      },
    });
    expect(typesFile(d, ["test"])).toContain(
      "  s?: Record<string, string> | undefined;\n  e?: Record<string, Kind> | undefined;\n  m?: Record<string, M> | undefined;",
    );
  });
});

describe("a types module of its own", () => {
  it("imports what another proto file defines, from the module it names, and refuses to guess one", () => {
    const d = compile(
      "// A message.\nmessage M {\n  // A format.\n  Format f = 1;\n  // A value.\n  google.protobuf.Value v = 2;\n}",
    );
    expect(() => typesFile(d, ["test"])).toThrow("test: names Format from another file; say where from");
    const text = typesFile(d, ["test"], { about: "Local shapes.", from: "./v1.js" });
    expect(text).toContain('// Local shapes.\n\nimport type { Format } from "./v1.js";\n');
    expect(text).toContain("  f?: Format | undefined;\n");
  });
});

describe("what the generators refuse or haven't a shape for yet", () => {
  it("a bytes field has no JSON Schema and no TypeScript type here", () => {
    const d = compile("message B { bytes raw = 1; }");
    expect(() => messageSchema(d, message(d, "B"))).toThrow(/no JSON Schema for a BYTES field/);
    expect(() => typesFile(d, ["test"])).toThrow(/no TypeScript type for a BYTES field/);
  });
  it("gt and lt rules are refused: the wire says gte and lte", () => {
    const gt = compile("message N { int32 n = 1 [(buf.validate.field).int32.gt = 0]; }");
    expect(() => messageSchema(gt, message(gt, "N"))).toThrow(/a gt rule has no JSON Schema/);
    const lt = compile("message N { double n = 1 [(buf.validate.field).double.lt = 1]; }");
    expect(() => messageSchema(lt, message(lt, "N"))).toThrow(/a lt rule has no JSON Schema/);
  });
  it("a float or double with a ceiling, and a 32-bit float type", () => {
    const d = compile(
      "message F { double d = 1 [(buf.validate.field).double.lte = 5]; float f = 2 [(buf.validate.field).float.gte = 1]; double plain = 3; }",
    );
    expect(messageSchema(d, message(d, "F"))).toEqual({
      type: "object",
      properties: { d: { type: "number", maximum: 5 }, f: { type: "number", minimum: 1 }, plain: { type: "number" } },
    });
    expect(typesFile(d, ["test"])).toContain(
      "  d?: number | undefined;\n  f?: number | undefined;\n  plain?: number | undefined;",
    );
  });
});

describe("the schemas command", () => {
  it("writes, checks, reports each kind of drift, and removes a file no longer generated", () => {
    const fake = mkdtempSync(path.join(os.tmpdir(), "sp-doors-root-"));
    cpSync(protoDir, path.join(fake, "proto"), { recursive: true });
    symlinkSync(path.join(root, "node_modules"), path.join(fake, "node_modules"));
    const log: string[] = [];
    const error: string[] = [];
    const io = { log: (s: string) => log.push(s), error: (s: string) => error.push(s) };
    expect(run({ root: fake, check: true, ...io })).toBe(1);
    expect(error.filter((l) => l.endsWith(": missing"))).toHaveLength(31);
    expect(run({ root: fake, check: false, ...io })).toBe(0);
    expect(existsSync(path.join(fake, "packages/core/gen/v1.ts"))).toBe(true);
    expect(existsSync(path.join(fake, "shared/doors.json"))).toBe(true);
    expect(existsSync(path.join(fake, "website/src/generated/cli-commands.md"))).toBe(true);
    expect(readFileSync(path.join(fake, "schemas/v1/event.json"), "utf8")).toBe(
      readFileSync(path.join(root, "schemas/v1/event.json"), "utf8"),
    );
    expect(run({ root: fake, check: true, ...io })).toBe(0);
    writeFileSync(path.join(fake, "schemas/v1/event.json"), "{}\n");
    rmSync(path.join(fake, "packages/core/gen/v1.ts"));
    writeFileSync(path.join(fake, "schemas/v1/extra.json"), "{}\n");
    error.length = 0;
    expect(run({ root: fake, check: true, ...io })).toBe(1);
    expect(error).toEqual([
      "packages/core/gen/v1.ts: missing",
      "schemas/v1/event.json: out of date",
      "schemas/v1/extra.json: committed but no longer generated",
      "\n3 generated file(s) differ from the proto. Run: npm run schemas",
    ]);
    expect(run({ root: fake, check: false, ...io })).toBe(0);
    expect(existsSync(path.join(fake, "schemas/v1/extra.json"))).toBe(false);
    expect(run({ root: fake, check: true, ...io })).toBe(0);
    expect(log.at(-1)).toMatch(/in sync with proto\/ \(31 files\)/);
    // Six runs of the generator over a copied tree: about five seconds on a Windows
    // runner, where the default 5 s limit failed it twice in one day (2026-11-11).
  }, 30_000);
  // Making a symbolic link to a file needs a privilege on Windows.
  it.skipIf(process.platform === "win32")(
    "a symbolic link where a generated file or its folder goes is refused, not read or written through",
    () => {
      const outside = mkdtempSync(path.join(os.tmpdir(), "sp-doors-outside-"));
      writeFileSync(path.join(outside, "victim.json"), "mine\n");
      writeFileSync(path.join(outside, "victim.ts"), "mine\n");
      const io = { log: () => {}, error: () => {} };
      const fake = (): string => {
        const dir = mkdtempSync(path.join(os.tmpdir(), "sp-doors-link-"));
        cpSync(protoDir, path.join(dir, "proto"), { recursive: true });
        symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
        return dir;
      };
      // The schemas folder itself.
      const folder = fake();
      mkdirSync(path.join(folder, "schemas"));
      symlinkSync(outside, path.join(folder, "schemas/v1"));
      for (const check of [true, false])
        expect(() => run({ root: folder, check, ...io })).toThrow(`${path.join("schemas", "v1")} is a symbolic link`);
      // A stale schema (one the proto no longer makes, which a write would delete).
      const stale = fake();
      mkdirSync(path.join(stale, "schemas/v1"), { recursive: true });
      symlinkSync(path.join(outside, "victim.json"), path.join(stale, "schemas/v1/extra.json"));
      expect(() => run({ root: stale, check: false, ...io })).toThrow(/extra\.json is a symbolic link/);
      // A generated schema, the types file, and a folder on the way to it.
      const schema = fake();
      mkdirSync(path.join(schema, "schemas/v1"), { recursive: true });
      symlinkSync(path.join(outside, "victim.json"), path.join(schema, "schemas/v1/event.json"));
      expect(() => run({ root: schema, check: false, ...io })).toThrow(/event\.json is a symbolic link/);
      const types = fake();
      mkdirSync(path.join(types, "packages/core/gen"), { recursive: true });
      symlinkSync(path.join(outside, "victim.ts"), path.join(types, "packages/core/gen/v1.ts"));
      expect(() => run({ root: types, check: false, ...io })).toThrow(/v1\.ts is a symbolic link/);
      const parent = fake();
      mkdirSync(path.join(parent, "packages/core"), { recursive: true });
      symlinkSync(outside, path.join(parent, "packages/core/gen"));
      expect(() => run({ root: parent, check: false, ...io })).toThrow(/gen is a symbolic link/);
      expect(readFileSync(path.join(outside, "victim.json"), "utf8")).toBe("mine\n");
      expect(readFileSync(path.join(outside, "victim.ts"), "utf8")).toBe("mine\n");
      expect(existsSync(path.join(outside, "v1.ts"))).toBe(false);
    },
    30_000,
  );
  it("on this repository, with the default output, everything is in sync", () => {
    expect(run({ root, check: true })).toBe(0);
  });
  it("schemaFiles names every file under schemas/v1", () => {
    const d = new Descriptors(build({ root }));
    expect(Object.keys(schemaFiles(d))).toHaveLength(18);
  });
});

describe("doors and generated docs", () => {
  it("extracts first sentences, refuses invalid enum numbers, and checks required CLI options", () => {
    expect(firstSentence("First sentence. Second sentence.")).toBe("First sentence.");
    expect(firstSentence("Single sentence")).toBe("Single sentence");

    const d = compile(
      "enum HarnessName { HARNESS_NAME_UNSPECIFIED = 0; HARNESS_NAME_TINY = 1; }\n" +
        "// Raw <tag> outside `<code_tag>`.\n" +
        "message Empty { option (sessionpipe.v1.tier) = 0; }\n" +
        "message Bare { option (sessionpipe.v1.tier) = 0; }\n" +
        "message EventData { Empty empty = 1; Bare bare = 2; }\n" +
        "message PingRequest { string bare = 1; bool json = 2 [(google.api.field_behavior) = REQUIRED, (sessionpipe.v1.cli_only) = true]; }\n" +
        "message PingResponse {}\n" +
        'service TinyService { rpc Ping(PingRequest) returns (PingResponse) { option (sessionpipe.v1.doors) = DOOR_CLI; option (sessionpipe.v1.doors) = DOOR_MCP; option (sessionpipe.v1.cli_name) = "ping"; option (sessionpipe.v1.cli_usage) = "ping"; } }',
    );
    const doorEnum = d.registry.getEnum("sessionpipe.v1.Door")!;
    expect(() => enumWordByNumber(doorEnum, d, 0)).toThrow(/no wire word/);
    expect(() => enumWordByNumber(doorEnum, d, 99)).toThrow(/no wire word/);

    const table = buildDoors(d, ["test"]);
    expect(table.doors[0]?.doors).toEqual(["cli", "mcp"]);
    expect(table.doors[0]?.input_schema).toMatchObject({
      properties: { bare: { type: "string" } },
      required: ["json"],
    });
    expect(table.doors[0]?.mcp?.input_schema).toEqual({
      type: "object",
      properties: { bare: { type: "string" } },
      additionalProperties: false,
    });
    expect(protocolEventsDoc(d)).toContain("| `empty` | 0 | _none_ | Raw &lt;tag&gt; outside `<code_tag>`. |");
    expect(adaptersTableDoc(d)).toContain("| `tiny` | tiny |  |  |  |");

    const cliOnlyDefault = compile(
      "message BRequest {}\nmessage BResponse {}\n" +
        'service BareService { rpc B(BRequest) returns (BResponse) { option (sessionpipe.v1.cli_name) = "b"; option (sessionpipe.v1.cli_usage) = "b"; } }',
    );
    expect(buildDoors(cliOnlyDefault, ["test"]).doors[0]?.doors).toEqual(["cli"]);

    const missing = compile(
      "message ARequest {}\nmessage AResponse {}\nservice BadService { rpc A(ARequest) returns (AResponse); }",
    );
    expect(() => buildDoors(missing, ["test"])).toThrow(/cli_name and cli_usage options are required/);
  });
});
