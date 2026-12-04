#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Standalone installer for sessionpipe (macOS and Linux).
#
#   curl -fsSL https://sessionpipe.org/install.sh | sh
#
# Installs the sessionpipe CLI into ~/.local/share/sessionpipe/app and places
# the `sessionpipe` command in ~/.local/bin. If Node.js 20+ is not already on
# PATH, downloads an official, SHA-256-verified Node.js LTS runtime privately
# into ~/.local/share/sessionpipe/runtime/node (without touching your system
# PATH or requiring root).
#
# Options (pass after `sh -s --`):
#   --version <ver>     Install a specific version (default: latest)
#   --bin-dir <dir>     Where to place `sessionpipe` (default: ~/.local/bin)
#   --bundled-node      Always install and use the private Node.js runtime
#   --install           Run `sessionpipe install` after installing
#   --connect <url>     Run `sessionpipe connect <url>` after installing
#   -h, --help          Show this help
set -eu
umask 022

NODE_VERSION="v24.22.3"
NODE_SHA_DARWIN_ARM64="ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd"
NODE_SHA_DARWIN_X64="977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7"
NODE_SHA_LINUX_ARM64="261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8"
NODE_SHA_LINUX_X64="061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2"

VERSION="${SESSIONPIPE_VERSION:-latest}"
DATA_DIR="${SESSIONPIPE_DATA:-${XDG_DATA_HOME:-$HOME/.local/share}/sessionpipe}"
BIN_DIR="${SESSIONPIPE_BIN_DIR:-$HOME/.local/bin}"
REGISTRY="${SESSIONPIPE_REGISTRY:-${npm_config_registry:-https://registry.npmjs.org}}"
REGISTRY="${REGISTRY%/}"
USE_BUNDLED_NODE="${SESSIONPIPE_USE_BUNDLED_NODE:-0}"
POST_CMD=""
POST_ARG=""

say() {
  printf '%s\n' "$*"
}

die() {
  printf 'sessionpipe install: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --version <ver>     Install a specific version (default: latest)
  --bin-dir <dir>     Where to place the `sessionpipe` command (default: ~/.local/bin)
  --bundled-node      Install a private Node.js runtime even if node is on PATH
  --install           Run `sessionpipe install` after installation
  --connect <url>     Run `sessionpipe connect <url>` after installation
  -h, --help          Show this help

Environment overrides:
  SESSIONPIPE_VERSION, SESSIONPIPE_DATA, SESSIONPIPE_BIN_DIR,
  SESSIONPIPE_REGISTRY, SESSIONPIPE_USE_BUNDLED_NODE=1
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -v|--version)
      [ "$#" -ge 2 ] || die "--version requires a value"
      VERSION="$2"
      shift 2
      ;;
    --bin-dir)
      [ "$#" -ge 2 ] || die "--bin-dir requires a value"
      BIN_DIR="$2"
      shift 2
      ;;
    --bundled-node)
      USE_BUNDLED_NODE="1"
      shift
      ;;
    --install)
      POST_CMD="install"
      shift
      break
      ;;
    --connect)
      [ "$#" -ge 2 ] || die "--connect requires a receiver URL or host"
      POST_CMD="connect"
      POST_ARG="$2"
      shift 2
      break
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (try --help)"
      ;;
  esac
done

case "$(uname -s)" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *)      die "unsupported OS: $(uname -s). On Windows, run: npx sessionpipe install" ;;
esac

case "$(uname -m)" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="x64" ;;
  *)             die "unsupported architecture: $(uname -m)" ;;
esac

command -v tar >/dev/null 2>&1 || die "tar is required to install sessionpipe"

fetch() {
  url="$1"
  out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --connect-timeout 15 -o "$out" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$out" "$url"
  else
    die "curl or wget is required to install sessionpipe"
  fi
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  else
    die "sha256sum, shasum, or openssl is required to verify the Node.js download"
  fi
}

node_major_ok() {
  candidate="$1"
  [ -x "$candidate" ] || return 1
  "$candidate" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' >/dev/null 2>&1
}

# Resolve Homebrew's versioned Cellar node path to its stable opt symlink.
stable_node_path() {
  n="$1"
  case "$n" in
    */Cellar/node*/*/bin/node)
      prefix="${n%%/Cellar/*}"
      formula="${n#*/Cellar/}"
      formula="${formula%%/*}"
      if [ -x "$prefix/opt/$formula/bin/node" ]; then
        printf '%s' "$prefix/opt/$formula/bin/node"
        return
      fi
      if [ -x "$prefix/bin/node" ]; then
        printf '%s' "$prefix/bin/node"
        return
      fi
      ;;
  esac
  printf '%s' "$n"
}

