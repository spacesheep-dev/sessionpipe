// SPDX-License-Identifier: Apache-2.0
/** @sessionpipe/core — protocol types, adapters, privacy, outbox, sinks. Zero runtime dependencies. */
export const PROTOCOL_VERSION = 1 as const;
export * as claudePool from "./adapters/claude-code-pool.js";
export * from "./adapters/index.js";
export { editJson } from "./adapters/json-text.js";
export {
  assertConfigWritable,
  type Config,
  DEFAULT_CONFIG,
  type HarnessConfig,
  machineName,
  readConfig,
  type SinkConfig,
  type TokenStore,
  type ToolEventMode,
  type UpdateApplied,
  type UpdateFailure,
  type UpdateRecord,
  writeConfig,
} from "./config.js";
export { type EventContext, makeEvent } from "./events.js";
export {
  AGENT_ID_ENV,
  AGENT_ID_RE,
  ASK_CHAIN_ENV,
  agentId,
  DELEGATED_BY_ENV,
  delegatedBy,
  LAUNCHED_BY_ENV,
  LINEAGE_ENV,
  launchedBy,
  RULE_NAME_RE,
  readHook,
  TRIGGERED_BY_ENV,
  triggeredBy,
  withoutLineage,
} from "./launched-by.js";
export {
  Cursors,
  Outbox,
  type OutboxRef,
  processAlive,
  takeLock,
  takeNamedLock,
  waitNamedLock,
  writeWhole,
} from "./outbox.js";
export { configFile, homeDir, safeId, stateDir, tilde, untilde } from "./paths.js";
export * from "./privacy/index.js";
export { gitFacts, stripCredentials } from "./readers/git.js";
export {
  codexHookPrompts,
  codexInjected,
  codexWords,
  isInjected,
  pairTurns,
  peerAsk,
  readAntigravity,
  readClaude,
  readCodex,
  readGemini,
} from "./readers/transcripts.js";
export { shortId } from "./short-id.js";
export * from "./sinks/index.js";
export { CONFIG_SCHEMAS, problems } from "./trigger-schemas.js";
export * from "./triggers/index.js";
export type * from "./types.js";
export { isUlid, ulid } from "./ulid.js";
