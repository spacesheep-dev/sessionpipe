// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { FactsState } from "../src/adapters/types.js";
import type { FolderEnv } from "../src/folders.js";
import { Outbox } from "../src/outbox.js";
import { safeId } from "../src/paths.js";
import {
  captureSessionOrigin,
  createOriginCache,
  MAX_PARENT_DEPTH,
  type RecordedOrigin,
  resolveSessionRootCwd,
} from "../src/session-origin.js";
import type { Event } from "../src/types.js";
import { ulid } from "../src/ulid.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-origin-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const darwinEnv: FolderEnv = {
  home: "/Users/alice",
  platform: "darwin",
  resolveRealPath: (p) =>
    p === "/Users/alice/loop"
      ? { ok: false, code: "ELOOP" }
      : { ok: true, path: p.replace("/Users/alice/link", "/private/real") },
};

function makeFacts(initial: Record<string, Record<string, unknown>> = {}): FactsState {
  const store = new Map(Object.entries(initial));
  return {
    get: (h, s) => store.get(`${h}/${s}`) ?? {},
    save: (h, s, patch) => {
      store.set(`${h}/${s}`, { ...(store.get(`${h}/${s}`) ?? {}), ...patch });
    },
  };
}

function ev(session: string, opts: { cwd?: string; parent_id?: string | null } = {}): Event {
  return {
    protocol: 1,
    id: ulid(),
    type: "session.started",
    time: "2026-12-18T00:00:00.000Z",
    tier: 0,
    harness: { name: "claude-code" },
    session: { id: session, seq: 0, ...opts },
    privacy: { rulesets: [], pii: false },
    data: {},
  };
}

