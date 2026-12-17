// SPDX-License-Identifier: Apache-2.0
// Where this machine's secrets live: each sink's token (and Webhooks secret) and each
// paired receiver's machine token. In the operating system's keychain when this person
// has one unlocked — the macOS Keychain, or the Secret Service (GNOME Keyring, KWallet)
// in a Linux desktop session — and otherwise in config.json / control.json at mode
// 0600, which is all a headless server has (the same as ~/.ssh). A secret in a store
// leaves `token_in` in the file and no token.
//
// What a store protects against, plainly: a dotfiles repo, a backup, a synced
// ~/.config, a `cat` over a shoulder. Not a program running as you: `security` hands an
// item it wrote back without asking, which is also how the hook's worker reads it.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  assertConfigWritable,
  configFile,
  readConfig,
  type SinkConfig,
  stateDir,
  takeNamedLock,
  writeConfig,
} from "@sessionpipe/core";

export type SecretStore = "keychain" | "secret-service";
export type StoreName = SecretStore | "file";

const SERVICE = "sessionpipe";

export type Runner = (cmd: string, args: string[], input?: string) => { status: number | null; stdout: string };
export const defaultRunner: Runner = (cmd, args, input) => {
  const r = spawnSync(cmd, args, {
    input: input ?? "",
    encoding: "utf8",
    timeout: 8000,
    stdio: ["pipe", "pipe", "ignore"],
  });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "" };
};

/** A sink's item. The machine has one config, so a sink's name is enough — except
 *  where SESSIONPIPE_CONFIG points at another (a second profile, a test): then the
 *  item names that config too, so two configs' sinks of one name never share a key. */
export const sinkAccount = (name: string, what: "token" | "secret" | "headers" = "token"): string => {
  const scope = process.env.SESSIONPIPE_CONFIG
    ? `@${createHash("sha256").update(configFile()).digest("hex").slice(0, 8)}`
    : "";
  return `sink:${name}:${what}${scope}`;
};
export const controlAccount = (machine: string): string => `control:${machine}`;

/** `security -i` reads its commands from stdin, so the value never sits in argv (and in
 *  `ps`). Its parser takes double-quoted words: a value with a quote, a backslash or a
 *  space isn't stored there and stays in the file. */
const KC_SAFE = /^[\x21\x23-\x5b\x5d-\x7e]{1,4096}$/;
const NAME_SAFE = /^[\x20\x21\x23-\x5b\x5d-\x7e]{1,200}$/;

export function secretGet(store: SecretStore, account: string, run: Runner = defaultRunner): string | null {
  const r =
    store === "keychain"
      ? run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"])
      : run("secret-tool", ["lookup", "service", SERVICE, "account", account]);
  if (r.status !== 0) return null;
  const v = r.stdout.replace(/\r?\n$/, "");
  return v || null;
}

export function secretSet(store: SecretStore, account: string, value: string, run: Runner = defaultRunner): boolean {
  if (store === "keychain") {
    if (!KC_SAFE.test(value) || !NAME_SAFE.test(account)) return false;
    run(
      "security",
      ["-i"],
      `add-generic-password -U -s ${SERVICE} -a "${account}" -l "${SERVICE} ${account}" -w "${value}"\n`,
    );
  } else {
    run("secret-tool", ["store", "--label", `${SERVICE} ${account}`, "service", SERVICE, "account", account], value);
  }
  // Trust only a read-back: `security -i` exits 0 whatever its commands did.
  return secretGet(store, account, run) === value;
}

