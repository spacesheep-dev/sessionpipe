// SPDX-License-Identifier: Apache-2.0
// Gate 9 (RFC 0001 §6) + Step 4: every 0.13–0.19 local daemon socket request and reply
// line matches `proto/sessionpipe/v1/local.proto` and round-trips through the typed door.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ControlDaemon } from "../src/control/daemon.js";
import type { LocalReply, LocalRequest } from "../src/control/local.js";
import { checkLocalReply, decodeLocalRequest, encodeLocalReply } from "../src/control/socket-door.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-sock-door-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("local daemon socket door (proto/sessionpipe/v1/local.proto)", () => {
  const validRequests: LocalRequest[] = [
    { op: "wait", session: "claude-code:abc", pid: 1234, channel: true },
    { op: "stop", session: "claude-code:abc", active: true, mode: "default" },
    { op: "notes", session: "claude-code:abc" },
    { op: "permission", session: "claude-code:abc", attention: "att_1", tool: "Bash", agent: "", at: 1700000000000 },
    {
      op: "event",
      session: "claude-code:abc",
      event: "PostToolUse",
      transcript: "/tmp/t.jsonl",
      cwd: "/tmp",
      mode: "default",
      agent: "",
      call: "toolu_1",
      at: 1700000000000,
      background: 0,
    },
    { op: "status" },
    { op: "restart" },
    { op: "quiesce" },
    { op: "health" },
    { op: "pool", action: "status" },
    { op: "pool", action: "login.complete", code: "abc" },
    { op: "pool", action: "order", order: ["a@example.com", "b@example.com"] },
    {
      op: "ask",
      from: "claude-code:abc",
      harness: "codex",
      text: "check tests",
      cwd: "/tmp/app",
      chain: ["claude-code:abc"],
      permission: "read",
      model: "gpt-5",
      pid: 42,
    },
    // `sessionpipe trigger resume` for a rule this machine paused itself (CONTROL.md §14.7).
    { op: "trigger", action: "resume", name: "card-todo" },
  ];

  it("accepts every pinned local socket request shape from 0.13–0.19", () => {
    for (const req of validRequests) {
      const got = decodeLocalRequest(JSON.stringify(req));
      expect(got, `request op=${req.op}`).toEqual({ ok: true, request: req });
    }
  });

  it("takes a trigger op that resumes a rule by its name, and nothing else", () => {
    for (const bad of [
      { op: "trigger", action: "pause", name: "card-todo" },
      { op: "trigger", action: "resume", name: "Card Todo!" },
      { op: "trigger", action: "resume" },
      { op: "trigger", name: "card-todo" },
    ]) {
      const got = decodeLocalRequest(JSON.stringify(bad));
      expect(got.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("rejects malformed JSON, unknown ops, and missing required fields", () => {
    const badJson = decodeLocalRequest("{broken");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.problems).toEqual(["invalid JSON"]);

    const unknownOp = decodeLocalRequest(JSON.stringify({ op: "bogus" }));
    expect(unknownOp.ok).toBe(false);
    if (!unknownOp.ok) expect(unknownOp.error).toMatch(/invalid local socket request/);

    const missingField = decodeLocalRequest(JSON.stringify({ op: "stop", session: "claude-code:abc" }));
    expect(missingField.ok).toBe(false);
    if (!missingField.ok) expect(missingField.raw).toEqual({ op: "stop", session: "claude-code:abc" });

    const nonObject = decodeLocalRequest("[]");
    expect(nonObject.ok).toBe(false);
    if (!nonObject.ok) expect(nonObject.raw).toBeUndefined();
  });

  const validReplies: LocalReply[] = [
    { op: "message", text: "hi", id: "cmd_1" },
    { op: "block", reason: "next prompt", id: "cmd_2" },
    { op: "decision", behavior: "allow", id: "cmd_3" },
    { op: "decision", behavior: "deny", message: "no", id: "cmd_4" },
    { op: "none" },
    { op: "notes", text: "summary" },
    { op: "replaced" },
    { op: "ok" },
    { op: "status", status: { running: true } },
    {
      op: "health",
      health: {
        accounts: [
          { dir: "/home/.claude", signed_in: true },
          { dir: "/home/.claude-2", signed_in: null },
        ],
        copy: { cli: "/usr/local/lib/sessionpipe/dist/cli.js", via: "launchd" },
      },
    },
    {
      op: "health",
      health: { accounts: [], copy: { cli: "/opt/cli.js", via: null } },
    },
    { op: "pool", outcome: "delivered", detail: "ok", status: { enabled: true }, imported: { added: 1 } },
    { op: "asked", ask_id: "ask_1", session: "codex:1" },
    { op: "progress", text: "working...", seq: 1 },
    { op: "answer", ask_id: "ask_1", session: "codex:1", text: "done", ms: 250 },
    { op: "refused", code: "ask_off", detail: "ask is off" },
    { op: "failed", detail: "boom" },
  ];

  it("encodes and validates every local socket reply shape", () => {
    for (const rep of validReplies) {
      const line = encodeLocalReply(rep);
      expect(line.endsWith("\n")).toBe(true);
      expect(checkLocalReply(JSON.parse(line))).toEqual([]);
    }
    expect(checkLocalReply({ op: "nope" }).length).toBeGreaterThan(0);
  });

  it("wires decodeLocalRequest into ControlDaemon.onConn for pool refusals and malformed rejection", async () => {
    const dir = mkdtempSync(path.join(tmp, "d-"));
    const sock = process.platform === "win32" ? `\\\\.\\pipe\\sp-sock-${randomUUID()}` : path.join(dir, "control.sock");
    const daemon = new ControlDaemon({ name: "m", mode: "safe", folders: [], receivers: [] }, dir, sock, {
      now: () => 1700000000000,
      fetch: async () => new Response("{}", { status: 200 }),
      log: () => {},
      claudeDirs: () => [],
      claude: () => null,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    await daemon.start();
    const rawLine = (payload: string): Promise<string> =>
      new Promise((resolve) => {
        let out = "";
        const c = net.connect(sock, () => c.write(`${payload}\n`));
        c.on("data", (d) => {
          out += d.toString("utf8");
        });
        c.on("close", () => resolve(out));
        c.on("error", () => resolve(out));
      });
    try {
      // Malformed pool op receives structured bad_fields refusal
      const poolResp = await rawLine(JSON.stringify({ op: "pool", action: "bogus" }));
      expect(JSON.parse(poolResp)).toMatchObject({ op: "pool", outcome: "refused", code: "bad_fields" });

      // Legacy mixed valid + wrong-typed optional fields on `event` are tolerated
      const compatResp = await rawLine(
        JSON.stringify({ op: "event", session: "claude-code:1", event: "Stop", cwd: "/tmp", at: 123, background: "0" }),
      );
      expect(JSON.parse(compatResp)).toEqual({ op: "ok" });

      // Invalid JSON, unknown op, and malformed permission/event are closed without reply
      expect(await rawLine("{bad")).toBe("");
      expect(await rawLine(JSON.stringify({ op: "bogus" }))).toBe("");
      expect(await rawLine(JSON.stringify({ op: "permission", session: "claude-code:1" }))).toBe("");
    } finally {
      await daemon.stop();
    }
  });
});