describe("captureSessionOrigin", () => {
  it("captures resolved, failed, and unknown initial origins with ancestry state", () => {
    expect(captureSessionOrigin(undefined, { rawId: "s1", cwd: "~/link/app", isOpener: true, env: darwinEnv })).toEqual(
      {
        status: "resolved",
        raw_id: "s1",
        cwd: "~/link/app",
        real_cwd: "/private/real/app",
        confirmed_root: true,
      },
    );

    expect(
      captureSessionOrigin(undefined, {
        rawId: "s2",
        cwd: "~/work",
        parentId: "p1",
        isOpener: true,
        env: { home: "/Users/alice", platform: "darwin" },
      }),
    ).toEqual({
      status: "resolved",
      raw_id: "s2",
      cwd: "~/work",
      real_cwd: "/Users/alice/work",
      parent_id: "p1",
    });

    expect(
      captureSessionOrigin(undefined, {
        rawId: "s3",
        cwd: "/open",
        isOpener: false,
        mayHaveLateParent: true,
        env: darwinEnv,
      }),
    ).toEqual({
      status: "resolved",
      raw_id: "s3",
      cwd: "/open",
      real_cwd: "/open",
      confirmed_root: false,
    });

    expect(captureSessionOrigin(undefined, { rawId: "s4", isOpener: true, env: darwinEnv })).toEqual({
      status: "unknown",
      raw_id: "s4",
      confirmed_root: true,
    });

    expect(captureSessionOrigin(undefined, { rawId: "s5", cwd: "relative", isOpener: true, env: darwinEnv })).toEqual({
      status: "failed",
      raw_id: "s5",
      cwd: "relative",
      reason: "invalid_cwd",
      confirmed_root: true,
    });

    expect(
      captureSessionOrigin(undefined, { rawId: "s6", cwd: "/h/[redacted]", isOpener: true, env: darwinEnv }),
    ).toEqual({
      status: "failed",
      raw_id: "s6",
      cwd: "/h/[redacted]",
      reason: "invalid_cwd",
      confirmed_root: true,
    });

    expect(captureSessionOrigin(undefined, { rawId: "s7", cwd: "~/loop", isOpener: true, env: darwinEnv })).toEqual({
      status: "failed",
      raw_id: "s7",
      cwd: "~/loop",
      reason: "unresolvable_ELOOP",
      confirmed_root: true,
    });
  });

  it("enforces immutability, unconfirmed-root transitions, pre-upgrade opener protection, and collision detection", () => {
    const failed: RecordedOrigin = {
      status: "failed",
      raw_id: "s1",
      cwd: "relative",
      reason: "invalid_cwd",
      confirmed_root: true,
    };
    expect(captureSessionOrigin(failed, { rawId: "s1", cwd: "/open", isOpener: false, env: darwinEnv })).toBeNull();

    const unconfirmed: RecordedOrigin = {
      status: "resolved",
      raw_id: "c1",
      cwd: "/open",
      real_cwd: "/open",
      confirmed_root: false,
    };
    expect(
      captureSessionOrigin(unconfirmed, { rawId: "c1", cwd: "/other", isOpener: false, env: darwinEnv }),
    ).toBeNull();
    expect(
      captureSessionOrigin(unconfirmed, { rawId: "c1", cwd: "/other", parentId: "p1", isOpener: true, env: darwinEnv }),
    ).toEqual({
      status: "resolved",
      raw_id: "c1",
      cwd: "/open",
      real_cwd: "/open",
      parent_id: "p1",
    });
    expect(captureSessionOrigin(unconfirmed, { rawId: "c1", cwd: "/other", isOpener: true, env: darwinEnv })).toEqual({
      status: "resolved",
      raw_id: "c1",
      cwd: "/other",
      real_cwd: "/other",
      confirmed_root: true,
    });
    expect(
      captureSessionOrigin(unconfirmed, {
        rawId: "c1",
        cwd: "/other",
        isOpener: false,
        confirmRoot: true,
        env: darwinEnv,
      }),
    ).toEqual({
      status: "resolved",
      raw_id: "c1",
      cwd: "/open",
      real_cwd: "/open",
      confirmed_root: true,
    });
    expect(
      captureSessionOrigin(
        { status: "resolved", cwd: "/open", real_cwd: "/open", confirmed_root: false },
        { rawId: "c-noraw", cwd: "/restricted", isOpener: true, env: darwinEnv },
      ),
    ).toEqual({
      status: "resolved",
      raw_id: "c-noraw",
      cwd: "/restricted",
      real_cwd: "/restricted",
      confirmed_root: true,
    });

    const collided = captureSessionOrigin(unconfirmed, {
      rawId: "c:1",
      cwd: "/open",
      isOpener: true,
      env: darwinEnv,
    });
    expect(collided).toEqual({ status: "failed", raw_id: "c1", reason: "session_id_collision" });
    expect(captureSessionOrigin(collided, { rawId: "c:1", cwd: "/open", isOpener: true, env: darwinEnv })).toBeNull();

    expect(
      captureSessionOrigin(
        { status: "resolved", raw_id: "m1" },
        { rawId: "m1", cwd: "/open", isOpener: true, env: darwinEnv },
      ),
    ).toBeNull();
    expect(
      captureSessionOrigin(
        { status: "failed", raw_id: "m2" },
        { rawId: "m2", cwd: "/open", isOpener: true, env: darwinEnv },
      ),
    ).toBeNull();
    expect(
      captureSessionOrigin(
        { status: "unknown", raw_id: "m3", confirmed_root: false },
        { rawId: "m3", isOpener: true, env: darwinEnv },
      ),
    ).toEqual({ status: "unknown", raw_id: "m3", confirmed_root: true });
    expect(
      captureSessionOrigin(
        { status: "bogus", raw_id: "m4" },
        { rawId: "m4", cwd: "/open", isOpener: true, env: darwinEnv },
      ),
    ).toBeNull();

    expect(
      captureSessionOrigin({ cwd: "relative" }, { rawId: "leg", cwd: "/open", isOpener: false, env: darwinEnv }),
    ).toBeNull();
    expect(
      captureSessionOrigin({ real_cwd: "/private" }, { rawId: "leg", cwd: "/open", isOpener: false, env: darwinEnv }),
    ).toBeNull();
    expect(
      captureSessionOrigin({ parent_id: "p1" }, { rawId: "leg", cwd: "/open", isOpener: false, env: darwinEnv }),
    ).toBeNull();
    expect(captureSessionOrigin({}, { rawId: "empty", cwd: "/open", isOpener: true, env: darwinEnv })).toEqual({
      status: "resolved",
      raw_id: "empty",
      cwd: "/open",
      real_cwd: "/open",
      confirmed_root: true,
    });

    const opener = ev("pre-1", { cwd: "~/link/secret", parent_id: "p0" });
    expect(
      captureSessionOrigin(undefined, {
        rawId: "pre-1",
        cwd: "/open",
        isOpener: false,
        existingOpener: opener,
        env: darwinEnv,
      }),
    ).toEqual({
      status: "resolved",
      raw_id: "pre-1",
      cwd: "~/link/secret",
      real_cwd: "/private/real/secret",
      parent_id: "p0",
    });

    expect(
      captureSessionOrigin(undefined, {
        rawId: "pre:1",
        cwd: "/open",
        isOpener: false,
        existingOpener: opener,
        env: darwinEnv,
      }),
    ).toEqual({
      status: "failed",
      raw_id: "pre-1",
      reason: "session_id_collision",
    });

    const idlessOpener = { ...ev("x", { cwd: "/priv" }), session: { id: "", seq: 0, cwd: "/priv" } };
    expect(
      captureSessionOrigin(undefined, {
        rawId: "fallback-id",
        cwd: "/open",
        isOpener: true,
        existingOpener: idlessOpener,
        env: darwinEnv,
      }),
    ).toEqual({
      status: "resolved",
      raw_id: "fallback-id",
      cwd: "/priv",
      real_cwd: "/priv",
      confirmed_root: true,
    });

    const nonOpenerEvent: Event = { ...ev("leg-child", { cwd: "/open" }), type: "turn.started" };
    expect(
      captureSessionOrigin(undefined, {
        rawId: "leg-child",
        cwd: "/open",
        parentId: "p-priv",
        isOpener: true,
        mayHaveLateParent: true,
        existingOpener: nonOpenerEvent,
        env: darwinEnv,
      }),
    ).toEqual({
      status: "resolved",
      raw_id: "leg-child",
      cwd: "/open",
      real_cwd: "/open",
      parent_id: "p-priv",
    });
    expect(
      captureSessionOrigin(undefined, {
        rawId: "leg-child",
        cwd: "/restricted",
        isOpener: true,
        mayHaveLateParent: true,
        existingOpener: nonOpenerEvent,
        env: darwinEnv,
      }),
    ).toEqual({
      status: "resolved",
      raw_id: "leg-child",
      cwd: "/restricted",
      real_cwd: "/restricted",
      confirmed_root: true,
    });
    expect(
      captureSessionOrigin(undefined, {
        rawId: "leg-child",
        cwd: "/open",
        isOpener: false,
        mayHaveLateParent: true,
        existingOpener: nonOpenerEvent,
        env: darwinEnv,
      }),
    ).toEqual({
      status: "resolved",
      raw_id: "leg-child",
      cwd: "/open",
      real_cwd: "/open",
      confirmed_root: false,
    });
  });
});

