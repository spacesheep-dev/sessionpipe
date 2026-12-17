// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";
import {
  canonicalFolder,
  changeExcludeFolders,
  compileSinkFolderFilter,
  expandFolder,
  type FolderEnv,
  isBroadExcludeFolder,
  isFolderPathShape,
  isFolderWithin,
  isSessionExcluded,
  MAX_EXCLUDE_FOLDER_LEN,
  MAX_EXCLUDE_FOLDERS,
  normalizeFolderPath,
  validateExcludeFolder,
} from "../src/folders.js";

const darwinEnv: FolderEnv = { home: "/Users/alice", platform: "darwin" };
const linuxEnv: FolderEnv = { home: "/home/alice", platform: "linux" };
const winEnv: FolderEnv = { home: "C:\\Users\\Alice", platform: "win32" };

describe("expandFolder and canonicalFolder", () => {
  it("expands tilde without collapsing .. and leaves absolute paths unchanged", () => {
    expect(expandFolder("~", "/Users/alice", "darwin")).toBe("/Users/alice");
    expect(expandFolder("~/", "/Users/alice", "darwin")).toBe("/Users/alice");
    expect(expandFolder("~/work/sub", "/Users/alice", "darwin")).toBe("/Users/alice/work/sub");
    expect(expandFolder("~/link/../other", "/Users/alice", "darwin")).toBe("/Users/alice/link/../other");
    expect(expandFolder("~/work", "/", "linux")).toBe("/work");
    expect(expandFolder("~\\work\\sub", "C:\\Users\\Alice", "win32")).toBe("C:\\Users\\Alice\\work\\sub");
    expect(expandFolder("~/link/../other", "C:\\Users\\Alice", "win32")).toBe("C:\\Users\\Alice\\link\\..\\other");
    expect(expandFolder("~/work", "C:\\", "win32")).toBe("C:\\work");
    expect(expandFolder("/opt/app", "/Users/alice", "linux")).toBe("/opt/app");
  });

  it("canonicalizes home-relative, UNC, and platform case-sensitive paths", () => {
    expect(canonicalFolder("/Users/alice", "/Users/alice", "darwin")).toBe("~");
    expect(canonicalFolder("/Users/ALICE/Work/Repo", "/Users/alice", "darwin")).toBe("~/Work/Repo");
    expect(canonicalFolder("/opt/shared", "/Users/alice", "darwin")).toBe("/opt/shared");

    expect(canonicalFolder("/home/Alice/work", "/home/alice", "linux")).toBe("/home/Alice/work");
    expect(canonicalFolder("/home/alice/work", "/home/alice", "linux")).toBe("~/work");
    expect(canonicalFolder("/sub", "/", "linux")).toBe("~/sub");

    expect(canonicalFolder("C:\\users\\alice\\Work\\Repo", "C:\\Users\\Alice", "win32")).toBe("~/Work/Repo");
    expect(canonicalFolder("C:\\Users\\Alice", "C:\\Users\\Alice", "win32")).toBe("~");
    expect(canonicalFolder("D:\\Other", "C:\\Users\\Alice", "win32")).toBe("D:\\Other");
    expect(canonicalFolder("C:\\Sub", "C:\\", "win32")).toBe("~/Sub");
    expect(canonicalFolder("\\\\server\\share\\private", "C:\\Users\\Alice", "win32")).toBe(
      "\\\\server\\share\\private",
    );
  });
});

describe("normalizeFolderPath and isFolderWithin", () => {
  it("normalizes NFC/NFD, platform casing, and Windows trailing dots/spaces", () => {
    const nfc = "/Users/alice/caf\u00e9";
    const nfd = "/Users/alice/cafe\u0301";
    expect(normalizeFolderPath(nfc, "darwin")).toBe(normalizeFolderPath(nfd, "darwin"));
    expect(normalizeFolderPath("/Users/Alice/Work", "darwin")).toBe("/users/alice/work");
    expect(normalizeFolderPath("/home/Alice/Work", "linux")).toBe("/home/Alice/Work");
    expect(normalizeFolderPath("C:\\Work. \\Secret...\\sub  ", "win32")).toBe("c:\\work\\secret\\sub");
    expect(normalizeFolderPath("C:\\...\\sub", "win32")).toBe("c:\\\\sub");
  });

  it("matches whole path segments only and rejects cross-drive containment", () => {
    expect(isFolderWithin("/users/alice/work", "/users/alice/work", "darwin")).toBe(true);
    expect(isFolderWithin("/users/alice/work/sub", "/users/alice/work", "darwin")).toBe(true);
    expect(isFolderWithin("/users/alice/work/..weird", "/users/alice/work", "darwin")).toBe(true);
    expect(isFolderWithin("/users/alice/workspace", "/users/alice/work", "darwin")).toBe(false);
    expect(isFolderWithin("/users/alice", "/users/alice/work", "darwin")).toBe(false);
    expect(isFolderWithin("c:\\work\\sub", "c:\\work", "win32")).toBe(true);
    expect(isFolderWithin("d:\\work\\sub", "c:\\work", "win32")).toBe(false);
  });
});

