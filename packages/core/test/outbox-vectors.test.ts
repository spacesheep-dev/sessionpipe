// SPDX-License-Identifier: Apache-2.0
// spec/OUTBOX.md §3, as vectors (conformance/outbox/read.json): what a reader returns for a
// session file's exact bytes; and §2 (conformance/outbox/append.json): what an append
// writes for an event too long to be one line. A second implementation (RFC 0002) runs the
// same files.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Outbox } from "../src/outbox.js";
import type { Event } from "../src/types.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const vectors = JSON.parse(readFileSync(path.join(root, "conformance/outbox/read.json"), "utf8")) as {
  cases: {
    name: string;
    file: string;
    maxEvents: number;
    reads: { from: number; events: unknown[]; offset: number; maxEvents?: number }[];
  }[];
};

describe("outbox read vectors (OUTBOX.md §3)", () => {
  for (const c of vectors.cases) {
    it(c.name, () => {
      const state = mkdtempSync(path.join(os.tmpdir(), "sp-outbox-vec-"));
      const outbox = new Outbox(state);
      const ref = { harness: "codex", session: "s1" };
      mkdirSync(path.dirname(outbox.file(ref)), { recursive: true });
      writeFileSync(outbox.file(ref), c.file);
      for (const r of c.reads) {
        const got = outbox.read(ref, r.from, r.maxEvents ?? c.maxEvents);
        expect(got.events, `${c.name}: events from ${r.from}`).toEqual(r.events);
        expect(got.offset, `${c.name}: offset from ${r.from}`).toBe(r.offset);
      }
    });
  }
});

const appends = JSON.parse(readFileSync(path.join(root, "conformance/outbox/append.json"), "utf8")) as {
  cases: {
    name: string;
    type: string;
    data: Record<string, unknown>;
    expect: Record<string, { length: number; starts: string; ends: string }>;
    whole: string[];
  }[];
};

/** A value of a case's `data`, its `{ repeat, times }` recipes made into strings. */
function made(v: unknown): unknown {
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if (typeof o.repeat === "string" && typeof o.times === "number") return o.repeat.repeat(o.times);
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, made(x)]));
}

describe("outbox append vectors (OUTBOX.md §2, a line a reader can read)", () => {
  for (const c of appends.cases) {
    it(c.name, () => {
      const outbox = new Outbox(mkdtempSync(path.join(os.tmpdir(), "sp-outbox-vec-")));
      const ref = { harness: "codex", session: "s1" };
      const data = made(c.data) as Record<string, unknown>;
      const event = {
        protocol: 1,
        id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        type: c.type,
        time: "2026-09-28T00:00:00.000Z",
        tier: 3,
        harness: { name: "codex" },
        session: { id: "s1", seq: 0 },
        privacy: { rulesets: ["secrets@1"], pii: false },
        data,
      } as unknown as Event;
      outbox.append(ref, [event]);
      const line = readFileSync(outbox.file(ref), "utf8");
      expect(line.endsWith("\n")).toBe(true);
      expect(line.length - 1).toBeLessThanOrEqual(2_796_202);
      const written = (JSON.parse(line) as Event).data as Record<string, unknown>;
      for (const [key, want] of Object.entries(c.expect)) {
        const got = written[key] as string;
        expect(typeof got, key).toBe("string");
        expect([got.length, got.charAt(0), got.charAt(got.length - 1)], key).toEqual([
          want.length,
          want.starts,
          want.ends,
        ]);
      }
      for (const key of c.whole) expect(written[key], key).toEqual(data[key]);
      const back = outbox.read(ref, 0);
      expect(back.events).toHaveLength(1);
      expect(back.offset).toBe(Buffer.byteLength(line));
    });
  }
});

