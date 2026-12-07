// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const renameFail = vi.hoisted(() => ({ code: undefined as string | undefined }));

vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  const renameSync = (from: string, to: string) => {
    const code = renameFail.code;
    renameFail.code = undefined;
    if (code) throw Object.assign(new Error(`mock ${code}`), { code });
    fs.renameSync(from, to);
  };
  return { ...fs, default: { ...fs, renameSync }, renameSync };
});

import { Cursors } from "../src/outbox.js";

let tmp: string;

beforeEach(() => {
  renameFail.code = undefined;
  tmp = mkdtempSync(path.join(os.tmpdir(), "sp-cursors-"));
});

afterEach(() => {
  renameFail.code = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

const tempFiles = () => readdirSync(path.join(tmp, "cursors")).filter((n) => n.endsWith(".tmp"));

describe("Cursors.write", () => {
  it.each(["EBUSY", "EPERM", "EACCES"] as const)(
    "falls back to direct write on %s rename failure, cleans up .tmp, and allows subsequent writes",
    (code) => {
      const c = new Cursors(tmp, "s1");
      c.write({ "claude-code/a": 100 });
      expect(c.read()).toEqual({ "claude-code/a": 100 });

      renameFail.code = code;
      c.write({ "claude-code/a": 250 });

      expect(c.read()).toEqual({ "claude-code/a": 250 });
      expect(tempFiles()).toEqual([]);

      c.write({ "claude-code/a": 400 });
      expect(c.read()).toEqual({ "claude-code/a": 400 });
      expect(tempFiles()).toEqual([]);
    },
  );

  it("throws on non-fallback ENOSPC rename failure, cleans up .tmp, preserves old cursor, and allows subsequent writes", () => {
    const c = new Cursors(tmp, "s1");
    c.write({ "claude-code/a": 100 });

    renameFail.code = "ENOSPC";
    expect(() => c.write({ "claude-code/a": 250 })).toThrow(/ENOSPC/);

    expect(c.read()).toEqual({ "claude-code/a": 100 });
    expect(tempFiles()).toEqual([]);

    c.write({ "claude-code/a": 400 });
    expect(c.read()).toEqual({ "claude-code/a": 400 });
    expect(tempFiles()).toEqual([]);
  });
});