describe("resolveSessionRootCwd", () => {
  it("applies facts.origin precedence over outbox opener and legacy facts", () => {
    const outbox = new Outbox(path.join(tmp, "prec"));
    outbox.append({ harness: "claude-code", session: "s-real" }, [ev("s-real", { cwd: "~/from-outbox" })]);
    outbox.append({ harness: "claude-code", session: "s-orig" }, [ev("s-orig", { cwd: "~/from-outbox" })]);
    outbox.append({ harness: "claude-code", session: "s-outbox" }, [ev("s-outbox", { cwd: "~/from-outbox" })]);

    const facts = makeFacts({
      "claude-code/s-real": { origin: { real_cwd: "/private/real", cwd: "~/from-origin" }, cwd: "~/legacy" },
      "claude-code/s-orig": { origin: { cwd: "~/from-origin" }, session: { cwd: "~/legacy-sess" } },
      "claude-code/s-legacy-sess": { session: { cwd: "~/legacy-sess" }, cwd: "~/legacy-flat" },
      "claude-code/s-legacy-flat": { cwd: "~/legacy-flat" },
    });

    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "s-real" })).toEqual({
      kind: "resolved",
      cwd: "/private/real",
      real: true,
      rawId: "s-real",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "s-orig" })).toEqual({
      kind: "resolved",
      cwd: "~/from-origin",
      rawId: "s-orig",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "s-outbox" })).toEqual({
      kind: "resolved",
      cwd: "~/from-outbox",
      rawId: "s-outbox",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "s-legacy-sess" })).toEqual({
      kind: "resolved",
      cwd: "~/legacy-sess",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "s-legacy-flat" })).toEqual({
      kind: "resolved",
      cwd: "~/legacy-flat",
    });
  });

  it("handles v2 RecordedOrigin statuses, unconfirmed roots, redacted markers, and raw-id collisions", () => {
    const outbox = new Outbox(path.join(tmp, "v2"));
    outbox.append({ harness: "claude-code", session: "ok" }, [ev("ok", { cwd: "~/other" })]);
    outbox.append({ harness: "claude-code", session: "redacted-opener" }, [
      ev("redacted-opener", { cwd: "/h/[redacted]" }),
    ]);
    outbox.append({ harness: "claude-code", session: "mismatch" }, [ev("a:b", { cwd: "/open" })]);
    outbox.append({ harness: "claude-code", session: "legacy-mismatch" }, [ev("a:b", { cwd: "/open" })]);

    const facts = makeFacts({
      "claude-code/ok": {
        origin: { status: "resolved", raw_id: "ok", cwd: "~/work", real_cwd: "/real/work", confirmed_root: true },
      },
      "claude-code/ok-no-rawid": {
        origin: { status: "resolved", cwd: "/open", real_cwd: "/open", confirmed_root: true },
      },
      "claude-code/unconfirmed-resolved": {
        origin: { status: "resolved", raw_id: "u1", cwd: "/open", real_cwd: "/open", confirmed_root: false },
      },
      "claude-code/unconfirmed-unknown": {
        origin: { status: "unknown", raw_id: "u2", confirmed_root: false },
      },
      "claude-code/confirmed-unknown": {
        origin: { status: "unknown", raw_id: "u3", confirmed_root: true },
      },
      "claude-code/unknown-child": {
        origin: { status: "unknown", raw_id: "u4", parent_id: "ok" },
      },
      "claude-code/failed-root": {
        origin: { status: "failed", raw_id: "f1", cwd: "rel", reason: "invalid_cwd", confirmed_root: true },
      },
      "claude-code/failed-unconfirmed": {
        origin: { status: "failed", raw_id: "fu1", cwd: "rel", reason: "invalid_cwd", confirmed_root: false },
      },
      "claude-code/malformed-unconfirmed": {
        origin: { status: "resolved", raw_id: "mf1", confirmed_root: false },
      },
      "claude-code/failed-child": {
        origin: { status: "failed", raw_id: "f2", cwd: "rel", reason: "invalid_cwd", parent_id: "ok" },
      },
      "claude-code/collided-with-parent": {
        origin: { status: "failed", raw_id: "a_b", reason: "session_id_collision", parent_id: "ok" },
      },
      "claude-code/collided-no-rawid": {
        origin: { status: "failed", reason: "session_id_collision" },
      },
      "claude-code/redacted-real": {
        origin: { status: "resolved", raw_id: "r1", cwd: "/h/[email]", real_cwd: "/h/[email]", confirmed_root: true },
      },
      "claude-code/redacted-opener": { cwd: "/open" },
      "claude-code/mismatch": {
        origin: { status: "resolved", raw_id: "a_b", cwd: "/open", real_cwd: "/open", confirmed_root: true },
      },
      "claude-code/legacy-mismatch": {
        origin: { raw_id: "a_b", cwd: "/open" },
      },
    });

    expect(
      resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "ok" }, { expectedRawId: "ok" }),
    ).toEqual({
      kind: "resolved",
      cwd: "/real/work",
      real: true,
      rawId: "ok",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "ok-no-rawid" })).toEqual({
      kind: "resolved",
      cwd: "/open",
      real: true,
    });
    expect(
      resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "ok" }, { expectedRawId: "other" }),
    ).toEqual({ kind: "unknown_cwd" });

    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "unconfirmed-resolved" })).toEqual({
      kind: "unresolved_parent",
      parentId: "",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "unconfirmed-unknown" })).toEqual({
      kind: "unresolved_parent",
      parentId: "",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "confirmed-unknown" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "unknown-child" })).toEqual({
      kind: "resolved",
      cwd: "/real/work",
      real: true,
      rawId: "u4",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "failed-root" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "failed-unconfirmed" })).toEqual({
      kind: "unresolved_parent",
      parentId: "",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "malformed-unconfirmed" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "failed-child" })).toEqual({
      kind: "resolved",
      cwd: "/real/work",
      real: true,
      rawId: "f2",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "collided-with-parent" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "collided-no-rawid" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "redacted-real" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "redacted-opener" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "mismatch" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "legacy-mismatch" })).toEqual({
      kind: "unknown_cwd",
    });
  });

  it("walks multi-hop parent chains with alias resolution and memoizes in OriginCache", () => {
    const outbox = new Outbox(path.join(tmp, "chain"));
    outbox.append({ harness: "claude-code", session: "root" }, [ev("root", { cwd: "~/secret" })]);
    outbox.append({ harness: "claude-code", session: "mid" }, [ev("mid", { cwd: "~/other", parent_id: "root-alias" })]);
    outbox.append({ harness: "claude-code", session: "leaf" }, [ev("leaf", { cwd: "~/public" })]);

    const baseFacts = makeFacts({
      "claude-code/root": { origin: { real_cwd: "/private/secret" } },
      "claude-code/leaf": { session: { parent_id: "mid" } },
    });
    const getSpy = vi.spyOn(baseFacts, "get");
    const cache = createOriginCache();
    const resolveAlias = (_h: string, s: string) => (s === "root-alias" ? "root" : undefined);

    const r1 = resolveSessionRootCwd(
      outbox,
      baseFacts,
      { harness: "claude-code", session: "leaf" },
      { cache, resolveAlias },
    );
    expect(r1).toEqual({ kind: "resolved", cwd: "/private/secret", real: true, rawId: "leaf" });
    expect(getSpy).toHaveBeenCalledTimes(3);

    const r2 = resolveSessionRootCwd(
      outbox,
      baseFacts,
      { harness: "claude-code", session: "leaf" },
      { cache, resolveAlias },
    );
    expect(r2).toEqual(r1);
    expect(getSpy).toHaveBeenCalledTimes(3);
  });

  it("fails closed on cycles, excessive parent depth, missing self, and root without cwd", () => {
    const outbox = new Outbox(path.join(tmp, "fail"));
    const facts = makeFacts({
      "claude-code/self-cycle": { origin: { parent_id: "self-cycle", cwd: "~/a" } },
      "claude-code/a": { origin: { parent_id: "b", cwd: "~/a" } },
      "claude-code/b": { origin: { parent_id: "a", cwd: "~/b" } },
      "claude-code/no-cwd": { origin: ["not-an-object"], session: null, title: "x" },
    });

    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "self-cycle" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "a" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "does-not-exist" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "no-cwd" })).toEqual({
      kind: "unknown_cwd",
    });

    mkdirSync(outbox.dir("claude-code"), { recursive: true });
    writeFileSync(outbox.file({ harness: "claude-code", session: "empty-obj" }), "{}\n");
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "empty-obj" })).toEqual({
      kind: "unknown_cwd",
    });

    const deepEntries: Record<string, Record<string, unknown>> = {
      [`claude-code/n${MAX_PARENT_DEPTH}`]: { origin: { cwd: "~/root" } },
    };
    for (let i = 0; i < MAX_PARENT_DEPTH; i++) {
      deepEntries[`claude-code/n${i}`] = { origin: { parent_id: `n${i + 1}` } };
    }
    const maxFacts = makeFacts(deepEntries);
    expect(resolveSessionRootCwd(outbox, maxFacts, { harness: "claude-code", session: "n0" })).toEqual({
      kind: "resolved",
      cwd: "~/root",
    });

    deepEntries[`claude-code/n${MAX_PARENT_DEPTH}`] = { origin: { parent_id: `n${MAX_PARENT_DEPTH + 1}` } };
    deepEntries[`claude-code/n${MAX_PARENT_DEPTH + 1}`] = { origin: { cwd: "~/too-deep" } };
    const overFacts = makeFacts(deepEntries);
    expect(resolveSessionRootCwd(outbox, overFacts, { harness: "claude-code", session: "n0" })).toEqual({
      kind: "unknown_cwd",
    });
  });

  it("distinguishes unresolved_parent from unknown_cwd and surfaces unreadable outbox errors", () => {
    const outbox = new Outbox(path.join(tmp, "pending"));
    outbox.append({ harness: "claude-code", session: "orphan" }, [
      ev("orphan", { cwd: "~/public", parent_id: "missing-parent" }),
    ]);

    const cache = createOriginCache();
    expect(
      resolveSessionRootCwd(outbox, makeFacts(), { harness: "claude-code", session: "orphan" }, { cache }),
    ).toEqual({
      kind: "unresolved_parent",
      parentId: "missing-parent",
    });

    const dirRef = { harness: "claude-code", session: "is-a-dir" };
    mkdirSync(outbox.file(dirRef), { recursive: true });
    expect(resolveSessionRootCwd(outbox, makeFacts(), dirRef, { cache })).toEqual({
      kind: "unreadable",
      file: outbox.file(dirRef),
      code: "EISDIR",
    });

    const fakeOutbox = Object.create(outbox) as Outbox;
    fakeOutbox.readHead = () => {
      throw new Error("no code");
    };
    const errRef = { harness: "claude-code", session: "no-code" };
    expect(resolveSessionRootCwd(fakeOutbox, makeFacts(), errRef)).toEqual({
      kind: "unreadable",
      file: outbox.file(errRef),
      code: "UNKNOWN",
    });
  });

  it("blocks unreadable facts, legacy opener without cwd, and colliding ancestor raw IDs", () => {
    const outbox = new Outbox(path.join(tmp, "hardened"));
    outbox.append({ harness: "claude-code", session: "legacy-nocwd" }, [ev("legacy-nocwd")]);
    outbox.append({ harness: "opencode", session: "a_b" }, [ev("a_b", { cwd: "/open" })]);
    outbox.append({ harness: "opencode", session: "child-colon" }, [
      ev("child-colon", { cwd: "/private", parent_id: "a:b" }),
    ]);
    outbox.append({ harness: "opencode", session: "child-noraw" }, [
      ev("child-noraw", { cwd: "/private", parent_id: "x:y" }),
    ]);

    const checkedFacts: FactsState = {
      get: (h, s) => {
        const sid = safeId(s);
        if (h === "claude-code" && sid === "legacy-nocwd") return { session: { cwd: "/open" } };
        if (h === "opencode" && sid === "x_y") return { origin: { cwd: "/open" } };
        return {};
      },
      readChecked: (h, s) => {
        if (h === "claude-code" && s === "unreadable-facts") {
          return { ok: false, file: "/state/facts/claude-code/unreadable-facts.json", code: "EACCES" };
        }
        return { ok: true, data: checkedFacts.get(h, s) };
      },
      save: () => {},
    };

    expect(
      resolveSessionRootCwd(outbox, checkedFacts, { harness: "claude-code", session: "unreadable-facts" }),
    ).toEqual({
      kind: "unreadable",
      file: "/state/facts/claude-code/unreadable-facts.json",
      code: "EACCES",
    });
    expect(resolveSessionRootCwd(outbox, checkedFacts, { harness: "claude-code", session: "legacy-nocwd" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, checkedFacts, { harness: "opencode", session: "child-colon" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(resolveSessionRootCwd(outbox, checkedFacts, { harness: "opencode", session: "child-noraw" })).toEqual({
      kind: "unknown_cwd",
    });
    expect(
      resolveSessionRootCwd(outbox, checkedFacts, { harness: "opencode", session: "x:y" }, { expectedRawId: "x:y" }),
    ).toEqual({
      kind: "unknown_cwd",
    });
  });
});
