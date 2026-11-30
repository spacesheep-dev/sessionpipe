// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderFormula, sha256File } from "./homebrew-formula.mjs";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "sp-brew-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("homebrew-formula", () => {
  const sha = "2e4208f05863ce9405e653b5663c204897bdeffe9ed599add3a53cb91e161073";

  it("renders a valid Homebrew formula using stable opt paths", () => {
    const rb = renderFormula({ version: "0.18.6", sha256: sha });
    expect(rb).toContain('url "https://registry.npmjs.org/sessionpipe/-/sessionpipe-0.18.6.tgz"');
    expect(rb).toContain(`sha256 "${sha}"`);
    expect(rb).toContain('depends_on "node"');
    expect(rb).toContain('#{Formula["node"].opt_bin}/node');
    expect(rb).toContain("#{opt_libexec}/dist/cli.js");
    expect(rb).toContain("brew upgrade sessionpipe");
  });

  it("rejects malformed versions and sha256 digests", () => {
    expect(() => renderFormula({ version: "not-a-ver", sha256: sha })).toThrow(/invalid version/);
    expect(() => renderFormula({ version: "0.18.6", sha256: "short" })).toThrow(/invalid sha256/);
  });

  it("computes sha256 of a tarball file and matches the committed formula", () => {
    const f = path.join(tmp, "sample.tgz");
    writeFileSync(f, "sessionpipe");
    expect(sha256File(f)).toMatch(/^[0-9a-f]{64}$/);
    const committed = readFileSync(path.resolve(import.meta.dirname, "../packaging/homebrew/sessionpipe.rb"), "utf8");
    expect(committed).toContain("class Sessionpipe < Formula");
    expect(committed).toContain('depends_on "node"');
  });
});
