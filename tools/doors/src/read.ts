// SPDX-License-Identifier: Apache-2.0
// Reading the descriptors: the registry, our options and protovalidate's rules as plain data, and
// the few derivations every generator shares (a field's key on the wire, an enum's words, the
// tier of each event type, harness metadata, and source comments). Nothing here knows about
// JSON Schema or TypeScript.
import {
  createFileRegistry,
  type DescEnum,
  type DescEnumValue,
  type DescExtension,
  type DescField,
  type DescFile,
  type DescMessage,
  type DescMethod,
  type FileRegistry,
  fromBinary,
  getExtension,
  hasExtension,
  type Message,
  type ScalarType,
} from "@bufbuild/protobuf";
import { reflect } from "@bufbuild/protobuf/reflect";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";

/** protovalidate's rules for one field, as plain data: only the fields that were SET, 64-bit
 *  numbers as `number`, a oneof as `{case, value}`. Only the rules the proto uses are typed. */
export interface FieldRules {
  type?:
    | { case: "string"; value: { const?: string; minLen?: number; maxLen?: number; pattern?: string } }
    | { case: "bool"; value: { const?: boolean } }
    | { case: IntCase; value: NumberRules }
    | { case: "double" | "float"; value: NumberRules }
    | { case: "repeated"; value: { minItems?: number; maxItems?: number; unique?: boolean; items?: FieldRules } }
    | { case: "map"; value: { maxPairs?: number; keys?: FieldRules; values?: FieldRules } };
}
export type IntCase =
  | "int32"
  | "int64"
  | "uint32"
  | "uint64"
  | "sint32"
  | "sint64"
  | "fixed32"
  | "fixed64"
  | "sfixed32"
  | "sfixed64";
export interface NumberRules {
  const?: number;
  in?: number[];
  greaterThan?: { case: "gte" | "gt"; value: number };
  lessThan?: { case: "lte" | "lt"; value: number };
}
export const INT_CASES: ReadonlySet<string> = new Set<IntCase>([
  "int32",
  "int64",
  "uint32",
  "uint64",
  "sint32",
  "sint64",
  "fixed32",
  "fixed64",
  "sfixed32",
  "sfixed64",
]);

/** `Format` in options.proto. */
export const DATE_TIME = 1;
export const URI = 2;
const REQUIRED = 2; // google.api.FieldBehavior.REQUIRED

const EXTENSIONS = {
  behavior: "google.api.field_behavior",
  rules: "buf.validate.field",
  format: "sessionpipe.v1.format",
  nullable: "sessionpipe.v1.nullable",
  defaultJson: "sessionpipe.v1.default_json",
  secret: "sessionpipe.v1.secret",
  positional: "sessionpipe.v1.positional",
  flag: "sessionpipe.v1.flag",
  cliOnly: "sessionpipe.v1.cli_only",
  open: "sessionpipe.v1.open",
  strict: "sessionpipe.v1.strict",
  either: "sessionpipe.v1.either",
  tier: "sessionpipe.v1.tier",
  atTier: "sessionpipe.v1.at_tier",
  unfiltered: "sessionpipe.v1.unfiltered",
  word: "sessionpipe.v1.word",
  harnessLabel: "sessionpipe.v1.harness_label",
  harnessConfig: "sessionpipe.v1.harness_config",
  harnessHookKind: "sessionpipe.v1.harness_hook_kind",
  doors: "sessionpipe.v1.doors",
  daemon: "sessionpipe.v1.daemon",
  cliName: "sessionpipe.v1.cli_name",
  cliUsage: "sessionpipe.v1.cli_usage",
  cliGroup: "sessionpipe.v1.cli_group",
  replaces: "sessionpipe.v1.replaces",
  internal: "sessionpipe.v1.internal",
  supportsJson: "sessionpipe.v1.supports_json",
  errors: "sessionpipe.v1.errors",
  mcpReadOnly: "sessionpipe.v1.mcp_read_only",
  mcpDestructive: "sessionpipe.v1.mcp_destructive",
  mcpIdempotent: "sessionpipe.v1.mcp_idempotent",
} as const;

