// SPDX-License-Identifier: Apache-2.0
// Data shapes for `sessionpipe top`: pure types shared between the reducer, local
// collector, ANSI renderer, and TTY runner.
import type { Event, LimitWindow } from "@sessionpipe/core";

/** Live state of a session, ordered by urgency (permission first, ended last). */
export type SessionStatus = "permission" | "attention" | "running" | "idle" | "ended";

export interface AttentionInfo {
  id: string;
  kind: string;
  tool?: string;
  message?: string;
  agentId?: string;
  at: number;
  source?: "event" | "daemon" | undefined;
}

export interface ToolActivity {
  tool: string;
  active: boolean;
  ok?: boolean;
  ms?: number;
  error?: string;
  at: number;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  total: number;
  costUsd?: number;
}

export interface EventEntry {
  time: string;
  at: number;
  harness: string;
  session: string;
  type: string;
  summary: string;
}

export interface SessionRow {
  key: string;
  harness: string;
  id: string;
  status: SessionStatus;
  live: boolean;
  /** True when the session has a live OS process reported by a harness registry. */
  registryLive: boolean;
  pid?: number | undefined;
  cwd?: string | undefined;
  project: string;
  repo?: string | undefined;
  branch?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  title?: string | undefined;
  startedAt: number;
  lastAt: number;
  turnStartedAt?: number | undefined;
  lastTurnMs?: number | undefined;
  turns: number;
  lastPrompt?: string | undefined;
  lastAssistant?: string | undefined;
  currentTool?: string | undefined;
  recentTools: ToolActivity[];
  toolCount: number;
  filesChanged: string[];
  attention?: AttentionInfo | undefined;
  subagents: number;
  usage?: TokenUsage | undefined;
  limits?: LimitWindow[] | undefined;
  recentEvents: EventEntry[];
}

export interface DaemonInfo {
  running: boolean;
  pid?: number | undefined;
  version?: string | undefined;
  busy?: string | null | undefined;
  midTurn: string[];
  waiting: string[];
  attentions: { session: string; id: string }[];
  sdk: string[];
}

export interface LiveRegistryRow {
  harness: string;
  id: string;
  live: boolean;
  pid?: number | undefined;
  cwd?: string | undefined;
  repo?: string | undefined;
  branch?: string | undefined;
  model?: string | undefined;
  title?: string | undefined;
  status?: string | undefined;
  startedAt?: number | undefined;
  lastAt?: number | undefined;
  turns?: number | undefined;
}

export type SortMode = "status" | "recent" | "harness";

export interface TopState {
  sessions: Map<string, SessionRow>;
  ticker: EventEntry[];
  daemon: DaemonInfo | null;
  harnessesDetected: string[];
  harnessesHooked: string[];
  selectedKey: string | null;
  harnessFilter: string | null;
  showEnded: boolean;
  expanded: boolean;
  showHelp: boolean;
  sortBy: SortMode;
  now: number;
  machine: string;
  version: string;
}

export type TopAction =
  | { type: "events"; events: readonly Event[]; now: number }
  | { type: "registry"; rows: readonly LiveRegistryRow[]; now: number }
  | { type: "daemon"; daemon: DaemonInfo | null; now: number }
  | { type: "tick"; now: number }
  | { type: "move"; delta: number }
  | { type: "selectEdge"; edge: "first" | "last" }
  | { type: "toggleDetail" }
  | { type: "closeOverlay" }
  | { type: "cycleHarness" }
  | { type: "setHarness"; harness: string | null }
  | { type: "toggleEnded" }
  | { type: "cycleSort" }
  | { type: "toggleHelp" };

export type KeyCommand = { kind: "quit" } | { kind: "action"; action: TopAction };