describe("isFolderPathShape and isBroadExcludeFolder", () => {
  it("validates platform-agnostic and platform-specific absolute, UNC, and ~ paths", () => {
    for (const ok of [
      "/",
      "/abs",
      "C:\\abs",
      "C:/abs",
      "\\\\server\\share",
      "\\\\server\\share\\dir",
      "~",
      "~/a",
      "~\\a",
    ]) {
      expect(isFolderPathShape(ok), ok).toBe(true);
    }
    for (const bad of ["", "rel", "./rel", "../rel", "~bob", "~bob/dir", "C:rel", "\\\\server", "\\\\server\\"]) {
      expect(isFolderPathShape(bad), bad).toBe(false);
    }

    for (const ok of ["/", "/abs", "~", "~/a"]) {
      expect(isFolderPathShape(ok, "darwin"), `darwin:${ok}`).toBe(true);
    }
    for (const bad of ["C:\\abs", "C:/abs", "\\\\server\\share", "~\\a", "rel"]) {
      expect(isFolderPathShape(bad, "darwin"), `darwin:${bad}`).toBe(false);
    }

    for (const ok of ["C:\\abs", "C:/abs", "\\\\server\\share", "\\\\server\\share\\dir", "~", "~/a", "~\\a"]) {
      expect(isFolderPathShape(ok, "win32"), `win32:${ok}`).toBe(true);
    }
    for (const bad of ["/", "/abs", "\\\\server", "\\\\server\\", "C:rel", "rel"]) {
      expect(isFolderPathShape(bad, "win32"), `win32:${bad}`).toBe(false);
    }
  });

  it("flags home, drive roots, and UNC share roots as broad without blocking them", () => {
    expect(isBroadExcludeFolder("/Users/alice", "/Users/alice", "darwin")).toBe(true);
    expect(isBroadExcludeFolder("/Users/ALICE", "/Users/alice", "darwin")).toBe(true);
    expect(isBroadExcludeFolder("/", "/Users/alice", "darwin")).toBe(true);
    expect(isBroadExcludeFolder("/Users/alice/work", "/Users/alice", "darwin")).toBe(false);
    expect(isBroadExcludeFolder("C:\\", "C:\\Users\\Alice", "win32")).toBe(true);
    expect(isBroadExcludeFolder("D:\\", "C:\\Users\\Alice", "win32")).toBe(true);
    expect(isBroadExcludeFolder("C:\\Users\\Alice", "C:\\Users\\Alice", "win32")).toBe(true);
    expect(isBroadExcludeFolder("C:\\Users\\Alice\\work", "C:\\Users\\Alice", "win32")).toBe(false);
    expect(isBroadExcludeFolder("\\\\server\\share", "C:\\Users\\Alice", "win32")).toBe(true);
    expect(isBroadExcludeFolder("\\\\server\\share\\private", "C:\\Users\\Alice", "win32")).toBe(false);
  });
});