export function secretDel(store: SecretStore, account: string, run: Runner = defaultRunner): void {
  if (store === "keychain") run("security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
  else run("secret-tool", ["clear", "service", SERVICE, "account", account]);
}

/** Can this process write, read back and delete an item in the store right now? */
export function probe(store: SecretStore, run: Runner = defaultRunner): boolean {
  const account = `probe:${randomBytes(6).toString("hex")}`;
  const ok = secretSet(store, account, randomBytes(12).toString("base64url"), run);
  secretDel(store, account, run);
  return ok;
}

/** The best place for secrets on this machine, from this session. SESSIONPIPE_SECRETS
 *  (file | keychain | secret-service) overrides. The Secret Service is used only in a
 *  desktop session: on a server its keyring is locked whenever nobody is logged in,
 *  which is exactly when the daemon needs its token. */
export function bestStore(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  run: Runner = defaultRunner,
): StoreName {
  const want = env.SESSIONPIPE_SECRETS;
  if (want === "file") return "file";
  const candidates: SecretStore[] =
    want === "keychain" || want === "secret-service"
      ? [want]
      : platform === "darwin"
        ? ["keychain"]
        : platform === "linux" && env.DBUS_SESSION_BUS_ADDRESS && (env.DISPLAY || env.WAYLAND_DISPLAY)
          ? ["secret-service"]
          : [];
  for (const s of candidates) if (probe(s, run)) return s;
  return "file";
}

export const storeLabel = (s: StoreName | undefined, platform: NodeJS.Platform = process.platform): string =>
  s === "keychain"
    ? "the macOS Keychain"
    : s === "secret-service"
      ? "the Secret Service keyring"
      : platform === "win32"
        ? "a file under your profile"
        : "a 0600 file";

/** What keeps a key in the config file private: a mode on POSIX; on Windows, where modes
 *  mean nothing, the profile folder's own permissions. */
export const fileKept = (platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? "your profile's permissions" : "0600";

/** `connect`'s line for keys that stay in the file. */
export function keysFileNote(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32") return "under your profile's permissions (Windows has no keychain sessionpipe uses)";
  return `at 0600 — no unlocked keychain in this session${env.SSH_CONNECTION ? " (an ssh shell)" : ""}`;
}

/** Lowercase header names configured on a sink (whether in config.json or in a secret store). */
export function sinkHeaderNames(s: SinkConfig): string[] {
  if (s.header_names?.length) return s.header_names;
  return s.headers ? Object.keys(s.headers) : [];
}

/** Whether a sink carries any credential (bearer token, webhook secret, or OTLP headers). */
export const sinkHasSecrets = (s: SinkConfig): boolean =>
  Boolean(s.token_in || s.token || s.secret || sinkHeaderNames(s).length);

/** Base64url-encode a headers map so values with spaces (e.g. `Basic …`) pass KC_SAFE cleanly. */
const encodeHeaders = (headers: Record<string, string>): string =>
  Buffer.from(JSON.stringify(headers), "utf8").toString("base64url");

function decodeHeaders(raw: string): Record<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v !== "string") return null;
      out[k] = v;
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

/** The sink with its token, secret, and OTLP headers filled in from its store: each item
 *  the store holds, since a sink has a token, a Webhooks secret, OTLP headers, or any
 *  combination. Null when the store can't be read from this process right now (a keychain
 *  locked in an ssh session), or when `header_names` is set and the headers item cannot be
 *  read: the caller leaves the events in the outbox rather than sending them unauthenticated. */
export function sinkWithSecrets(s: SinkConfig, run: Runner = defaultRunner): SinkConfig | null {
  if (!s.token_in) return s;
  const token = secretGet(s.token_in, sinkAccount(s.name), run);
  const secret = secretGet(s.token_in, sinkAccount(s.name, "secret"), run);
  let headers: Record<string, string> | undefined;
  if (s.header_names?.length) {
    const raw = secretGet(s.token_in, sinkAccount(s.name, "headers"), run);
    const decoded = raw ? decodeHeaders(raw) : null;
    if (!decoded) return null;
    headers = decoded;
  }
  if (!token && !secret && !headers) return null;
  return {
    ...s,
    ...(token ? { token } : {}),
    ...(secret ? { secret } : {}),
    ...(headers ? { headers } : {}),
  };
}

/** Store a sink's secrets in `to` (or back in the file) and save the config. */
export function moveSinkSecrets(
  to: StoreName,
  o: { run?: Runner; file?: string; state?: string } = {},
): { moved: string[]; kept: string[] } {
  const run = o.run ?? defaultRunner;
  assertConfigWritable(o.file);
  const snapshot = readConfig(o.file);
  const moved: string[] = [];
  const kept: string[] = [];
  const lockRoot = o.state ?? (o.file ? undefined : stateDir());
  const commit = (name: string, url: string, apply: (target: SinkConfig) => void): void => {
    const release = lockRoot ? takeNamedLock(lockRoot, "config") : null;
    if (lockRoot && !release) throw new Error("config lock is held; try again in a moment");
    try {
      const latest = readConfig(o.file);
      const target = latest.sinks.find((x) => x.name === name && x.url === url);
      if (!target) return;
      apply(target);
      writeConfig(latest, o.file);
    } finally {
      release?.();
    }
  };
  for (const s of snapshot.sinks) {
    const from = s.token_in;
    if ((from ?? "file") === to) continue;
    const full = sinkWithSecrets(s, run);
    if (!full) {
      kept.push(s.name);
      continue;
    }
    const hasHeaders = Boolean(full.headers && Object.keys(full.headers).length);
    if (!full.token && !full.secret && !hasHeaders) continue;
    if (to === "file") {
      commit(s.name, s.url, (target) => {
        if (full.token) target.token = full.token;
        if (full.secret) target.secret = full.secret;
        if (hasHeaders) target.headers = full.headers as Record<string, string>;
        delete target.header_names;
        delete target.token_in;
      });
    } else {
      const headerKeys = hasHeaders ? Object.keys(full.headers as Record<string, string>) : [];
      const encHeaders = hasHeaders ? encodeHeaders(full.headers as Record<string, string>) : null;
      const ok =
        (!full.token || secretSet(to, sinkAccount(s.name), full.token, run)) &&
        (!full.secret || secretSet(to, sinkAccount(s.name, "secret"), full.secret, run)) &&
        (!encHeaders || secretSet(to, sinkAccount(s.name, "headers"), encHeaders, run));
      if (!ok) {
        secretDel(to, sinkAccount(s.name), run);
        secretDel(to, sinkAccount(s.name, "secret"), run);
        secretDel(to, sinkAccount(s.name, "headers"), run);
        kept.push(s.name);
        continue;
      }
      commit(s.name, s.url, (target) => {
        delete target.token;
        delete target.secret;
        delete target.headers;
        if (headerKeys.length) target.header_names = headerKeys;
        target.token_in = to;
      });
    }
    moved.push(s.name);
    if (from) {
      secretDel(from, sinkAccount(s.name), run);
      secretDel(from, sinkAccount(s.name, "secret"), run);
      secretDel(from, sinkAccount(s.name, "headers"), run);
    }
  }
  return { moved, kept };
}

/** Forget a sink's secrets wherever they are (sink remove, uninstall). */
export function dropSinkSecrets(s: SinkConfig, run: Runner = defaultRunner): void {
  if (!s.token_in) return;
  secretDel(s.token_in, sinkAccount(s.name), run);
  secretDel(s.token_in, sinkAccount(s.name, "secret"), run);
  secretDel(s.token_in, sinkAccount(s.name, "headers"), run);
}
