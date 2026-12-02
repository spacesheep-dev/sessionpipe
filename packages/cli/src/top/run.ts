// SPDX-License-Identifier: Apache-2.0
// Interactive TTY and one-shot snapshot runner for `sessionpipe top`. Separates
// terminal I/O behind `TopRuntime` so the whole lifecycle — alternate screen buffer,
// resize, raw-mode keys, clean signal/EOF teardown, error isolation, and snapshot modes
// — is deterministic and testable.
import os from "node:os";
import { machineName, readConfig } from "@sessionpipe/core";
import { Refusal } from "../refusal.js";
import { clean, type Ui } from "../style.js";
import { KeyParser } from "./keys.js";
import { renderTop } from "./render.js";
import { detectHarnesses, type TopPollResult, TopSource } from "./source.js";
import { createTopState, reduceTopState, snapshotJson } from "./state.js";
import type { KeyCommand } from "./types.js";

export const ENTER_ALT = "\x1b[?1049h\x1b[?25l";
export const SHOW_CURSOR = "\x1b[?25h";
export const EXIT_ALT = "\x1b[?1049l";
export const LEAVE_ALT = `${SHOW_CURSOR}${EXIT_ALT}`;
export const DEFAULT_INTERVAL_MS = 500;
export const MIN_INTERVAL_MS = 100;
export const ESC_FLUSH_MS = 50;

export interface TopOptions {
  once: boolean;
  json: boolean;
  activeOnly: boolean;
  harness: string | null;
  intervalMs: number;
}

/** Parse CLI arguments after `top` (with `--no-color` already removed by cli.ts). */
export function parseTopArgs(argv: readonly string[]): TopOptions {
  let once = false;
  let json = false;
  let activeOnly = false;
  let harness: string | null = null;
  let intervalMs = DEFAULT_INTERVAL_MS;

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--once") {
      once = true;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--active") {
      activeOnly = true;
    } else if (a === "--harness" || a === "-H") {
      const next = argv[++i];
      if (!next || next.startsWith("-"))
        throw new Refusal("--harness requires a harness name", "sessionpipe top --help");
      harness = next;
    } else if (a === "--interval") {
      const raw = argv[++i];
      const n = Number(raw);
      if (!raw || !Number.isInteger(n) || n < MIN_INTERVAL_MS)
        throw new Refusal(
          `--interval must be a whole number of milliseconds (>= ${MIN_INTERVAL_MS})`,
          "sessionpipe top --help",
        );
      intervalMs = n;
    } else {
      throw new Refusal(`unknown option "${a}"`, "sessionpipe top --help");
    }
  }
  return { once, json, activeOnly, harness, intervalMs };
}

