// SPDX-License-Identifier: Apache-2.0
// Runtime JSON Schemas for the daemon's local socket protocol (`proto/sessionpipe/v1/local.proto`,
// RFC 0001 §4 step 4). Kept in a separate module from `packages/core/gen/local.ts` (types only)
// so the hook bundle (`dist/hook.js`) stays node-builtins-only while the daemon's socket door
// validates incoming lines against the proto.
import { messageSchema } from "./jsonschema.js";
import type { Descriptors } from "./read.js";

/** `packages/core/gen/local-schemas.ts`: JSON Schemas for LocalRequest and LocalReply. */
export function localSchemasFile(d: Descriptors): string {
  const req = messageSchema(d, d.message("LocalRequest"));
  const rep = messageSchema(d, d.message("LocalReply"));
  return [
    "// SPDX-License-Identifier: Apache-2.0",
    "// GENERATED from proto/sessionpipe/v1/local.proto by tools/doors; do not edit. `npm run schemas` rewrites it.",
    "// JSON Schemas for the daemon's local socket requests and replies.",
    'import type { JsonSchema } from "./schemas.js";',
    "",
    `export const LOCAL_REQUEST_SCHEMA: JsonSchema = ${JSON.stringify(req, null, 2)};`,
    "",
    `export const LOCAL_REPLY_SCHEMA: JsonSchema = ${JSON.stringify(rep, null, 2)};`,
    "",
  ].join("\n");
}