/** A dynamic message (no generated class) as plain data: set fields only, bigints as numbers. */
function plain(registry: FileRegistry, msg: Message): Record<string, unknown> {
  const r = reflect(registry.getMessage(msg.$typeName)!, msg);
  const value = (v: unknown): unknown =>
    v && typeof v === "object" && "$typeName" in v
      ? plain(registry, v as Message)
      : typeof v === "bigint"
        ? Number(v)
        : v;
  const raw = msg as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const f of r.fields) {
    if (f.oneof) continue;
    const v = raw[f.localName];
    if (f.fieldKind === "list") {
      if ((v as unknown[]).length) out[f.localName] = (v as unknown[]).map(value);
    } else if (r.isSet(f)) out[f.localName] = value(v);
  }
  for (const o of r.oneofs) {
    const c = raw[o.localName] as { case?: string; value?: unknown };
    if (c.case) out[o.localName] = { case: c.case, value: value(c.value) };
  }
  return out;
}

/** One FileDescriptorSet (the bytes `buf build` wrote) and the readers for its options. */
export class Descriptors {
  readonly registry: FileRegistry;
  private readonly ext: Record<keyof typeof EXTENSIONS, DescExtension>;

  constructor(bytes: Uint8Array) {
    this.registry = createFileRegistry(fromBinary(FileDescriptorSetSchema, bytes));
    const ext = {} as Record<keyof typeof EXTENSIONS, DescExtension>;
    for (const [key, name] of Object.entries(EXTENSIONS) as [keyof typeof EXTENSIONS, string][]) {
      const e = this.registry.getExtension(name);
      if (!e) throw new Error(`descriptors: no extension ${name}`);
      ext[key] = e;
    }
    this.ext = ext;
  }

  private get<T>(options: Message | undefined, key: keyof typeof EXTENSIONS): T | undefined {
    const e = this.ext[key];
    return options && hasExtension(options, e) ? (getExtension(options, e) as T) : undefined;
  }

  /** The message `sessionpipe.v1.<name>`; throws when the proto has none. */
  message(name: string): DescMessage {
    const m = this.registry.getMessage(`sessionpipe.v1.${name}`);
    if (!m) throw new Error(`descriptors: no message sessionpipe.v1.${name}`);
    return m;
  }