/** Wrap a rendered frame with cursor-home and per-line clear to prevent flicker. */
export function formatFrame(frame: string): string {
  return `\x1b[H${frame
    .split("\n")
    .map((line) => `${line}\x1b[K`)
    .join("\n")}\x1b[J`;
}

export interface TopRuntime {
  write: (s: string) => void;
  say: (s: string) => void;
  out: (s: string) => void;
  isTTY: boolean;
  stdinTTY: boolean;
  columns: () => number;
  rows: () => number;
  setRawMode?: (raw: boolean) => void;
  onData: (fn: (chunk: Buffer | string) => void) => () => void;
  onEnd?: (fn: () => void) => () => void;
  onResize: (fn: () => void) => () => void;
  onSignal: (fn: () => void) => () => void;
  onInterval: (fn: () => void, ms: number) => () => void;
  onTimeout?: (fn: () => void, ms: number) => () => void;
  now: () => number;
  poll: (now: number) => Promise<TopPollResult>;
  machine: string;
  version: string;
  harnessesDetected: string[];
  harnessesHooked: string[];
}

export interface ProcessStreams {
  stdin?: {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => unknown;
    resume: () => unknown;
    pause: () => unknown;
    on: (ev: "data" | "end" | "close", fn: (chunk: Buffer | string) => void) => unknown;
    off: (ev: "data" | "end" | "close", fn: (chunk: Buffer | string) => void) => unknown;
  };
  stdout?: {
    columns?: number | undefined;
    rows?: number | undefined;
    write: (s: string) => unknown;
    on: (ev: "resize", fn: () => void) => unknown;
    off: (ev: "resize", fn: () => void) => unknown;
  };
  proc?: {
    on: (ev: "SIGINT" | "SIGTERM" | "SIGHUP" | "SIGWINCH", fn: () => void) => unknown;
    off: (ev: "SIGINT" | "SIGTERM" | "SIGHUP" | "SIGWINCH", fn: () => void) => unknown;
  };
  platform?: NodeJS.Platform;
  source?: TopSource;
}

export function processTopRuntime(o: {
  state: string;
  version: string;
  say: (s?: string) => void;
  out: (s?: string) => void;
  tty: boolean;
  columns?: number | undefined;
  streams?: ProcessStreams;
}): TopRuntime {
  const cfg = readConfig();
  const source = o.streams?.source ?? new TopSource({ state: o.state });
  const { detected, hooked } = detectHarnesses();
  const stdin = o.streams?.stdin ?? process.stdin;
  const stdout = o.streams?.stdout ?? process.stdout;
  const proc = o.streams?.proc ?? process;
  const platform = o.streams?.platform ?? process.platform;
  return {
    write: (s) => void stdout.write(s),
    say: (s) => o.say(s),
    out: (s) => o.out(s),
    isTTY: o.tty,
    stdinTTY: !!stdin.isTTY,
    columns: () => (stdout.columns || o.columns || 80) - 1,
    rows: () => stdout.rows || 28,
    ...(stdin.isTTY && typeof stdin.setRawMode === "function"
      ? { setRawMode: (raw: boolean) => void stdin.setRawMode?.(raw) }
      : {}),
    onData: (fn) => {
      stdin.resume();
      stdin.on("data", fn);
      return () => {
        stdin.off("data", fn);
        stdin.pause();
      };
    },
    onEnd: (fn) => {
      const done = () => fn();
      stdin.on("end", done);
      stdin.on("close", done);
      return () => {
        stdin.off("end", done);
        stdin.off("close", done);
      };
    },
    onResize: (fn) => {
      stdout.on("resize", fn);
      if (platform !== "win32") proc.on("SIGWINCH", fn);
      return () => {
        stdout.off("resize", fn);
        if (platform !== "win32") proc.off("SIGWINCH", fn);
      };
    },
    onSignal: (fn) => {
      proc.on("SIGINT", fn);
      proc.on("SIGTERM", fn);
      if (platform !== "win32") proc.on("SIGHUP", fn);
      return () => {
        proc.off("SIGINT", fn);
        proc.off("SIGTERM", fn);
        if (platform !== "win32") proc.off("SIGHUP", fn);
      };
    },
    onInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      return () => clearInterval(id);
    },
    onTimeout: (fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    now: () => Date.now(),
    poll: (now) => source.poll(now),
    machine: machineName(cfg, os.hostname()),
    version: o.version,
    harnessesDetected: detected,
    harnessesHooked: hooked,
  };
}

function applyPoll(
  state: ReturnType<typeof createTopState>,
  poll: TopPollResult,
  now: number,
): ReturnType<typeof createTopState> {
  let next = reduceTopState(state, { type: "events", events: poll.events, now });
  next = reduceTopState(next, { type: "registry", rows: poll.registry, now });
  next = reduceTopState(next, { type: "daemon", daemon: poll.daemon, now });
  return next;
}

/** Run `sessionpipe top`. Returns once the snapshot is written or the interactive UI exits. */
export async function topMain(argv: readonly string[], ui: Ui, rt: TopRuntime): Promise<void> {
  const opts = parseTopArgs(argv);
  const startNow = rt.now();
  let state = createTopState({
    machine: rt.machine,
    version: rt.version,
    now: startNow,
    harnessesDetected: rt.harnessesDetected,
    harnessesHooked: rt.harnessesHooked,
    harnessFilter: opts.harness,
    showEnded: !opts.activeOnly,
  });

  state = applyPoll(state, await rt.poll(startNow), startNow);

  if (opts.json) {
    rt.out(JSON.stringify(snapshotJson(state), null, 2));
    return;
  }

  const interactive = !opts.once && rt.isTTY && rt.stdinTTY;
  if (!interactive) {
    const width = rt.isTTY ? Math.max(30, rt.columns()) : 100;
    rt.say(renderTop(state, ui, { width, interactive: false }));
    return;
  }

  const draw = (): void => {
    const raw = renderTop(state, ui, {
      width: Math.max(30, rt.columns()),
      height: Math.max(10, rt.rows()),
      interactive: true,
    });
    // Enforce the same output boundary as cli.ts: strip every escape/control/bidi sequence
    // except style.ts's own SGR colours before framing for the terminal.
    rt.write(formatFrame(clean(raw, { breaks: true, colour: true })));
  };

  const safeDraw = (): void => {
    try {
      draw();
    } catch {}
  };

  let polling = false;
  let closed = false;
  let restored = false;
  let cancelEsc: (() => void) | null = null;
  const cleanups: (() => void)[] = [];
  const parser = new KeyParser();
  const scheduleTimeout =
    rt.onTimeout ??
    ((fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    });

  const teardown = (): void => {
    if (restored) return;
    restored = true;
    closed = true;
    if (cancelEsc) {
      try {
        cancelEsc();
      } catch {}
      cancelEsc = null;
    }
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch {}
    }
    try {
      rt.setRawMode?.(false);
    } catch {}
    try {
      rt.write(SHOW_CURSOR);
    } catch {}
    try {
      rt.write(EXIT_ALT);
    } catch {}
  };

  try {
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        if (closed) return;
        teardown();
        resolve();
      };

      const applyCommands = (cmds: readonly KeyCommand[]): boolean => {
        for (const cmd of cmds) {
          if (cmd.kind === "quit") {
            finish();
            return true;
          }
          state = reduceTopState(state, cmd.action);
        }
        return false;
      };

      rt.write(ENTER_ALT);
      rt.setRawMode?.(true);
      draw();

      cleanups.push(
        rt.onSignal(finish),
        ...(rt.onEnd ? [rt.onEnd(finish)] : []),
        rt.onResize(() => {
          state = reduceTopState(state, { type: "tick", now: rt.now() });
          safeDraw();
        }),
        rt.onData((chunk) => {
          if (cancelEsc) {
            cancelEsc();
            cancelEsc = null;
          }
          const cmds = parser.feed(chunk);
          if (applyCommands(cmds)) return;
          if (cmds.length) safeDraw();
          if (parser.hasPending()) {
            cancelEsc = scheduleTimeout(() => {
              cancelEsc = null;
              if (closed) return;
              const flushed = parser.flush();
              if (flushed.length) {
                applyCommands(flushed);
                safeDraw();
              }
            }, ESC_FLUSH_MS);
          }
        }),
        rt.onInterval(() => {
          if (polling || closed) return;
          polling = true;
          const t = rt.now();
          void rt
            .poll(t)
            .then((res) => {
              if (closed) return;
              state = applyPoll(state, res, t);
              safeDraw();
            })
            .catch(() => {})
            .finally(() => {
              polling = false;
            });
        }, opts.intervalMs),
      );
    });
  } finally {
    teardown();
  }
}
