// SPDX-License-Identifier: Apache-2.0
// `sessionpipe-core/schema`: the protocol's JSON Schemas, a checker for them, and the registry,
// all generated from proto/sessionpipe/v1 (RFC 0001). Zero dependencies; runs anywhere JSON does.
import { LOCAL_REPLY_SCHEMA, LOCAL_REQUEST_SCHEMA } from "../../gen/local-schemas.js";
import { type JsonSchema, SCHEMAS, type SchemaName } from "../../gen/schemas.js";
import { problems } from "./validate.js";

/** The machine's own files' schemas (config.proto: the trigger rules file), published nowhere. */
export { CONFIG_SCHEMAS } from "../../gen/config-schemas.js";
export {
  DOOR_PARENTS,
  DOORS,
  type DoorCli,
  type DoorEntry,
  type DoorField,
  type DoorMcp,
} from "../../gen/doors.js";
export type * from "../../gen/local.js";
export { LOCAL_REPLY_SCHEMA, LOCAL_REQUEST_SCHEMA } from "../../gen/local-schemas.js";
export {
  DATA_ALLOW,
  HARNESS_INFO,
  HARNESS_NAMES,
  type HarnessMeta,
  KNOWN_TYPES,
  PROTOCOL,
  SESSION_KEYS,
  TYPE_TIER,
} from "../../gen/registry.js";
export { type JsonSchema, SCHEMAS, type SchemaName } from "../../gen/schemas.js";
export { problems } from "./validate.js";

/** Every way `value` fails the named schema (`event`, `control-command`, …); empty when it fits. */
export const validate = (name: SchemaName, value: unknown): string[] => problems(SCHEMAS[name], value);

/** Every way `value` fails the local daemon socket request schema (`local.proto`); empty when it fits. */
export const validateLocalRequest = (value: unknown): string[] => problems(LOCAL_REQUEST_SCHEMA, value);

/** Every way `value` fails the local daemon socket reply schema (`local.proto`); empty when it fits. */
export const validateLocalReply = (value: unknown): string[] => problems(LOCAL_REPLY_SCHEMA, value);

/** The schema of one event type's `data`, or undefined for a type the protocol doesn't name. */
export function dataSchema(type: string): JsonSchema | undefined {
  const props = SCHEMAS["event-data"].properties as Record<string, JsonSchema>;
  return Object.hasOwn(props, type) ? props[type] : undefined;
}