  rules(f: DescField): FieldRules | undefined {
    const m = this.get<Message>(f.proto.options, "rules");
    return m && (plain(this.registry, m) as FieldRules);
  }
  required(f: DescField): boolean {
    return (this.get<number[]>(f.proto.options, "behavior") ?? []).includes(REQUIRED);
  }
  format(f: DescField): number | undefined {
    return this.get<number>(f.proto.options, "format");
  }
  nullable(f: DescField): boolean {
    return this.get<boolean>(f.proto.options, "nullable") ?? false;
  }
  defaultJson(f: DescField): string | undefined {
    return this.get<string>(f.proto.options, "defaultJson");
  }
  secret(f: DescField): boolean {
    return this.get<boolean>(f.proto.options, "secret") ?? false;
  }
  positional(f: DescField): boolean {
    return this.get<boolean>(f.proto.options, "positional") ?? false;
  }
  flag(f: DescField): string | undefined {
    return this.get<string>(f.proto.options, "flag");
  }
  cliOnly(f: DescField): boolean {
    return this.get<boolean>(f.proto.options, "cliOnly") ?? false;
  }
  open(m: DescMessage): boolean {
    return this.get<boolean>(m.proto.options, "open") ?? false;
  }
  strict(m: DescMessage): boolean {
    return this.get<boolean>(m.proto.options, "strict") ?? false;
  }
  either(m: DescMessage): boolean {
    return this.get<boolean>(m.proto.options, "either") ?? false;
  }
  tier(m: DescMessage): number | undefined {
    return this.get<number>(m.proto.options, "tier");
  }
  atTier(f: DescField): number | undefined {
    return this.get<number>(f.proto.options, "atTier");
  }
  unfiltered(m: DescMessage): boolean {
    return this.get<boolean>(m.proto.options, "unfiltered") ?? false;
  }
  word(v: DescEnumValue): string | undefined {
    return this.get<string>(v.proto.options, "word");
  }
  harnessLabel(v: DescEnumValue): string | undefined {
    return this.get<string>(v.proto.options, "harnessLabel");
  }
  harnessConfig(v: DescEnumValue): string | undefined {
    return this.get<string>(v.proto.options, "harnessConfig");
  }
  harnessHookKind(v: DescEnumValue): string | undefined {
    return this.get<string>(v.proto.options, "harnessHookKind");
  }
  doors(m: DescMethod): number[] {
    return this.get<number[]>(m.proto.options, "doors") ?? [];
  }
  daemon(m: DescMethod): boolean {
    return this.get<boolean>(m.proto.options, "daemon") ?? false;
  }
  cliName(m: DescMethod): string | undefined {
    return this.get<string>(m.proto.options, "cliName");
  }
  cliUsage(m: DescMethod): string | undefined {
    return this.get<string>(m.proto.options, "cliUsage");
  }
  cliGroup(m: DescMethod): string | undefined {
    return this.get<string>(m.proto.options, "cliGroup");
  }
  replaces(m: DescMethod): string[] {
    return this.get<string[]>(m.proto.options, "replaces") ?? [];
  }
  internal(m: DescMethod): boolean {
    return this.get<boolean>(m.proto.options, "internal") ?? false;
  }
  supportsJson(m: DescMethod): boolean {
    return this.get<boolean>(m.proto.options, "supportsJson") ?? false;
  }
  errors(m: DescMethod): number[] {
    return this.get<number[]>(m.proto.options, "errors") ?? [];
  }
  mcpReadOnly(m: DescMethod): boolean {
    return this.get<boolean>(m.proto.options, "mcpReadOnly") ?? false;
  }
  mcpDestructive(m: DescMethod): boolean {
    return this.get<boolean>(m.proto.options, "mcpDestructive") ?? false;
  }
  mcpIdempotent(m: DescMethod): boolean {
    return this.get<boolean>(m.proto.options, "mcpIdempotent") ?? false;
  }
}

/** The leading comment on each message, enum, field, enum value, service or method, by source path. */
export function fileComments(file: DescFile): Map<string, string> {
  const out = new Map<string, string>();
  for (const loc of file.proto.sourceCodeInfo!.location) {
    const c = loc.leadingComments.trim();
    if (c) out.set(loc.path.join("."), c);
  }
  return out;
}

/** First sentence of a proto comment, cleaned to one line. */
export function firstSentence(comment: string): string {
  const oneLine = comment
    .split("\n")
    .map((l) => l.replace(/^ ?/, "").trim())
    .filter(Boolean)
    .join(" ");
  const end = oneLine.indexOf(". ");
  return end >= 0 ? oneLine.slice(0, end + 1) : oneLine;
}

/** What a field holds, whatever its cardinality: a message, an enum or a scalar. */
export type Kind = { message: DescMessage } | { enum: DescEnum } | { scalar: ScalarType };
export function kindOf(f: DescField): Kind {
  switch (f.fieldKind) {
    case "message":
      return { message: f.message };
    case "enum":
      return { enum: f.enum };
    case "scalar":
      return { scalar: f.scalar };
    case "list":
      return f.listKind === "message"
        ? { message: f.message }
        : f.listKind === "enum"
          ? { enum: f.enum }
          : { scalar: f.scalar };
    case "map":
      return f.mapKind === "message"
        ? { message: f.message }
        : f.mapKind === "enum"
          ? { enum: f.enum }
          : { scalar: f.scalar };
  }
}

