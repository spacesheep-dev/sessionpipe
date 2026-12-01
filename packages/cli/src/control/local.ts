// SPDX-License-Identifier: Apache-2.0
// The daemon's local socket (spec/CONTROL.md §8, §13; proto/sessionpipe/v1/local.proto):
// how the waiter, the Stop and PermissionRequest hooks, the worker and `sessionpipe ask`
// talk to the one daemon on this machine. Line-delimited JSON, one request per connection;
// every request but an ask gets one reply, an ask gets a few in order on the same
// connection. A Unix socket in the state directory (0600, in a 0700 dir); a per-user named
// pipe on Windows. Only node: builtins at runtime — the hook bundle imports this, and the
// proto types are type-only imports erased at compile time.
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { LocalAskRequest, LocalHealth, LocalReply, LocalRequest, PoolOp } from "@sessionpipe/core/schema";

export type { LocalReply, LocalRequest, PoolOp };
export type AskRequest = LocalAskRequest;
export type Health = LocalHealth;

/** The replies that end an ask. */
export type AskEnd = Extract<LocalReply, { op: "answer" | "refused" | "failed" }>;

/** The thread a Claude Code hook fired in, and the tool call it is about, as its payload
 *  names them: `agent_id` where a subagent's (none on the main thread, said here as ""),
 *  and `tool_use_id` on a tool's hooks. The PermissionRequest hook and the worker both
 *  tell the daemon with this, so a question and the events that end it are named alike. */
export function threadOf(payload: Record<string, unknown>): { agent: string; call?: string } {
  const agent = typeof payload.agent_id === "string" ? payload.agent_id : "";
  const call = typeof payload.tool_use_id === "string" && payload.tool_use_id ? payload.tool_use_id : undefined;
  return { agent, ...(call ? { call } : {}) };
}

/** Where the daemon listens. `SESSIONPIPE_SOCKET` overrides (tests). */
export function socketPath(state: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.SESSIONPIPE_SOCKET) return env.SESSIONPIPE_SOCKET;
  if (process.platform === "win32") return `\\\\.\\pipe\\sessionpipe-control-${os.userInfo().username}`;
  return path.join(state, "control.sock");
}

/** One request, one reply. `timeoutMs` bounds the whole exchange; null on any
 *  failure (no daemon, a timeout, a garbled reply) — callers treat that as "none". */
export function ask(sock: string, req: LocalRequest, timeoutMs: number): Promise<LocalReply | null> {
  return new Promise((resolve) => {
    let buf = "";
    let done = false;
    const s = net.connect(sock);
    const finish = (r: LocalReply | null) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      s.destroy();
      resolve(r);
    };
    const t = setTimeout(() => finish(null), timeoutMs);
    s.on("connect", () => s.write(`${JSON.stringify(req)}\n`));
    s.on("data", (d) => {
      buf += d.toString("utf8");
      const i = buf.indexOf("\n");
      if (i < 0) return;
      try {
        finish(JSON.parse(buf.slice(0, i)) as LocalReply);
      } catch {
        finish(null);
      }
    });
    s.on("error", () => finish(null));
    s.on("close", () => finish(null));
  });
}

/** Whether the way to the daemon's socket is open from this process: `open` (something
 *  listens), `blocked` (the system refused the connection itself: a sandbox around this
 *  command, as Codex puts around the commands it runs; the daemon may well be running), or
 *  `absent` (nothing listens, or nothing answered in time). `ask` and `askMany` say only
 *  "no reply"; a caller that has to tell the person why asks this. */
export function reach(sock: string, timeoutMs = 2000): Promise<"open" | "blocked" | "absent"> {
  return new Promise((resolve) => {
    const s = net.connect(sock);
    const finish = (r: "open" | "blocked" | "absent") => {
      clearTimeout(t);
      s.destroy();
      resolve(r);
    };
    const t = setTimeout(() => finish("absent"), timeoutMs);
    s.on("connect", () => finish("open"));
    s.on("error", (e: NodeJS.ErrnoException) =>
      finish(e.code === "EPERM" || e.code === "EACCES" ? "blocked" : "absent"),
    );
  });
}

/** One request, several replies on the same connection (an ask): `onReply` sees each one
 *  in order, the promise settles with the one that ends the exchange. `timeoutMs` bounds
 *  the whole exchange; null when it ends without an end — no daemon, a timeout, a garbled
 *  line, a connection that closed mid-run. */
export function askMany(
  sock: string,
  req: LocalRequest,
  onReply: (r: LocalReply) => void,
  timeoutMs: number,
): Promise<AskEnd | null> {
  return new Promise((resolve) => {
    let buf = "";
    let done = false;
    const s = net.connect(sock);
    const finish = (r: AskEnd | null) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      s.destroy();
      resolve(r);
    };
    const t = setTimeout(() => finish(null), timeoutMs);
    s.on("connect", () => s.write(`${JSON.stringify(req)}\n`));
    s.on("data", (d) => {
      buf += d.toString("utf8");
      for (let i = buf.indexOf("\n"); i >= 0 && !done; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let r: LocalReply;
        try {
          r = JSON.parse(line) as LocalReply;
        } catch {
          finish(null);
          return;
        }
        onReply(r);
        if (r.op === "answer" || r.op === "refused" || r.op === "failed") finish(r);
      }
    });
    s.on("error", () => finish(null));
    s.on("close", () => finish(null));
  });
}
