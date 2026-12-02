// SPDX-License-Identifier: Apache-2.0
// Website reference tables generated from proto/sessionpipe/v1/*.proto (RFC 0001 §7, step 6):
// event types, privacy tier allow-lists, harness registry, and CLI/MCP commands. Committed under
// `website/src/generated/` and verified in CI by `npm run schemas -- --check`.
import type { DescMessage } from "@bufbuild/protobuf";
import { buildDoors } from "./doors.js";
import { type Descriptors, eventTypes, fileComments, firstSentence, harnessInfos, kindOf, wireName } from "./read.js";

const GENERATED_BANNER =
  "<!-- GENERATED from proto/sessionpipe/v1/*.proto by tools/doors; do not edit. Run `npm run schemas`. -->";

const escapeHtmlOutsideCode = (s: string): string =>
  s
    .split(/(`[^`]*`)/g)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/</g, "&lt;").replace(/>/g, "&gt;")))
    .join("");

const cell = (s: string): string => escapeHtmlOutsideCode(s).replace(/\|/g, "&#124;").replace(/\n+/g, " ").trim();

/** `website/src/generated/protocol-events.md`: event vocabulary table from events.proto. */
export function protocolEventsDoc(d: Descriptors): string {
  const ed = d.message("EventData");
  const types = eventTypes(d);
  const rows: string[] = [
    GENERATED_BANNER,
    "",
    "| Event | Tier | Fields | Description |",
    "| --- | ---: | --- | --- |",
  ];
  for (const f of ed.fields) {
    const name = wireName(f);
    const info = types[name]!;
    const m = (kindOf(f) as { message: DescMessage }).message;
    const notes = fileComments(m.file);
    const msgIdx = m.file.messages.indexOf(m);
    const desc = firstSentence(notes.get(`4.${msgIdx}`) ?? "");
    const fields =
      info.allow === null
        ? "_unfiltered (whole payload)_"
        : Object.entries(info.allow)
            .sort(([a], [b]) => Number(a) - Number(b))
            .flatMap(([tier, keys]) => keys.map((k) => (Number(tier) > info.tier ? `\`${k}\` (T${tier})` : `\`${k}\``)))
            .join(", ") || "_none_";
    rows.push(`| \`${name}\` | ${info.tier} | ${cell(fields)} | ${cell(desc)} |`);
  }
  return `${rows.join("\n")}\n`;
}

/** `website/src/generated/privacy-tiers.md`: cumulative tier matrix from events.proto. */
export function privacyTiersDoc(d: Descriptors): string {
  const types = eventTypes(d);
  const byTier: Record<number, string[]> = { 0: [], 1: [], 2: [], 3: [] };
  for (const [name, info] of Object.entries(types)) {
    byTier[info.tier]!.push(`\`${name}\``);
    if (info.allow) {
      for (const [tierStr, keys] of Object.entries(info.allow)) {
        const t = Number(tierStr);
        if (t > info.tier && keys.length) byTier[t]!.push(`\`${name}\` (+${keys.map((k) => `\`${k}\``).join(", ")})`);
      }
    }
  }
  const rows: string[] = [GENERATED_BANNER, "", "| Tier | Added event types and fields |", "| ---: | --- |"];
  for (const tier of [0, 1, 2, 3]) {
    rows.push(`| ${tier} | ${cell(byTier[tier]!.join(", "))} |`);
  }
  return `${rows.join("\n")}\n`;
}

/** `website/src/generated/adapters-table.md`: harness registry table from HarnessName in events.proto. */
export function adaptersTableDoc(d: Descriptors): string {
  const rows: string[] = [
    GENERATED_BANNER,
    "",
    "| Name | Harness | Observation | Config | Description |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const h of harnessInfos(d)) {
    rows.push(
      `| \`${h.name}\` | ${cell(h.label)} | ${cell(h.hook_kind)} | ${h.config ? `\`${cell(h.config)}\`` : ""} | ${cell(h.description)} |`,
    );
  }
  return `${rows.join("\n")}\n`;
}

/** `website/src/generated/cli-commands.md`: CLI commands and MCP tools from service protos. */
export function cliCommandsDoc(d: Descriptors): string {
  const table = buildDoors(d);
  const publicDoors = table.doors.filter((x) => !x.cli.internal);
  const mcp = table.doors.filter((x) => x.mcp !== null);
  const rows: string[] = [
    GENERATED_BANNER,
    "",
    "### CLI commands",
    "",
    "| Command | Group | Doors | `--json` | Summary |",
    "| --- | --- | --- | :---: | --- |",
  ];
  for (const entry of publicDoors) {
    rows.push(
      `| \`sessionpipe ${cell(entry.cli.name)}\` | ${cell(entry.cli.group ?? "")} | ${entry.doors.join(", ")} | ${entry.cli.supports_json ? "yes" : ""} | ${cell(entry.summary)} |`,
    );
  }
  rows.push(
    "",
    "### MCP tools (`sessionpipe mcp`)",
    "",
    "| Tool | Method | Read-only | Summary |",
    "| --- | --- | :---: | --- |",
  );
  for (const entry of mcp) {
    rows.push(
      `| \`${entry.mcp!.name}\` | \`${entry.id}\` | ${entry.mcp!.read_only ? "yes" : "no"} | ${cell(entry.summary)} |`,
    );
  }
  return `${rows.join("\n")}\n`;
}

/** All generated website reference Markdown files, by repository path. */
export function docFiles(d: Descriptors): Record<string, string> {
  return {
    "website/src/generated/protocol-events.md": protocolEventsDoc(d),
    "website/src/generated/privacy-tiers.md": privacyTiersDoc(d),
    "website/src/generated/adapters-table.md": adaptersTableDoc(d),
    "website/src/generated/cli-commands.md": cliCommandsDoc(d),
  };
}
