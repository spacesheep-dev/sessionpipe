// SPDX-License-Identifier: Apache-2.0
// The command surface table (RFC 0001 §3–§4, step 3): reads every service RPC defined in
// proto/sessionpipe/v1/*_service.proto and generates `shared/doors.json` and
// `packages/core/gen/doors.ts`. The CLI door (`--help`, usage lines), the MCP door (`tools/list`,
// input schema validation), and the website docs all read this one table.
import type { DescMessage } from "@bufbuild/protobuf";
import { messageSchema } from "./jsonschema.js";
import { type Descriptors, enumWordByNumber, fileComments, firstSentence, wireName } from "./read.js";

/** Service proto files that define the command surface, in display order. */
export const SERVICE_FILES: readonly string[] = [
  "client_service",
  "sink_service",
  "control_service",
  "pool_service",
  "agent_service",
  "trigger_service",
];

export interface DoorMcp {
  name: string;
  read_only: boolean;
  destructive: boolean;
  idempotent: boolean;
  /** Strict input schema with CLI-only formatting flags stripped (`additionalProperties: false`). */
  input_schema: Record<string, unknown>;
}

export interface DoorCli {
  name: string;
  usage: string;
  group: string | null;
  replaces: string[];
  internal: boolean;
  supports_json: boolean;
}

export interface DoorField {
  name: string;
  description: string;
  required: boolean;
  positional: boolean;
  flag: string | null;
  secret: boolean;
  cli_only: boolean;
}

export interface DoorEntry {
  id: string;
  service: string;
  method: string;
  summary: string;
  description: string;
  doors: ("cli" | "mcp" | "socket")[];
  daemon: boolean;
  cli: DoorCli;
  errors: string[];
  mcp: DoorMcp | null;
  fields: DoorField[];
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
}

export interface DoorsTable {
  protocol: 1;
  doors: DoorEntry[];
  /** Parent noun usage lines synthesized for command groups that have subcommands only (`sink`, `control`). */
  parents: Record<string, string>;
}

/** Attach proto field comments as JSON Schema `description` strings for CLI and MCP tool inputs. */
function describedSchema(d: Descriptors, m: DescMessage, forMcp = false): Record<string, unknown> {
  const base = messageSchema(d, m);
  const notes = fileComments(m.file);
  const msgIdx = m.file.messages.indexOf(m);
  const props = base.properties as Record<string, Record<string, unknown>>;
  const enriched: Record<string, Record<string, unknown>> = {};
  const excluded = new Set<string>();
  m.fields.forEach((f, j) => {
    const key = wireName(f);
    if (forMcp && d.cliOnly(f)) {
      excluded.add(key);
      return;
    }
    const desc = firstSentence(notes.get(`4.${msgIdx}.2.${j}`) ?? "");
    enriched[key] = desc ? { ...props[key], description: desc } : { ...props[key] };
  });
  const out: Record<string, unknown> = { ...base, properties: enriched };
  if (Array.isArray(out.required)) {
    const req = (out.required as string[]).filter((k) => !excluded.has(k));
    if (req.length) out.required = req;
    else delete out.required;
  }
  if (forMcp) out.additionalProperties = false;
  return out;
}

/** Extract CLI/MCP field metadata from a request message. */
function requestFields(d: Descriptors, m: DescMessage): DoorField[] {
  const notes = fileComments(m.file);
  const msgIdx = m.file.messages.indexOf(m);
  return m.fields.map((f, j) => ({
    name: wireName(f),
    description: firstSentence(notes.get(`4.${msgIdx}.2.${j}`) ?? ""),
    required: d.required(f),
    positional: d.positional(f),
    flag: d.flag(f) ?? null,
    secret: d.secret(f),
    cli_only: d.cliOnly(f),
  }));
}