/** Protobuf's default JSON name for a field: underscores dropped, the next letter capitalised. */
const camel = (s: string): string => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
/** The key on the wire: the proto field name, unless `json_name` says otherwise (EventData's dotted types). */
export const wireName = (f: DescField): string => (f.jsonName === camel(f.name) ? f.name : f.jsonName);

const snake = (s: string): string => s.replace(/(?<!^)(?=[A-Z])/g, "_").toUpperCase();
/** An enum's words on the wire: each value but the zero one, as `word` says or lowercase without the prefix. */
export function enumWords(desc: DescEnum, d: Descriptors): string[] {
  const prefix = `${snake(desc.name)}_`;
  return desc.values.filter((v) => v.number !== 0).map((v) => d.word(v) ?? v.name.replace(prefix, "").toLowerCase());
}

/** One enum value's wire word by its numeric value. */
export function enumWordByNumber(desc: DescEnum, d: Descriptors, num: number): string {
  const prefix = `${snake(desc.name)}_`;
  const v = desc.values.find((x) => x.number === num);
  if (!v || v.number === 0) throw new Error(`${desc.name}: no wire word for enum value ${num}`);
  return d.word(v) ?? v.name.replace(prefix, "").toLowerCase();
}

/** Metadata for one harness from the `HarnessName` enum in events.proto. */
export interface HarnessInfo {
  name: string;
  label: string;
  config: string;
  hook_kind: string;
  description: string;
}

/** Every registered harness with its display metadata from `HarnessName` in events.proto. */
export function harnessInfos(d: Descriptors): HarnessInfo[] {
  const e = d.registry.getEnum("sessionpipe.v1.HarnessName")!;
  const notes = fileComments(e.file);
  const enumIdx = e.file.enums.indexOf(e);
  const prefix = `${snake(e.name)}_`;
  const out: HarnessInfo[] = [];
  e.values.forEach((v, j) => {
    if (v.number === 0) return;
    const name = d.word(v) ?? v.name.replace(prefix, "").toLowerCase();
    const description = firstSentence(notes.get(`5.${enumIdx}.2.${j}`) ?? "");
    out.push({
      name,
      label: d.harnessLabel(v) ?? name,
      config: d.harnessConfig(v) ?? "",
      hook_kind: d.harnessHookKind(v) ?? "",
      description,
    });
  });
  return out;
}

/** One event type as the sender's filter needs it: its lowest tier, and which of its data keys arrive
 *  at each tier (cumulative in the filter: tier 1 adds to tier 0's). `null` for a type carried whole. */
export interface EventTypeInfo {
  tier: number;
  allow: Record<number, string[]> | null;
}

/** Every event type by its JSON name, in EventData's order: EventData's fields' messages' `tier`,
 *  `unfiltered` and their fields' `at_tier`. */
export function eventTypes(d: Descriptors): Record<string, EventTypeInfo> {
  const out: Record<string, EventTypeInfo> = {};
  for (const f of d.message("EventData").fields) {
    const kind = kindOf(f);
    const tier = "message" in kind ? d.tier(kind.message) : undefined;
    if (tier === undefined) throw new Error(`EventData.${f.name}: no tier option on its message`);
    const m = (kind as { message: DescMessage }).message;
    let allow: Record<number, string[]> | null = null;
    if (!d.unfiltered(m)) {
      allow = { [tier]: [] };
      for (const g of m.fields) {
        const at = d.atTier(g) ?? tier;
        if (at < tier) throw new Error(`${m.name}.${g.name}: at_tier ${at} is below the message's tier ${tier}`);
        allow[at] ??= [];
        allow[at].push(wireName(g));
      }
    }
    out[wireName(f)] = { tier, allow };
  }
  return out;
}

/** The tier each event type is carried at, by the type's JSON name. */
export const typeTiers = (d: Descriptors): Record<string, number> =>
  Object.fromEntries(Object.entries(eventTypes(d)).map(([t, i]) => [t, i.tier]));
