// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";

describe("sessionpipe skills subcommand wiring", () => {
  it("dispatches `sessionpipe skills` through the main CLI", async () => {
    const lines: string[] = [];
    const io = (buf: string[]) => ({
      out: (s = "") => {
        buf.push(s);
      },
      err: () => {},
      exit: () => {
        throw new Error("unexpected exit");
      },
    });
    await main(["skills", "--help"], io(lines));
    expect(lines.join("\n")).toContain("sessionpipe skills");

    const jsonLines: string[] = [];
    await main(["skills", "list", "--json"], io(jsonLines));
    const parsed = JSON.parse(jsonLines.join("\n")) as { dir: string; skills: unknown[] };
    expect(Array.isArray(parsed.skills)).toBe(true);
  });

  it("runs through the built dist/cli.js entry", () => {
    const cli = path.resolve(import.meta.dirname, "..", "dist", "cli.js");
    const out = execFileSync(process.execPath, [cli, "skills", "--help"], { encoding: "utf8" });
    expect(out).toContain("sessionpipe skills");
  });
});
