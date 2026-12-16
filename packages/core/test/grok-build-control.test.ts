// SPDX-License-Identifier: Apache-2.0
// Grok Build as the control daemon drives it (CONTROL.md §6): the command lines per
// level, and its stream read line by line. The lines follow the shapes measured from
// grok 1.0.112 on 2026-12-16; the texts in them are made up.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  defaultLevel,
  findGrok,
  grokArgs,
  grokError,
  grokLine,
  grokModeFlags,
  offeredLevels,
  reading,
} from "../src/adapters/grok-build-control.js";
import type { RunResult } from "../src/adapters/headless.js";

const ID = "01a27de1-43c2-7d40-8fed-506177dca3dd";
const ok: RunResult = { code: 0, signal: null, stderr: "", timedOut: false } as unknown as RunResult;

const init = JSON.stringify({ type: "system", subtype: "init", cwd: "/w", session_id: ID, model: "grok-4.7" });
const said = (text: string) =>
  JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
    session_id: ID,
  });
const cancelled = (tool: string) =>
  JSON.stringify({
    type: "tool_call",
    subtype: "completed",
    tool_call: {
      function: {
        name: tool,
        result: {
          error: [
            { type: "content", content: { type: "text", text: `User cancelled the execution for tool \`${tool}\`` } },
          ],
        },
      },
    },
    session_id: ID,
  });
const result = (text: string, is_error = false) =>
  JSON.stringify({ type: "result", subtype: is_error ? "error" : "success", is_error, result: text, session_id: ID });

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("grok command lines", () => {
  it("starts and resumes a headless turn", () => {
    expect(grokArgs({ permission: "safe", prompt: "hi" })).toEqual([
      "--permission-mode",
      "dontAsk",
      "--output-format",
      "stream-json",
      "-p",
      "hi",
    ]);
    expect(grokArgs({ permission: "auto", prompt: "go on", resume: ID, model: "grok-4.7" })).toEqual([
      "--resume",
      ID,
      "-m",
      "grok-4.7",
      "--permission-mode",
      "auto",
      "--output-format",
      "stream-json",
      "-p",
      "go on",
    ]);
  });

  it("keeps a prompt that starts with a dash a prompt", () => {
    expect(grokArgs({ permission: "inherit", prompt: "-rf everything" }).slice(-2)).toEqual(["-p", " -rf everything"]);
  });

  it("maps levels to Grok's own modes and never bypasses", () => {
    expect(grokModeFlags("read")).toEqual(["--permission-mode", "plan"]);
    expect(grokModeFlags("safe")).toEqual(["--permission-mode", "dontAsk"]);
    expect(grokModeFlags("auto")).toEqual(["--permission-mode", "auto"]);
    expect(grokModeFlags("inherit")).toEqual([]);
    expect(() => grokModeFlags("edits")).toThrow();
    for (const l of ["read", "safe", "auto", "inherit"] as const) {
      const a = grokArgs({ permission: l, prompt: "x" }).join(" ");
      expect(a).not.toMatch(/bypass|always-approve/);
    }
    expect(offeredLevels("auto")).toEqual(["read", "safe", "auto"]);
    expect(offeredLevels("safe")).toEqual(["read", "safe"]);
    expect(defaultLevel("auto")).toBe("auto");
  });
});

describe("grok --output-format stream-json", () => {
  it("reads the session, the text and the result", () => {
    expect(grokLine(init)).toEqual({ session: ID });
    expect(grokLine(said("ready"))).toEqual({ session: ID, text: "ready" });
    expect(grokLine(result("ready"))).toEqual({ session: ID, result: { ok: true, text: "ready" } });
    expect(grokLine("not json")).toBeNull();
    expect(grokLine(JSON.stringify({ type: "thinking", subtype: "completed" }))).toBeNull();
  });

  it("answers with the messages a paragraph each, not the run-together result", () => {
    const r = reading();
    for (const l of [init, said("I'll make it."), said("Made it."), result("I'll make it.Made it.")]) r.feed(l);
    expect(r.session).toBe(ID);
    expect(r.outcome(ok)).toEqual({ reply: "I'll make it.\n\nMade it." });
  });

  it("names the tools nobody was there to approve", () => {
    const r = reading();
    for (const l of [init, said("Trying."), cancelled("write"), result("Trying.")]) r.feed(l);
    const out = r.outcome({
      ...ok,
      stderr: "permission required: Write `/w/a.txt` was not run, as a headless run cannot ask for approval\n",
    });
    expect("reply" in out && out.reply).toContain("Not allowed on this machine");
    expect("reply" in out && out.reply).toContain("write");
  });

  it("fails in words", () => {
    const r = reading();
    r.feed(init);
    r.feed(result("rate limited", true));
    expect(r.outcome(ok)).toEqual({ failed: "rate limited" });
    const none = reading();
    expect(none.outcome({ ...ok, code: 1, stderr: "permission required: x\nnot signed in\n" } as RunResult)).toEqual({
      failed: "Grok Build exited (code 1) without an answer: not signed in",
    });
    expect(grokError("")).toBe("");
  });
});

describe("findGrok", () => {
  it("finds grok where its installer puts it", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "grok-home-"));
    dirs.push(home);
    mkdirSync(path.join(home, ".grok", "bin"), { recursive: true });
    const bin = path.join(home, ".grok", "bin", "grok");
    writeFileSync(bin, "#!/bin/sh\n");
    chmodSync(bin, 0o755);
    expect(findGrok({ PATH: "" }, home)).toBe(bin);
    expect(findGrok({ PATH: "" }, path.join(home, "nope"))).toBeNull();
  });
});