describe("outbox readHead and completeOffset", () => {
  const sampleEvent = (seq: number, extra = ""): Event =>
    ({
      protocol: 1,
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      type: "session.started",
      time: "2026-09-28T00:00:00.000Z",
      tier: 0,
      harness: { name: "codex" },
      session: { id: "s1", seq, cwd: "~/work" },
      privacy: { rulesets: [], pii: false },
      data: extra ? { text: extra } : {},
    }) as unknown as Event;

  it("readHead reads opener with 8 KiB chunk growth, skips blank/corrupt lines, handles ENOENT/empty/oversized, and rethrows I/O errors", () => {
    const outbox = new Outbox(mkdtempSync(path.join(os.tmpdir(), "sp-outbox-head-")));
    const ref = { harness: "codex", session: "s1" };

    expect(outbox.readHead(ref)).toEqual([]);

    mkdirSync(outbox.dir("codex"), { recursive: true });
    writeFileSync(outbox.file(ref), "");
    expect(outbox.readHead(ref)).toEqual([]);

    writeFileSync(
      outbox.file(ref),
      `\n   \nnot-json\n${JSON.stringify(sampleEvent(0))}\n${JSON.stringify(sampleEvent(1))}\n`,
    );
    expect(outbox.readHead(ref).map((e) => e.session.seq)).toEqual([0]);
    expect(outbox.readHead(ref, 2).map((e) => e.session.seq)).toEqual([0, 1]);

    const bigRef = { harness: "codex", session: "big" };
    writeFileSync(outbox.file(bigRef), `${JSON.stringify(sampleEvent(3, "x".repeat(20_000)))}\n`);
    expect(outbox.readHead(bigRef).map((e) => e.session.seq)).toEqual([3]);

    const partialRef = { harness: "codex", session: "partial" };
    writeFileSync(outbox.file(partialRef), JSON.stringify(sampleEvent(4)));
    expect(outbox.readHead(partialRef)).toEqual([]);

    const hugeRef = { harness: "codex", session: "huge" };
    writeFileSync(outbox.file(hugeRef), `${"x".repeat(9 * 1024 * 1024)}\n`);
    expect(outbox.readHead(hugeRef)).toEqual([]);

    const dirRef = { harness: "codex", session: "dir" };
    mkdirSync(outbox.file(dirRef), { recursive: true });
    expect(() => outbox.readHead(dirRef)).toThrow();

    writeFileSync(outbox.dir("notdir"), "file");
    expect(() => outbox.readHead({ harness: "notdir", session: "x" })).toThrow();
    expect(outbox.read({ harness: "notdir", session: "x" }, 0)).toEqual({ events: [], offset: 0 });
  });

  it("read respects maxOffset snapshot bounds", () => {
    const outbox = new Outbox(mkdtempSync(path.join(os.tmpdir(), "sp-outbox-bound-")));
    const ref = { harness: "codex", session: "bounded" };
    const l0 = `${JSON.stringify(sampleEvent(0))}\n`;
    const l1 = `${JSON.stringify(sampleEvent(1))}\n`;
    const l2 = `${JSON.stringify(sampleEvent(2))}\n`;
    mkdirSync(outbox.dir("codex"), { recursive: true });
    writeFileSync(outbox.file(ref), l0 + l1 + l2);
    const b0 = Buffer.byteLength(l0);
    const b1 = b0 + Buffer.byteLength(l1);
    const b2 = b1 + Buffer.byteLength(l2);

    const exact = outbox.read(ref, 0, 500, b1);
    expect(exact.events.map((e) => e.session.seq)).toEqual([0, 1]);
    expect(exact.offset).toBe(b1);

    const midLine = outbox.read(ref, 0, 500, b0 + 10);
    expect(midLine.events.map((e) => e.session.seq)).toEqual([0]);
    expect(midLine.offset).toBe(b0);

    expect(outbox.read(ref, b1, 500, b1)).toEqual({ events: [], offset: b1 });
    expect(outbox.read(ref, 0, 500, b2 + 100).events.map((e) => e.session.seq)).toEqual([0, 1, 2]);
  });

  it("completeOffset handles O(1) newline tail, partial writes, multi-chunk scans, ENOENT, and I/O errors", () => {
    const outbox = new Outbox(mkdtempSync(path.join(os.tmpdir(), "sp-outbox-complete-")));
    const ref = { harness: "codex", session: "s1" };

    expect(outbox.completeOffset(ref, 0)).toBe(0);
    expect(outbox.completeOffset(ref, 12)).toBe(12);

    mkdirSync(outbox.dir("codex"), { recursive: true });
    writeFileSync(outbox.file(ref), "");
    expect(outbox.completeOffset(ref, 0)).toBe(0);

    writeFileSync(outbox.file(ref), "line1\nline2\n");
    expect(outbox.completeOffset(ref, 0)).toBe(12);
    expect(outbox.completeOffset(ref, 12)).toBe(12);
    expect(outbox.completeOffset(ref, 20)).toBe(20);

    writeFileSync(outbox.file(ref), "line1\npartial");
    expect(outbox.completeOffset(ref, 0)).toBe(6);
    expect(outbox.completeOffset(ref, 6)).toBe(6);
    expect(outbox.completeOffset(ref, 12)).toBe(12);

    const longRef = { harness: "codex", session: "long" };
    writeFileSync(outbox.file(longRef), `first\n${"a".repeat(70_000)}`);
    expect(outbox.completeOffset(longRef, 0)).toBe(6);
    expect(outbox.completeOffset(longRef, 6)).toBe(6);

    const dirRef = { harness: "codex", session: "dir" };
    mkdirSync(outbox.file(dirRef), { recursive: true });
    expect(() => outbox.completeOffset(dirRef, 0)).toThrow();

    writeFileSync(outbox.dir("notdir"), "file");
    expect(() => outbox.completeOffset({ harness: "notdir", session: "x" }, 0)).toThrow();
  });
});
