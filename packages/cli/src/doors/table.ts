// SPDX-License-Identifier: Apache-2.0
// The CLI and MCP doors read their command table from proto-generated DOORS
// (proto/sessionpipe/v1/*_service.proto → packages/core/gen/doors.ts, RFC 0001 §4).
import { DOOR_PARENTS, DOORS, type DoorEntry } from "@sessionpipe/core/schema";

/** Expand the proto usage table into `{ [command]: usageLine }` for `usage.ts` and `cli.ts`. */
export function usageTable(harnesses: readonly string[]): Record<string, string> {
  const flags = harnesses.map((h) => `--${h}`).join(" ");
  const out: Record<string, string> = { ...DOOR_PARENTS };
  for (const d of DOORS) {
    const line = d.cli.usage.replaceAll("{harnesses}", flags);
    out[d.cli.name] = line;
    for (const alias of d.cli.replaces) out[alias] = line.replace(d.cli.name, alias);
  }
  return out;
}

/** The longest command these arguments name that has a usage line, as the words to type
 *  for its help; "" when they name none. */
export function helpFor(args: readonly string[]): string {
  const usage = usageTable([]);
  for (let n = Math.min(args.length, 3); n > 0; n--) {
    const name = args.slice(0, n).join(" ");
    if (usage[name]) return name;
  }
  return "";
}

/** Look up one door entry by its `Service.Method` identifier. */
export function doorById(id: string): DoorEntry | undefined {
  return DOORS.find((d) => d.id === id);
}

/** Look up the door entry matching the longest CLI command prefix in `args`. */
export function doorFor(args: readonly string[]): DoorEntry | undefined {
  for (let n = Math.min(args.length, 3); n > 0; n--) {
    const name = args.slice(0, n).join(" ");
    const hit = DOORS.find((d) => d.cli.name === name || d.cli.replaces.includes(name));
    if (hit) return hit;
  }
  return undefined;
}

/** Every door exposed over the MCP stdio server, in proto definition order. */
export function mcpDoors(): readonly DoorEntry[] {
  return DOORS.filter((d) => d.mcp !== null);
}
