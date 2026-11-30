// SPDX-License-Identifier: Apache-2.0
// Renders the Homebrew formula (Formula/sessionpipe.rb) for a published sessionpipe
// release. Used by .github/workflows/release.yml to update spacesheep-dev/homebrew-tap
// and by hand when cutting a formula locally:
//   node scripts/homebrew-formula.mjs --version 0.18.6 --sha256 <hex> [--out path]
//   node scripts/homebrew-formula.mjs --version 0.18.6 --tarball <tgz> [--out path]
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function renderFormula({ version, sha256, registry = "https://registry.npmjs.org" }) {
  if (typeof version !== "string" || !VERSION_RE.test(version)) throw new Error(`invalid version: ${version}`);
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) throw new Error(`invalid sha256: ${sha256}`);
  const base = registry.replace(/\/+$/, "");
  return `# typed: false
# frozen_string_literal: true

# Open protocol and client for coding agent sessions.
class Sessionpipe < Formula
  desc "Open protocol and client for what your coding agents are doing"
  homepage "https://sessionpipe.org"
  url "${base}/sessionpipe/-/sessionpipe-${version}.tgz"
  sha256 "${sha256}"
  license "Apache-2.0"

  depends_on "node"

  def install
    libexec.install Dir["*"]
    (bin/"sessionpipe").write <<~EOS
      #!/bin/sh
      exec "#{formula_opt_bin("node")}/node" "#{opt_libexec}/dist/cli.js" "$@"
    EOS
    chmod 0755, bin/"sessionpipe"
  end

  def caveats
    <<~EOS
      To hook your coding agents locally (nothing sent anywhere):
        sessionpipe install

      Or pair with a receiver in one step:
        sessionpipe connect your-receiver.example

      After \`brew upgrade sessionpipe\`, refresh hooks and restart the daemon:
        sessionpipe update
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/sessionpipe --version")
  end
end
`;
}

export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function main(argv) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const version = get("--version");
  const tarball = get("--tarball");
  const sha256 = get("--sha256") ?? (tarball ? sha256File(tarball) : undefined);
  const out = get("--out");
  const formula = renderFormula({ version, sha256 });
  if (out) {
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, formula);
  } else {
    process.stdout.write(formula);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
