// SPDX-License-Identifier: Apache-2.0
// Typed daemon socket door (RFC 0001 §4, step 4): decodes and validates line-delimited
// JSON messages against `proto/sessionpipe/v1/local.proto` (`LOCAL_REQUEST_SCHEMA` and
// `LOCAL_REPLY_SCHEMA`). Kept outside `local.ts` so `dist/hook.js` stays zero-dependency.
import { type LocalReply, type LocalRequest, validateLocalReply, validateLocalRequest } from "@sessionpipe/core/schema";

export type DecodeLocalResult = { ok: true; request: LocalRequest } | { ok: false; error: string; problems: string[] };

/** Parse and validate one JSON line from the daemon's local socket against `local.proto`. */
export function decodeLocalRequest(line: string): DecodeLocalResult {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${(e as Error).message}`, problems: ["invalid JSON"] };
  }
  const issues = validateLocalRequest(raw);
  if (issues.length) return { ok: false, error: `invalid local socket request: ${issues[0]}`, problems: issues };
  return { ok: true, request: raw as LocalRequest };
}

/** Serialize one typed reply line for the daemon's local socket. */
export function encodeLocalReply(reply: LocalReply): string {
  return `${JSON.stringify(reply)}\n`;
}

/** Validate a reply object against `local.proto` (used by tests and contract checks). */
export function checkLocalReply(reply: unknown): string[] {
  return validateLocalReply(reply);
}
