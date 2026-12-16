// SPDX-License-Identifier: Apache-2.0
// The registry: the only place that lists vendors. A new harness is one file here
// plus its fixtures and its row in spec/ADAPTERS.md.
import { acpHarnesses } from "./acp-control.js";
import { antigravity } from "./antigravity.js";
import { findAgy } from "./antigravity-control.js";
import { autopilot } from "./autopilot.js";
import { claudeCode } from "./claude-code.js";
import { findClaude } from "./claude-code-control.js";
import { codex } from "./codex.js";
import { findCodex } from "./codex-control.js";
import { copilotCli } from "./copilot-cli.js";
import { cursor } from "./cursor.js";
import { devin } from "./devin.js";
import { geminiCli } from "./gemini-cli.js";
import { grokBuild } from "./grok-build.js";
import { findGrok } from "./grok-build-control.js";
import { opencode } from "./opencode.js";
import type { Adapter } from "./types.js";

export const ADAPTERS: readonly Adapter[] = [
  claudeCode,
  codex,
  geminiCli,
  antigravity,
  devin,
  grokBuild,
  autopilot,
  cursor,
  copilotCli,
  opencode,
];
export const adapterByName = (name: string): Adapter | undefined => ADAPTERS.find((a) => a.name === name);
export * as acpControl from "./acp-control.js";
export { AG_STALE_PRETOOL, antigravityAnswer } from "./antigravity.js";
export * as antigravityControl from "./antigravity-control.js";
export { AUTOPILOT_EVENTS, autopilotConfigDir, isAutopilotPayload, protocolId } from "./autopilot.js";
export { claudeAccountDirs, claudeAccounts, claudeDirs, notClaudeCode } from "./claude-code.js";
export * as claudeControl from "./claude-code-control.js";
export { codexAccounts } from "./codex.js";
export * as codexControl from "./codex-control.js";
export { COPILOT_EVENTS, copilotHome } from "./copilot-cli.js";
export { CURSOR_EVENTS, cursorConfigDir, cursorDataDir, isCursorPayload } from "./cursor.js";
export { DEVIN_EVENTS, devinConfigDir, devinDataDir, readDevinChain } from "./devin.js";
export { GROK_EVENTS, grokHome, isGrokPayload } from "./grok-build.js";
export * as grokControl from "./grok-build-control.js";
export {
  deniedNote,
  fitReply,
  JOB_TIMEOUT_MS,
  jobEnv,
  type Login,
  REPLY_MAX,
  type Reading,
  type RunOptions,
  type RunResult,
  runHeadless,
} from "./headless.js";
export {
  OPENCODE_EVENTS,
  OPENCODE_MARKER,
  opencodeConfigDir,
  opencodeDataDir,
  readOpenCodeSession,
  renderOpenCodePlugin,
} from "./opencode.js";

/** How many harnesses a pairing request or a hello lists at most (control-pair.json,
 *  control-hello.json). */
export const HELLO_HARNESSES_MAX = 20;

/** The harnesses a control daemon here can drive headlessly (CONTROL.md §6): each whose
 *  CLI is installed on this machine, and every ACP agent that is. What `control pair`
 *  and every hello advertise: the four with their own drivers first, then the ACP
 *  agents in the registry's order, at most HELLO_HARNESSES_MAX of them. */
export function drivableHarnesses(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    ...(findClaude(env) ? ["claude-code"] : []),
    ...(findCodex(env) ? ["codex"] : []),
    ...(findAgy(env) ? ["antigravity"] : []),
    ...(findGrok(env) ? ["grok-build"] : []),
    ...acpHarnesses(env),
  ].slice(0, HELLO_HARNESSES_MAX);
}
export type {
  Adapter,
  AdapterEvent,
  BackfillRow,
  FactsState,
  HookCommand,
  HookInput,
  HookResult,
  InstallReport,
  SessionFacts,
  TranscriptRead,
  Turn,
} from "./types.js";
export { antigravity, autopilot, claudeCode, codex, copilotCli, cursor, devin, geminiCli, grokBuild, opencode };
