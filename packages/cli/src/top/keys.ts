// SPDX-License-Identifier: Apache-2.0
// Pure keystroke parser for `sessionpipe top`. Translates raw terminal bytes into
// high-level commands, buffering split CSI/SS3 escape sequences across chunks (SSH/tmux)
// and ignoring unrecognized Alt+key chords so split escapes never misfire shortcuts.
import type { KeyCommand } from "./types.js";

const MAX_ESC_SEQ = 16;

function mapEscFinal(code: string): KeyCommand | null {
  switch (code) {
    case "A":
      return { kind: "action", action: { type: "move", delta: -1 } };
    case "B":
      return { kind: "action", action: { type: "move", delta: 1 } };
    case "H":
      return { kind: "action", action: { type: "selectEdge", edge: "first" } };
    case "F":
      return { kind: "action", action: { type: "selectEdge", edge: "last" } };
    default:
      return null;
  }
}

/** Stateful incremental key parser that carries incomplete escape sequences across chunks. */
export class KeyParser {
  private pending = "";

  /** True when an incomplete escape sequence is buffered awaiting more bytes or flush. */
  hasPending(): boolean {
    return this.pending.length > 0;
  }

  /** Feed a raw stdin chunk and emit every completed command. */
  feed(chunk: string | Buffer): KeyCommand[] {
    const s = this.pending + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    this.pending = "";
    const out: KeyCommand[] = [];
    for (let i = 0; i < s.length; i++) {
      const ch = s[i] as string;
      if (ch === "\x1b") {
        if (i + 1 >= s.length) {
          this.pending = "\x1b";
          break;
        }
        const next = s[i + 1] as string;
        if (next === "O") {
          if (i + 2 >= s.length) {
            this.pending = s.slice(i);
            break;
          }
          const cmd = mapEscFinal(s[i + 2] as string);
          if (cmd) out.push(cmd);
          i += 2;
          continue;
        }
        if (next === "[") {
          let j = i + 2;
          const limit = Math.min(s.length, i + MAX_ESC_SEQ);
          while (j < limit && !/[@-~]/.test(s[j] as string)) j++;
          if (j >= s.length) {
            if (s.length - i < MAX_ESC_SEQ) this.pending = s.slice(i);
            break;
          }
          if (j >= i + MAX_ESC_SEQ) {
            i = j - 1;
            continue;
          }
          if (j === i + 2) {
            const cmd = mapEscFinal(s[j] as string);
            if (cmd) out.push(cmd);
          }
          i = j;
          continue;
        }
        if (next === "\x1b") {
          out.push({ kind: "action", action: { type: "closeOverlay" } });
          continue;
        }
        // Unrecognized Alt+key chord (ESC + printable/control byte): ignore both bytes.
        i += 1;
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

  /** Flush a buffered bare Esc after a short idle timeout; discards incomplete CSI/SS3. */
  flush(): KeyCommand[] {
    const p = this.pending;
    this.pending = "";
    return p === "\x1b" ? [{ kind: "action", action: { type: "closeOverlay" } }] : [];
  }
}

/** Parse a complete chunk of raw stdin input into zero or more commands. */
export function parseKeys(chunk: string | Buffer): KeyCommand[] {
  const parser = new KeyParser();
  return [...parser.feed(chunk), ...parser.flush()];
}