sq() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t sessionpipe-install)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

mkdir -p "$DATA_DIR" "$BIN_DIR"

BUNDLED_NODE="$DATA_DIR/runtime/node/bin/node"
NODE=""

if [ "$USE_BUNDLED_NODE" != "1" ]; then
  if SYS_NODE="$(command -v node 2>/dev/null)" && node_major_ok "$SYS_NODE"; then
    NODE="$(stable_node_path "$SYS_NODE")"
  fi
fi

if [ -z "$NODE" ] && node_major_ok "$BUNDLED_NODE"; then
  NODE="$BUNDLED_NODE"
fi

if [ -z "$NODE" ]; then
  if [ "$OS" = "linux" ] && command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; then
    die "musl Linux detected (e.g. Alpine). Install Node.js 20+ first (e.g. \`apk add nodejs\`), then re-run this script."
  fi

  case "${OS}-${ARCH}" in
    darwin-arm64) EXPECTED_SHA="$NODE_SHA_DARWIN_ARM64" ;;
    darwin-x64)   EXPECTED_SHA="$NODE_SHA_DARWIN_X64" ;;
    linux-arm64)  EXPECTED_SHA="$NODE_SHA_LINUX_ARM64" ;;
    linux-x64)    EXPECTED_SHA="$NODE_SHA_LINUX_X64" ;;
    *)            die "no bundled Node.js build for ${OS}-${ARCH}" ;;
  esac

  NODE_ARCHIVE="node-${NODE_VERSION}-${OS}-${ARCH}.tar.gz"
  NODE_URL="https://nodejs.org/dist/${NODE_VERSION}/${NODE_ARCHIVE}"
  say "Downloading private Node.js ${NODE_VERSION} runtime (${OS}-${ARCH})…"
  fetch "$NODE_URL" "$TMP_DIR/$NODE_ARCHIVE"

  ACTUAL_SHA="$(sha256_file "$TMP_DIR/$NODE_ARCHIVE")"
  [ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || die "Node.js checksum mismatch (expected $EXPECTED_SHA, got $ACTUAL_SHA)"

  mkdir -p "$DATA_DIR/runtime"
  NODE_EXTRACT="$DATA_DIR/runtime/.node-extract.$$.tmp"
  NODE_TARGET="$DATA_DIR/runtime/node"
  NODE_BACKUP="$DATA_DIR/runtime/.node.$$.old"
  rm -rf "$NODE_EXTRACT" "$NODE_BACKUP"
  mkdir -p "$NODE_EXTRACT"
  tar -xzf "$TMP_DIR/$NODE_ARCHIVE" -C "$NODE_EXTRACT"
  NODE_STAGE="$NODE_EXTRACT/node-${NODE_VERSION}-${OS}-${ARCH}"
  node_major_ok "$NODE_STAGE/bin/node" || {
    rm -rf "$NODE_EXTRACT"
    die "downloaded Node.js runtime failed to start"
  }
  if [ -e "$NODE_TARGET" ]; then
    mv "$NODE_TARGET" "$NODE_BACKUP"
  fi
  if ! mv "$NODE_STAGE" "$NODE_TARGET"; then
    [ -e "$NODE_BACKUP" ] && mv "$NODE_BACKUP" "$NODE_TARGET"
    rm -rf "$NODE_EXTRACT"
    die "failed to place private Node.js runtime"
  fi
  rm -rf "$NODE_EXTRACT" "$NODE_BACKUP"
  NODE="$BUNDLED_NODE"
fi

META_FILE="$TMP_DIR/meta.json"
META_URL="${REGISTRY}/sessionpipe/${VERSION}"
say "Fetching sessionpipe (${VERSION})…"
fetch "$META_URL" "$META_FILE"

PKG_INFO="$("$NODE" -e '
const fs = require("node:fs");
const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const v = typeof m.version === "string" ? m.version : "";
const t = typeof m.dist?.tarball === "string" ? m.dist.tarball : "";
const i = typeof m.dist?.integrity === "string" ? m.dist.integrity : "";
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v)) process.exit(2);
if (!/^https?:\/\//.test(t)) process.exit(3);
if (!i.startsWith("sha512-")) process.exit(4);
process.stdout.write([v, t, i].join("\n"));
' "$META_FILE")" || die "could not parse package metadata from ${META_URL}"

RESOLVED_VERSION="$(printf '%s\n' "$PKG_INFO" | sed -n '1p')"
TARBALL_URL="$(printf '%s\n' "$PKG_INFO" | sed -n '2p')"
INTEGRITY="$(printf '%s\n' "$PKG_INFO" | sed -n '3p')"

TGZ_FILE="$TMP_DIR/sessionpipe.tgz"
fetch "$TARBALL_URL" "$TGZ_FILE"

"$NODE" -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const got = "sha512-" + crypto.createHash("sha512").update(fs.readFileSync(process.argv[1])).digest("base64");
if (got !== process.argv[2]) process.exit(1);
' "$TGZ_FILE" "$INTEGRITY" || die "tarball integrity check failed; aborting"

APP_EXTRACT="$DATA_DIR/.app-extract.$$.tmp"
APP_TARGET="$DATA_DIR/app"
APP_BACKUP="$DATA_DIR/.app.$$.old"
rm -rf "$APP_EXTRACT" "$APP_BACKUP"
mkdir -p "$APP_EXTRACT"
tar -xzf "$TGZ_FILE" -C "$APP_EXTRACT"
APP_STAGE="$APP_EXTRACT/package"
[ -d "$APP_STAGE" ] || {
  rm -rf "$APP_EXTRACT"
  die "unexpected tarball layout (missing package/)"
}
printf '{"installer":"curl"}\n' > "$APP_STAGE/.standalone"

CHECK_VER="$("$NODE" "$APP_STAGE/dist/cli.js" --version 2>/dev/null || true)"
[ "$CHECK_VER" = "$RESOLVED_VERSION" ] || {
  rm -rf "$APP_EXTRACT"
  die "extracted sessionpipe reported '${CHECK_VER:-nothing}', expected '${RESOLVED_VERSION}'"
}

if [ -e "$APP_TARGET" ]; then
  mv "$APP_TARGET" "$APP_BACKUP"
fi
if ! mv "$APP_STAGE" "$APP_TARGET"; then
  [ -e "$APP_BACKUP" ] && mv "$APP_BACKUP" "$APP_TARGET"
  rm -rf "$APP_EXTRACT"
  die "failed to place sessionpipe into $APP_TARGET"
fi
rm -rf "$APP_EXTRACT" "$APP_BACKUP"

BIN_FILE="$BIN_DIR/sessionpipe"
BIN_TMP="$BIN_DIR/.sessionpipe.$$.tmp"
REPLACED_NPM=0
if [ -L "$BIN_FILE" ] && [ -f "$BIN_DIR/../lib/node_modules/sessionpipe/package.json" ]; then
  REPLACED_NPM=1
fi
cat > "$BIN_TMP" <<EOF
#!/bin/sh
# sessionpipe ${RESOLVED_VERSION} launcher, written by https://sessionpipe.org/install.sh
DATA_DIR=$(sq "$DATA_DIR")
NODE_BIN=$(sq "$NODE")
if [ -x "\$DATA_DIR/runtime/node/bin/node" ]; then
  n="\$DATA_DIR/runtime/node/bin/node"
elif [ -x "\$NODE_BIN" ]; then
  n="\$NODE_BIN"
else
  n="\$(command -v node 2>/dev/null || true)"
fi
[ -n "\$n" ] || { printf 'sessionpipe: node not found; re-run: curl -fsSL https://sessionpipe.org/install.sh | sh\n' >&2; exit 1; }
exec "\$n" "\$DATA_DIR/app/dist/cli.js" "\$@"
EOF
chmod 0755 "$BIN_TMP"
mv "$BIN_TMP" "$BIN_FILE"

say ""
say "Installed sessionpipe ${RESOLVED_VERSION} → ${BIN_FILE}"

case ":${PATH:-}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    say ""
    say "Add ${BIN_DIR} to your PATH to run \`sessionpipe\` directly:"
    say "  export PATH=\"${BIN_DIR}:\$PATH\""
    ;;
esac

if [ "$POST_CMD" = "install" ]; then
  exec "$BIN_FILE" install "$@"
elif [ "$POST_CMD" = "connect" ]; then
  exec "$BIN_FILE" connect "$POST_ARG" "$@"
fi

if [ "$REPLACED_NPM" = "1" ]; then
  say ""
  say "Note: an older npm copy remains in $(cd "$BIN_DIR/.." && pwd)/lib/node_modules/sessionpipe; run \`sessionpipe reinstall\` to remove it."
fi

if [ -x "$DATA_DIR/sessionpipe-hook" ]; then
  say ""
  say "Run \`sessionpipe update\` to refresh hooks and restart the background service."
else
  say ""
  say "Next:"
  say "  sessionpipe connect your-receiver.example   # pair with a receiver"
  say "  sessionpipe install                         # or hooks only, nothing sent anywhere"
fi