/** Build the complete doors table from the compiled service protos. */
export function buildDoors(d: Descriptors, files: readonly string[] = SERVICE_FILES): DoorsTable {
  const doorEnum = d.registry.getEnum("sessionpipe.v1.Door")!;
  const errorEnum = d.registry.getEnum("sessionpipe.v1.ErrorCode")!;
  const entries: DoorEntry[] = [];
  const bareNames = new Set<string>();
  const subcommands = new Map<string, string[]>();

  for (const name of files) {
    const file = d.registry.getFile(`sessionpipe/v1/${name}.proto`)!;
    const notes = fileComments(file);
    file.services.forEach((svc, si) => {
      svc.methods.forEach((m, mi) => {
        const rawDoors = d.doors(m);
        const doorNames = (rawDoors.length ? rawDoors.map((n) => enumWordByNumber(doorEnum, d, n)) : ["cli"]) as (
          | "cli"
          | "mcp"
          | "socket"
        )[];
        const cliName = d.cliName(m);
        const cliUsage = d.cliUsage(m);
        if (!cliName || !cliUsage)
          throw new Error(`${svc.name}.${m.name}: cli_name and cli_usage options are required`);
        const rawComment = notes.get(`6.${si}.2.${mi}`) ?? "";
        const description = rawComment
          .split("\n")
          .map((l) => l.replace(/^ ?/, "").trim())
          .filter(Boolean)
          .join(" ");
        const summary = firstSentence(rawComment);
        const errors = d.errors(m).map((n) => enumWordByNumber(errorEnum, d, n));
        const mcp: DoorMcp | null = doorNames.includes("mcp")
          ? {
              name: cliName.replace(/ /g, "_"),
              read_only: d.mcpReadOnly(m),
              destructive: d.mcpDestructive(m),
              idempotent: d.mcpIdempotent(m),
              input_schema: describedSchema(d, m.input, true),
            }
          : null;
        entries.push({
          id: `${svc.name}.${m.name}`,
          service: svc.name,
          method: m.name,
          summary,
          description,
          doors: doorNames,
          daemon: d.daemon(m),
          cli: {
            name: cliName,
            usage: cliUsage,
            group: d.cliGroup(m) ?? null,
            replaces: d.replaces(m),
            internal: d.internal(m),
            supports_json: d.supportsJson(m),
          },
          errors,
          mcp,
          fields: requestFields(d, m.input),
          input_schema: describedSchema(d, m.input),
          output_schema: messageSchema(d, m.output),
        });
        const parts = cliName.split(" ");
        if (parts.length === 1) bareNames.add(parts[0]!);
        else {
          const parent = parts[0]!;
          const sub = parts[1]!;
          const list = subcommands.get(parent) ?? [];
          if (!list.includes(sub)) list.push(sub);
          subcommands.set(parent, list);
        }
      });
    });
  }

  const parents: Record<string, string> = {};
  for (const [parent, subs] of subcommands) {
    if (!bareNames.has(parent))
      parents[parent] = `${parent} ${subs.join("|")} (use --help after a subcommand for its options)`;
  }

  return { protocol: 1, doors: entries, parents };
}

/** `shared/doors.json` as formatted JSON. */
export const doorsJsonFile = (d: Descriptors, files: readonly string[] = SERVICE_FILES): string =>
  `${JSON.stringify(buildDoors(d, files), null, 2)}\n`;

/** `packages/core/gen/doors.ts` as a zero-dependency typed TypeScript module. */
export function doorsModuleFile(d: Descriptors, files: readonly string[] = SERVICE_FILES): string {
  const table = buildDoors(d, files);
  return [
    "// SPDX-License-Identifier: Apache-2.0",
    "// GENERATED from proto/sessionpipe/v1/*_service.proto by tools/doors; do not edit. `npm run schemas` rewrites it.",
    "// The command surface table compiled into the bundle for CLI, MCP, and docs.",
    'import type { JsonSchema } from "./schemas.js";',
    "",
    "export interface DoorMcp {",
    "  readonly name: string;",
    "  readonly read_only: boolean;",
    "  readonly destructive: boolean;",
    "  readonly idempotent: boolean;",
    "  readonly input_schema: JsonSchema;",
    "}",
    "",
    "export interface DoorCli {",
    "  readonly name: string;",
    "  readonly usage: string;",
    "  readonly group: string | null;",
    "  readonly replaces: readonly string[];",
    "  readonly internal: boolean;",
    "  readonly supports_json: boolean;",
    "}",
    "",
    "export interface DoorField {",
    "  readonly name: string;",
    "  readonly description: string;",
    "  readonly required: boolean;",
    "  readonly positional: boolean;",
    "  readonly flag: string | null;",
    "  readonly secret: boolean;",
    "  readonly cli_only: boolean;",
    "}",
    "",
    "export interface DoorEntry {",
    "  readonly id: string;",
    "  readonly service: string;",
    "  readonly method: string;",
    "  readonly summary: string;",
    "  readonly description: string;",
    '  readonly doors: readonly ("cli" | "mcp" | "socket")[];',
    "  readonly daemon: boolean;",
    "  readonly cli: DoorCli;",
    "  readonly errors: readonly string[];",
    "  readonly mcp: DoorMcp | null;",
    "  readonly fields: readonly DoorField[];",
    "  readonly input_schema: JsonSchema;",
    "  readonly output_schema: JsonSchema;",
    "}",
    "",
    `export const DOORS: readonly DoorEntry[] = ${JSON.stringify(table.doors, null, 2)};`,
    "",
    `export const DOOR_PARENTS: Readonly<Record<string, string>> = ${JSON.stringify(table.parents, null, 2)};`,
    "",
  ].join("\n");
}
