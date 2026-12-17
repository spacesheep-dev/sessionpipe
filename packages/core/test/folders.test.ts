// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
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
  it("expands tilde on POSIX and Windows and leaves absolute paths unchanged", () => {
    expect(expandFolder("~", "/Users/alice", "darwin")).toBe("/Users/alice");
    expect(expandFolder("~/work/sub", "/Users/alice", "darwin")).toBe("/Users/alice/work/sub");
    expect(expandFolder("~\\work\\sub", "C:\\Users\\Alice", "win32")).toBe("C:\\Users\\Alice\\work\\sub");
    expect(expandFolder("/opt/app", "/Users/alice", "linux")).toBe("/opt/app");
  });

  it("canonicalizes home-relative paths and respects platform case sensitivity", () => {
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
  it("accepts absolute and ~ paths and rejects empty, relative, and ~user paths", () => {
    for (const ok of ["/", "/abs", "C:\\abs", "C:/abs", "~", "~/a", "~\\a"]) {
      expect(isFolderPathShape(ok), ok).toBe(true);
    }
    for (const bad of ["", "rel", "./rel", "../rel", "~bob", "~bob/dir", "C:rel"]) {
      expect(isFolderPathShape(bad), bad).toBe(false);
    }
  });

  it("flags home and filesystem roots as broad without blocking them", () => {
    expect(isBroadExcludeFolder("/Users/alice", "/Users/alice", "darwin")).toBe(true);
    expect(isBroadExcludeFolder("/Users/ALICE", "/Users/alice", "darwin")).toBe(true);
    expect(isBroadExcludeFolder("/", "/Users/alice", "darwin")).toBe(true);
    expect(isBroadExcludeFolder("/Users/alice/work", "/Users/alice", "darwin")).toBe(false);
    expect(isBroadExcludeFolder("C:\\", "C:\\Users\\Alice", "win32")).toBe(true);
    expect(isBroadExcludeFolder("D:\\", "C:\\Users\\Alice", "win32")).toBe(true);
    expect(isBroadExcludeFolder("C:\\Users\\Alice", "C:\\Users\\Alice", "win32")).toBe(true);
    expect(isBroadExcludeFolder("C:\\Users\\Alice\\work", "C:\\Users\\Alice", "win32")).toBe(false);
  });
});

