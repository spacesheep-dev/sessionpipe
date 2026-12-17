// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { realPath, resolveRealPath } from "../src/paths.js";
import { realPath as triggerRealPath } from "../src/triggers/places.js";

const fake = vi.hoisted(() => ({
  native: null as ((p: string) => string) | null,
}));

vi.mock("node:fs", async (original) => {
  const m = await original<typeof import("node:fs")>();
  const wrapped = Object.assign((...a: Parameters<typeof m.realpathSync>) => m.realpathSync(...a), {
    native: ((p: string, ...rest: unknown[]) => {
      if (fake.native) return fake.native(p);
      return (m.realpathSync.native as (...x: unknown[]) => string)(p, ...rest);
    }) as typeof m.realpathSync.native,
  });
  return { ...m, realpathSync: wrapped };
});

const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-paths-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  fake.native = null;
});

describe("resolveRealPath and realPath", () => {
  it("resolves existing paths, symlinks, empty string, and triggers/places re-export", () => {
    const target = path.join(tmp, "RealDir");
    mkdirSync(target);
    const link = path.join(tmp, "link-dir");
    symlinkSync(target, link);

    const expected = realpathSync.native(target);
    expect(resolveRealPath(target)).toEqual({ ok: true, path: expected });
    expect(resolveRealPath(link)).toEqual({ ok: true, path: expected });
    expect(resolveRealPath("")).toEqual({ ok: true, path: realpathSync.native(".") });
    expect(realPath(link)).toBe(expected);
    expect(triggerRealPath).toBe(realPath);
  });

  it("follows symlinks before resolving .. segments for existing and missing tails", () => {
    const pkg = path.join(tmp, "real-pkg");
    const coreDir = path.join(pkg, "core");
    const cliDir = path.join(pkg, "cli");
    const links = path.join(tmp, "links");
    mkdirSync(coreDir, { recursive: true });
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(links, { recursive: true });
    const coreLink = path.join(links, "core-link");
    symlinkSync(coreDir, coreLink);

    const realPkg = realpathSync.native(pkg);
    const realCli = realpathSync.native(cliDir);
    const realCore = realpathSync.native(coreDir);

    expect(resolveRealPath(`${coreLink}${path.sep}..${path.sep}cli`)).toEqual({ ok: true, path: realCli });
    expect(resolveRealPath(`${coreLink}${path.sep}..${path.sep}missing`)).toEqual({
      ok: true,
      path: path.join(realPkg, "missing"),
    });
    expect(resolveRealPath(`${coreLink}${path.sep}missing${path.sep}..`)).toEqual({
      ok: true,
      path: realCore,
    });
  });

  it("walks up to the nearest existing ancestor on ENOENT and ENOTDIR", () => {
    const dir = path.join(tmp, "anc");
    mkdirSync(dir);
    const realDir = realpathSync.native(dir);
    expect(resolveRealPath(path.join(dir, "missing", "deep"))).toEqual({
      ok: true,
      path: path.join(realDir, "missing", "deep"),
    });

    const file = path.join(dir, "regular.txt");
    writeFileSync(file, "x");
    expect(resolveRealPath(path.join(file, "child"))).toEqual({
      ok: true,
      path: path.join(realDir, "regular.txt", "child"),
    });
  });

  it("fails closed on symlink loops and falls back only in realPath", () => {
    const a = path.join(tmp, "loop-a");
    const b = path.join(tmp, "loop-b");
    symlinkSync(b, a);
    symlinkSync(a, b);

    const res = resolveRealPath(a);
    expect(res).toEqual({ ok: false, code: "ELOOP" });
    expect(realPath(a)).toBe(path.resolve(a));
  });

  it("surfaces EACCES, parent resolution errors, UNKNOWN codes, and stops at root ENOENT", () => {
    fake.native = () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    };
    expect(resolveRealPath("/some/dir")).toEqual({ ok: false, code: "EACCES" });

    fake.native = () => {
      throw new Error("no errno code");
    };
    expect(resolveRealPath("/some/dir")).toEqual({ ok: false, code: "UNKNOWN" });

    fake.native = (p: string) => {
      if (p.endsWith("child")) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    };
    expect(resolveRealPath("/locked/child")).toEqual({ ok: false, code: "EPERM" });

    const root = path.parse(tmp).root;
    fake.native = () => {
      throw Object.assign(new Error("missing root"), { code: "ENOENT" });
    };
    expect(resolveRealPath(root)).toEqual({ ok: true, path: root });
  });
});
