// SPDX-License-Identifier: Apache-2.0
// Pure keystroke parser for `sessionpipe top`. Translates raw terminal bytes into
// high-level commands so input handling needs no TUI library and tests cover every key.
import type { KeyCommand } from "./types.js";

/** Parse a chunk of raw stdin input into zero or more commands. */
export function parseKeys(chunk: string | Buffer): KeyCommand[] {
  const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const out: KeyCommand[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    // Escape sequences: arrow keys, Home/End, or bare Esc.
    if (ch === "\x1b") {
      if (s[i + 1] === "[" || s[i + 1] === "O") {
        const code = s[i + 2];
        if (code === "A") {
          out.push({ kind: "action", action: { type: "move", delta: -1 } });
          i += 2;
          continue;
        }
        if (code === "B") {
          out.push({ kind: "action", action: { type: "move", delta: 1 } });
          i += 2;
          continue;
        }
        if (code === "H") {
          out.push({ kind: "action", action: { type: "selectEdge", edge: "first" } });
          i += 2;
          continue;
        }
        if (code === "F") {
          out.push({ kind: "action", action: { type: "selectEdge", edge: "last" } });
          i += 2;
          continue;
        }
        // Skip unknown CSI/SS3 sequence without interpreting its letters as shortcuts.
        i += 2;
        while (i + 1 < s.length && !/[@-~]/.test(s[i] as string)) i++;
        continue;
      }
      out.push({ kind: "action", action: { type: "closeOverlay" } });
      continue;
    }
    switch (ch) {
      case "\x03":
      case "q":
      case "Q":
        out.push({ kind: "quit" });
        break;
      case "j":
        out.push({ kind: "action", action: { type: "move", delta: 1 } });
        break;
      case "k":
        out.push({ kind: "action", action: { type: "move", delta: -1 } });
        break;
      case "g":
        out.push({ kind: "action", action: { type: "selectEdge", edge: "first" } });
        break;
      case "G":
        out.push({ kind: "action", action: { type: "selectEdge", edge: "last" } });
        break;
      case "\r":
      case "\n":
      case " ":
      case "d":
      case "D":
        out.push({ kind: "action", action: { type: "toggleDetail" } });
        break;
      case "f":
      case "F":
      case "\t":
        out.push({ kind: "action", action: { type: "cycleHarness" } });
        break;
      case "0":
        out.push({ kind: "action", action: { type: "setHarness", harness: null } });
        break;
      case "a":
      case "A":
        out.push({ kind: "action", action: { type: "toggleEnded" } });
        break;
      case "s":
      case "S":
        out.push({ kind: "action", action: { type: "cycleSort" } });
        break;
      case "?":
        out.push({ kind: "action", action: { type: "toggleHelp" } });
        break;
      default:
        break;
    }
  }
  return out;
}