describe("validateExcludeFolder", () => {
  it("rejects empty, overlong, hidden chars, ~user, and relative paths without cwd", () => {
    expect(validateExcludeFolder("", darwinEnv)).toEqual({ ok: false, error: "folder path cannot be empty" });
    expect(validateExcludeFolder(`/${"a".repeat(MAX_EXCLUDE_FOLDER_LEN)}`, darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("/Users/alice/bad\npath", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("/Users/alice/bad\u200bpath", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("~other/secret", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("~other", darwinEnv).ok).toBe(false);
    expect(validateExcludeFolder("relative/dir", darwinEnv).ok).toBe(false);
  });

  it("resolves relative inputs when cwd is supplied and checks resolved length", () => {
    expect(validateExcludeFolder("./secret", { ...darwinEnv, cwd: "/Users/alice/work" })).toEqual({
      ok: true,
      folder: "~/work/secret",
      expanded: "/Users/alice/work/secret",
    });
    expect(validateExcludeFolder("~/work/../secret", darwinEnv)).toEqual({
      ok: true,
      folder: "~/secret",
      expanded: "/Users/alice/secret",
    });
    const longCwd = `/opt/${"a".repeat(MAX_EXCLUDE_FOLDER_LEN)}`;
    expect(validateExcludeFolder("sub", { ...darwinEnv, cwd: longCwd }).ok).toBe(false);
  });
});

describe("compileSinkFolderFilter and isSessionExcluded", () => {
  it("handles none and invalid configurations by failing closed", () => {
    expect(compileSinkFolderFilter(undefined, darwinEnv)).toEqual({ kind: "none" });
    expect(compileSinkFolderFilter(null, darwinEnv)).toEqual({ kind: "none" });
    expect(compileSinkFolderFilter([], darwinEnv)).toEqual({ kind: "none" });
    expect(isSessionExcluded({ kind: "none" }, undefined)).toEqual({ excluded: false });

    const notArray = compileSinkFolderFilter("~/work", darwinEnv);
    expect(notArray.kind).toBe("invalid");
    expect(isSessionExcluded(notArray, "~/other")).toEqual({ excluded: true, reason: "invalid_config" });

    const tooMany = compileSinkFolderFilter(
      Array.from({ length: MAX_EXCLUDE_FOLDERS + 1 }, (_, i) => `/tmp/d${i}`),
      darwinEnv,
    );
    expect(tooMany.kind).toBe("invalid");

    expect(compileSinkFolderFilter([123], darwinEnv).kind).toBe("invalid");
    expect(compileSinkFolderFilter(["relative/path"], darwinEnv).kind).toBe("invalid");

    const broken = compileSinkFolderFilter(["~/loop"], {
      ...darwinEnv,
      resolveRealPath: () => ({ ok: false, code: "ELOOP" }),
    });
    expect(broken.kind).toBe("invalid");
  });

  it("matches exact/nested, NFC/NFD, case rules, symlinks, and fails closed on unknown or unresolvable cwd", () => {
    const darwinFilter = compileSinkFolderFilter(["~/Secret", "/opt/caf\u00e9"], darwinEnv);
    expect(isSessionExcluded(darwinFilter, undefined)).toEqual({ excluded: true, reason: "unknown_cwd" });
    expect(isSessionExcluded(darwinFilter, "")).toEqual({ excluded: true, reason: "unknown_cwd" });
    expect(isSessionExcluded(darwinFilter, "relative/dir")).toEqual({ excluded: true, reason: "unknown_cwd" });
    expect(isSessionExcluded(darwinFilter, "~/secret/sub")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(darwinFilter, "/Users/alice/SECRET")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(darwinFilter, "/opt/cafe\u0301/app")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(darwinFilter, "~/Secretaries")).toEqual({ excluded: false });

    const linuxFilter = compileSinkFolderFilter(["~/Secret"], linuxEnv);
    expect(isSessionExcluded(linuxFilter, "~/Secret/sub")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(linuxFilter, "~/secret/sub")).toEqual({ excluded: false });

    const winFilter = compileSinkFolderFilter(["C:\\Work.\\Secret"], winEnv);
    expect(isSessionExcluded(winFilter, "c:/work/secret  /sub")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(winFilter, "D:\\Work\\Secret")).toEqual({ excluded: false });

    const symlinkMap: Record<string, string> = {
      "/Users/alice/link": "/private/secret",
      "/Users/alice/other/child": "/private/secret/child",
    };
    const realFilter = compileSinkFolderFilter(["~/link"], {
      ...darwinEnv,
      resolveRealPath: (p) => {
        if (p === "/Users/alice/bad") return { ok: false, code: "EACCES" };
        return { ok: true, path: symlinkMap[p] ?? p };
      },
    });
    expect(isSessionExcluded(realFilter, "/Users/alice/other/child")).toEqual({ excluded: true, reason: "matched" });
    expect(isSessionExcluded(realFilter, "/Users/alice/bad")).toEqual({ excluded: true, reason: "unresolvable_cwd" });
    expect(isSessionExcluded(realFilter, "/Users/alice/public")).toEqual({ excluded: false });
  });
});

describe("changeExcludeFolders", () => {
  it("adds, deduplicates via case/symlinks, flags missing/broad, and enforces limits and file rejection", () => {
    const symlinkMap: Record<string, string> = {
      "/users/alice/alias": "/private/work/secret",
      "/users/alice/real-secret": "/private/work/secret",
    };
    const res = changeExcludeFolders(
      [],
      "add",
      ["./real-secret", "~/alias", "~/REAL-SECRET", "~/missing", "~", "/", "~/file.txt", "~bad", "/Users/alice/loop"],
      {
        ...darwinEnv,
        cwd: "/Users/alice",
        resolveRealPath: (p) =>
          p === "/Users/alice/loop"
            ? { ok: false, code: "ELOOP" }
            : { ok: true, path: symlinkMap[p.toLowerCase()] ?? p },
        statKind: (p) => (p.endsWith("file.txt") ? "file" : p.endsWith("missing") ? "missing" : "dir"),
      },
    );

    expect(res.changed).toBe(true);
    expect(res.folders).toEqual(["~/real-secret", "~/missing", "~", "/"]);
    expect(res.items).toEqual([
      { status: "added", input: "./real-secret", folder: "~/real-secret", missing: false, broad: false },
      { status: "already", input: "~/alias", folder: "~/real-secret" },
      { status: "already", input: "~/REAL-SECRET", folder: "~/real-secret" },
      { status: "added", input: "~/missing", folder: "~/missing", missing: true, broad: false },
      { status: "added", input: "~", folder: "~", missing: false, broad: true },
      { status: "added", input: "/", folder: "/", missing: false, broad: true },
      { status: "rejected", input: "~/file.txt", error: "is a file, not a folder" },
      { status: "rejected", input: "~bad", error: "only ~ and ~/... are supported, not ~user" },
      { status: "rejected", input: "/Users/alice/loop", error: "could not resolve path (ELOOP)" },
    ]);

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