describe("validateExcludeFolder", () => {
  it("rejects empty, overlong, hidden chars, ~user, foreign, and relative paths without cwd", () => {
    expect(validateExcludeFolder("", darwinEnv)).toEqual({ ok: false, error: "folder path cannot be empty" });
    expect(validateExcludeFolder(`/${"a".repeat(MAX_EXCLUDE_FOLDER_LEN)}`, darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("/Users/alice/bad\npath", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("/Users/alice/bad\u200bpath", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("~other/secret", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("~other", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("~\\bad", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("~other", winEnv).ok).toBe(false);
    expect(validateExcludeFolder("relative/dir", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("C:\\private", linuxEnv).ok).toBe(false);
    expect(validateExcludeFolder("C:\\private", { ...linuxEnv, cwd: "/home/alice" }).ok).toBe(false);
    expect(validateExcludeFolder("\\\\server\\share\\priv", { ...linuxEnv, cwd: "/home/alice" }).ok).toBe(false);
    expect(validateExcludeFolder("/posix/dir", winEnv).ok).toBe(false);
    expect(validateExcludeFolder("/posix/dir", { ...winEnv, cwd: "C:\\Users\\Alice" }).ok).toBe(false);
  });

  it("preserves .. for symlink resolution, handles UNC, and checks resolved length", () => {
    expect(validateExcludeFolder("./secret", { ...darwinEnv, cwd: "/Users/alice/work" })).toEqual({
      ok: true,
      folder: "~/work/secret",
      expanded: "/Users/alice/work/secret",
    });
    expect(validateExcludeFolder("~/work/../secret", darwinEnv)).toEqual({
      ok: true,
      folder: "~/secret",
      expanded: "/Users/alice/work/../secret",
    });
    expect(validateExcludeFolder("./link/../secret", { ...darwinEnv, cwd: "/Users/alice/work" })).toEqual({
      ok: true,
      folder: "~/work/secret",
      expanded: "/Users/alice/work/./link/../secret",
    });
    expect(validateExcludeFolder("\\\\server\\share\\private", winEnv)).toEqual({
      ok: true,
      folder: "\\\\server\\share\\private",
      expanded: "\\\\server\\share\\private",
    });
    const longCwd = `/opt/${"a".repeat(MAX_EXCLUDE_FOLDER_LEN)}`;
    expect(validateExcludeFolder("sub", { ...darwinEnv, cwd: longCwd }).ok).toBe(false);
  });
});

describe("compileSinkFolderFilter and isSessionExcluded", () => {
  it("handles none and rejects null, non-array, foreign, and unresolvable configs by failing closed", () => {
    expect(compileSinkFolderFilter(undefined, darwinEnv)).toEqual({ kind: "none" });
    expect(compileSinkFolderFilter([], darwinEnv)).toEqual({ kind: "none" });
    expect(isSessionExcluded({ kind: "none" }, undefined)).toEqual({ excluded: false });

    for (const malformed of [null, {}, false, "", 42, "~/work"]) {
      const f = compileSinkFolderFilter(malformed, darwinEnv);
      expect(f.kind, String(malformed)).toBe("invalid");
      expect(isSessionExcluded(f, "~/other")).toEqual({ excluded: true, reason: "invalid_config" });
    }

    const tooMany = compileSinkFolderFilter(
      Array.from({ length: MAX_EXCLUDE_FOLDERS + 1 }, (_, i) => `/tmp/d${i}`),
      darwinEnv,
    );
    expect(tooMany.kind).toBe("invalid");

    expect(compileSinkFolderFilter([123], darwinEnv).kind).toBe("invalid");
    expect(compileSinkFolderFilter(["relative/path"], darwinEnv).kind).toBe("invalid");
    expect(compileSinkFolderFilter(["C:\\private"], linuxEnv).kind).toBe("invalid");

    const broken = compileSinkFolderFilter(["~/loop"], {
      ...darwinEnv,
      resolveRealPath: () => ({ ok: false, code: "ELOOP" }),
    });
    expect(broken.kind).toBe("invalid");
  });

  it("matches exact/nested, UNC, NFC/NFD, case rules, symlinks, .. traversal, and frozen real_cwd", () => {
    const darwinFilter = compileSinkFolderFilter(["~/Secret", "/opt/caf\u00e9"], darwinEnv);
    expect(isSessionExcluded(darwinFilter, undefined)).toEqual({ excluded: true, reason: "unknown_cwd" });
    expect(isSessionExcluded(darwinFilter, "")).toEqual({ excluded: true, reason: "unknown_cwd" });
    expect(isSessionExcluded(darwinFilter, "relative/dir")).toEqual({ excluded: true, reason: "unknown_cwd" });
    expect(isSessionExcluded(darwinFilter, "C:\\Secret")).toEqual({ excluded: true, reason: "unknown_cwd" });
    expect(isSessionExcluded(darwinFilter, "~/secret/sub")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(darwinFilter, "/Users/alice/SECRET")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(darwinFilter, "/opt/cafe\u0301/app")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(darwinFilter, "~/Secretaries")).toEqual({ excluded: false });

    const linuxFilter = compileSinkFolderFilter(["~/Secret"], linuxEnv);
    expect(isSessionExcluded(linuxFilter, "~/Secret/sub")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(linuxFilter, "~/secret/sub")).toEqual({ excluded: false });

    const winFilter = compileSinkFolderFilter(["C:\\Work.\\Secret", "\\\\server\\share\\private"], winEnv);
    expect(isSessionExcluded(winFilter, "c:/work/secret  /sub")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(winFilter, "D:\\Work\\Secret")).toEqual({ excluded: false });
    expect(isSessionExcluded(winFilter, "\\\\server\\share\\private\\sub")).toEqual({
      excluded: true,
      reason: "matched",
    });
    expect(isSessionExcluded(winFilter, "\\\\server\\other\\private")).toEqual({ excluded: false });
    expect(isSessionExcluded(winFilter, "/posix/path")).toEqual({ excluded: true, reason: "unknown_cwd" });

    const symlinkMap: Record<string, string> = {
      "/Users/alice/link": "/private/secret",
      "/Users/alice/other/child": "/private/secret/child",
      "/Users/alice/link/../cli": "/private/cli",
      "/private/secret/moved": "/public/moved",
    };
    const resolver = vi.fn((p: string) => {
      if (p === "/Users/alice/bad") return { ok: false as const, code: "EACCES" };
      return { ok: true as const, path: symlinkMap[p] ?? p };
    });
    const realFilter = compileSinkFolderFilter(["~/link", "~/link/../cli"], {
      ...darwinEnv,
      resolveRealPath: resolver,
    });
    expect(isSessionExcluded(realFilter, "/Users/alice/other/child")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(realFilter, "/private/cli/app")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(realFilter, "/Users/alice/bad")).toEqual({ excluded: true, reason: "unresolvable_cwd" });
    expect(isSessionExcluded(realFilter, "/Users/alice/public")).toEqual({ excluded: false });

    resolver.mockClear();
    expect(isSessionExcluded(realFilter, "/private/secret/moved", { real: true })).toEqual({
      excluded: true,
      reason: "matched",
    });
    expect(resolver).not.toHaveBeenCalled();

    const retargetedFilter = compileSinkFolderFilter(["/var/app/restricted", "/", "~/a/../b"], {
      home: "/var/app/home",
      platform: "darwin",
      resolveRealPath: (p) => {
        if (p === "/var/app/restricted") return { ok: true, path: "/private/var/app/open" };
        if (p === "/var/app") return { ok: true, path: "/private/var/app" };
        if (p === "/var/app/home/a/../b") return { ok: true, path: "/private/var/app/home/b" };
        return { ok: true, path: p };
      },
    });
    expect(isSessionExcluded(retargetedFilter, "/private/var/app/restricted/project", { real: true })).toEqual({
      excluded: true,
      reason: "matched",
    });
    expect(isSessionExcluded(retargetedFilter, "/private/var/app/open/project", { real: true })).toEqual({
      excluded: true,
      reason: "matched",
    });

    const parentFailFilter = compileSinkFolderFilter(["/restricted/sub"], {
      home: "/home/alice",
      platform: "linux",
      resolveRealPath: (p) => (p === "/restricted" ? { ok: false, code: "EACCES" } : { ok: true, path: "/open/sub" }),
    });
    expect(isSessionExcluded(parentFailFilter, "/restricted/sub/proj", { real: true })).toEqual({
      excluded: true,
      reason: "matched",
    });
    expect(isSessionExcluded(parentFailFilter, "/open/sub/proj", { real: true })).toEqual({
      excluded: true,
      reason: "matched",
    });

    const dotdotNoResolver = compileSinkFolderFilter(["~/a/../secret"], linuxEnv);
    expect(isSessionExcluded(dotdotNoResolver, "/home/alice/secret/app")).toEqual({
      excluded: true,
      reason: "matched",
    });
  });
});

describe("changeExcludeFolders", () => {
  it("adds once per realpath, resolves .. across symlinks, handles UNC, and enforces limits", () => {
    const symlinkMap: Record<string, string> = {
      "/users/alice/alias": "/private/work/secret",
      "/users/alice/real-secret": "/private/work/secret",
      "/users/alice/core-link/../cli": "/repo/packages/cli",
      "/users/alice/long-link/../out": `/opt/${"z".repeat(MAX_EXCLUDE_FOLDER_LEN)}`,
    };
    const resolver = vi.fn((p: string) =>
      p === "/Users/alice/loop"
        ? { ok: false as const, code: "ELOOP" }
        : { ok: true as const, path: symlinkMap[p.toLowerCase()] ?? p },
    );
    const res = changeExcludeFolders(
      [],
      "add",
      [
        "./real-secret",
        "~/alias",
        "~/REAL-SECRET",
        "~/core-link/../cli",
        "~/long-link/../out",
        "~/missing",
        "~",
        "/",
        "~/file.txt",
        "~bad",
        "/Users/alice/loop",
      ],
      {
        ...darwinEnv,
        cwd: "/Users/alice",
        resolveRealPath: resolver,
        statKind: (p) => (p.endsWith("file.txt") ? "file" : p.endsWith("missing") ? "missing" : "dir"),
      },
    );

    expect(res.changed).toBe(true);
    expect(res.folders).toEqual(["/private/work/secret", "/repo/packages/cli", "~/missing", "~", "/"]);
    expect(res.items).toEqual([
      { status: "added", input: "./real-secret", folder: "/private/work/secret", missing: false, broad: false },
      { status: "already", input: "~/alias", folder: "/private/work/secret" },
      { status: "already", input: "~/REAL-SECRET", folder: "/private/work/secret" },
      { status: "added", input: "~/core-link/../cli", folder: "/repo/packages/cli", missing: false, broad: false },
      {
        status: "rejected",
        input: "~/long-link/../out",
        error: `resolved folder path is longer than ${MAX_EXCLUDE_FOLDER_LEN} characters`,
      },
      { status: "added", input: "~/missing", folder: "~/missing", missing: true, broad: false },
      { status: "added", input: "~", folder: "~", missing: false, broad: true },
      { status: "added", input: "/", folder: "/", missing: false, broad: true },
      { status: "rejected", input: "~/file.txt", error: "is a file, not a folder" },
      { status: "rejected", input: "~bad", error: "only ~ and ~/... are supported, not ~user" },
      { status: "rejected", input: "/Users/alice/loop", error: "could not resolve path (ELOOP)" },
    ]);

    const homeFailRes = changeExcludeFolders([], "add", ["~/link-to-home-sub"], {
      ...darwinEnv,
      cwd: "/Users/alice",
      resolveRealPath: (p) =>
        p === "/Users/alice" ? { ok: false, code: "EACCES" } : { ok: true, path: "/Users/alice/real-sub" },
    });
    expect(homeFailRes.folders).toEqual(["~/real-sub"]);

    const singleResolver = vi.fn((p: string) => ({ ok: true as const, path: p }));
    changeExcludeFolders([], "add", ["~/single"], {
      ...darwinEnv,
      cwd: "/Users/alice",
      resolveRealPath: singleResolver,
    });
    expect(singleResolver).toHaveBeenCalledTimes(1);

    const uncAdd = changeExcludeFolders([], "add", ["\\\\server\\share\\private"], {
      ...winEnv,
      cwd: "C:\\Users\\Alice",
    });
    expect(uncAdd.folders).toEqual(["\\\\server\\share\\private"]);
    expect(compileSinkFolderFilter(uncAdd.folders, winEnv).kind).toBe("exclude");

    const full = Array.from({ length: MAX_EXCLUDE_FOLDERS }, (_, i) => `/tmp/d${i}`);
    const over = changeExcludeFolders(full, "add", ["/tmp/overflow"], { ...darwinEnv, cwd: "/Users/alice" });
    expect(over.changed).toBe(false);
    expect(over.items).toEqual([
      {
        status: "rejected",
        input: "/tmp/overflow",
        error: `at most ${MAX_EXCLUDE_FOLDERS} excluded folders are allowed`,
      },
    ]);
  });

  it("removes by resolved path, falls back to literal match on resolve error, dedupes duplicates, and clears", () => {
    const symlinkMap: Record<string, string> = {
      "/users/alice/link": "/private/secret",
      "/users/alice/real": "/private/secret",
    };
    const rem = changeExcludeFolders(
      ["~/link", "/Users/alice/REAL", "~/keep", "/Users/alice/broken"],
      "remove",
      ["~/real", "/Users/alice/broken", "~/nope", ""],
      {
        ...darwinEnv,
        cwd: "/Users/alice",
        resolveRealPath: (p) =>
          p === "/Users/alice/broken"
            ? { ok: false, code: "ELOOP" }
            : { ok: true, path: symlinkMap[p.toLowerCase()] ?? p },
      },
    );
    expect(rem.changed).toBe(true);
    expect(rem.folders).toEqual(["~/keep"]);
    expect(rem.items).toEqual([
      { status: "removed", input: "~/real", folder: "~/link" },
      { status: "removed", input: "/Users/alice/broken", folder: "/Users/alice/broken" },
      { status: "absent", input: "~/nope", folder: "~/nope" },
      { status: "rejected", input: "", error: "folder path cannot be empty" },
    ]);

    const cleared = changeExcludeFolders(["~/a", "~/b"], "clear", [], { ...darwinEnv, cwd: "/Users/alice" });
    expect(cleared).toEqual({
      folders: [],
      changed: true,
      items: [
        { status: "removed", input: "~/a", folder: "~/a" },
        { status: "removed", input: "~/b", folder: "~/b" },
      ],
    });
    const emptyClear = changeExcludeFolders([], "clear", [], { ...darwinEnv, cwd: "/Users/alice" });
    expect(emptyClear).toEqual({ folders: [], changed: false, items: [] });
  });
});
