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
  type CanonicalFolder,
  canonicalFolder,
  changeExcludeFolders,
  compileSinkFolderFilter,
  type ExcludeChangeItem,
  type ExcludeChangeResult,
  type ExclusionVerdict,
  expandFolder,
  type FolderEnv,
  type FolderValidation,
  isBroadExcludeFolder,
  isFolderPathShape,
  isFolderWithin,
  isSessionExcluded,
  MAX_EXCLUDE_FOLDER_LEN,
  MAX_EXCLUDE_FOLDERS,
  type NormalizedFolder,
  normalizeFolderPath,
  type RealPathResult,
  type SinkFolderFilter,
  validateExcludeFolder,
} from "./folders.js";
export {
  ASK_CHAIN_ENV,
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
export { configFile, homeDir, realPath, resolveRealPath, safeId, stateDir, tilde, untilde } from "./paths.js";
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
export {
  type CaptureSessionOriginInput,
  captureSessionOrigin,
  createOriginCache,
  MAX_PARENT_DEPTH,
  type OriginCache,
  type RecordedOrigin,
  resolveSessionRootCwd,
  type SessionCwdResolution,
} from "./session-origin.js";
export { shortId } from "./short-id.js";
export * from "./sinks/index.js";
export { CONFIG_SCHEMAS, problems } from "./trigger-schemas.js";
export * from "./triggers/index.js";
export type * from "./types.js";
export { isUlid, ulid } from "./ulid.js";
