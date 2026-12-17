// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { FactsState } from "../src/adapters/types.js";
import { Outbox } from "../src/outbox.js";
import { createOriginCache, MAX_PARENT_DEPTH, resolveSessionRootCwd } from "../src/session-origin.js";
import type { Event } from "../src/types.js";
import { ulid } from "../src/ulid.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-origin-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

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
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "s-orig" })).toEqual({
      kind: "resolved",
      cwd: "~/from-origin",
    });
    expect(resolveSessionRootCwd(outbox, facts, { harness: "claude-code", session: "s-outbox" })).toEqual({
      kind: "resolved",
      cwd: "~/from-outbox",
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
    expect(r1).toEqual({ kind: "resolved", cwd: "/private/secret", real: true });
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
});
