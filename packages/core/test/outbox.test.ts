// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Cursors, Outbox, processAlive, takeLock, takeNamedLock, writeWhole } from "../src/outbox.js";
import { filterEvent } from "../src/privacy/filter.js";
import type { Event } from "../src/types.js";
import { isUlid, ulid } from "../src/ulid.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-outbox-"));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));
const ev = (seq: number): Event => ({
  protocol: 1,
  id: ulid(),
  type: "session.heartbeat",
  time: new Date().toISOString(),
  tier: 0,
  harness: { name: "codex" },
  session: { id: "s/1", seq },
  privacy: { rulesets: [], pii: false },
  data: {},
});

describe("ulid", () => {
  it("is 26 chars, sorts within a millisecond", () => {
    const a = ulid(1000);
    const b = ulid(1000);
    expect(isUlid(a)).toBe(true);
    expect(b > a).toBe(true);
    expect(ulid(2000) > b).toBe(true);
  });
});

describe("outbox", () => {
  it("seq is persistent and monotonic, recovered from the file when the counter is gone", () => {
    const o = new Outbox(tmp);
    const ref = { harness: "codex", session: "s/1" };
    expect(o.nextSeq(ref)).toBe(0);
    expect(o.nextSeq(ref)).toBe(1);
    o.append(ref, [ev(0), ev(1)]);
    rmSync(path.join(tmp, "outbox/codex/s_1.seq"));
    expect(o.nextSeq(ref)).toBe(2);
  });
  it("reads from an offset, whole lines only, and cursors move independently per sink", () => {
    const o = new Outbox(tmp);
    const ref = { harness: "codex", session: "s/1" };
    o.append(ref, [ev(0), ev(1), ev(2)]);
    const r1 = o.read(ref, 0, 2);
    expect(r1.events.map((e) => e.session.seq)).toEqual([0, 1]);
    const r2 = o.read(ref, r1.offset);
    expect(r2.events.map((e) => e.session.seq)).toEqual([2]);
    const a = new Cursors(tmp, "a");
    const b = new Cursors(tmp, "b");
    a.write({ [a.key(ref)]: r1.offset });
    expect(a.read()[a.key(ref)]).toBe(r1.offset);
    expect(b.read()).toEqual({});
    expect(o.sessions()).toEqual([ref].map((r) => ({ harness: r.harness, session: "s_1" })));
  });
  it("read offsets count bytes, not characters, across batches", () => {
    const o = new Outbox(tmp);
    const ref = { harness: "codex", session: "bytes" };
    const evs = [0, 1, 2].map((seq) => ({ ...ev(seq), data: { text: "é".repeat(100) } }));
    o.append(ref, evs);
    const r1 = o.read(ref, 0, 2);
    expect(r1.events.map((e) => e.session.seq)).toEqual([0, 1]);
    const r2 = o.read(ref, r1.offset, 2);
    expect(r2.events.map((e) => e.session.seq)).toEqual([2]);
    expect(r2.offset).toBe(statSync(o.file(ref)).size);
  });
  it("an event longer than a read chunk is still read whole", () => {
    const o = new Outbox(tmp);
    const ref = { harness: "codex", session: "big" };
    o.append(ref, [ev(0), { ...ev(1), data: { text: "x".repeat(1_500_000) } }, ev(2)]);
    const r1 = o.read(ref, 0, 1);
    expect(r1.events.map((e) => e.session.seq)).toEqual([0]);
    const r2 = o.read(ref, r1.offset, 1);
    expect(r2.events.map((e) => e.session.seq)).toEqual([1]);
    expect(o.read(ref, r2.offset).events.map((e) => e.session.seq)).toEqual([2]);
  });
  it("over a megabyte of lines that parse to nothing never stops a drain", () => {
    const o = new Outbox(tmp);
    const ref = { harness: "codex", session: "junk" };
    mkdirSync(o.dir("codex"), { recursive: true });
    appendFileSync(o.file(ref), `${"not json\n".repeat(150_000)}`);
    o.append(ref, [ev(7)]);
    const r = o.read(ref, 0, 50);
    expect(r.events.map((e) => e.session.seq)).toEqual([7]);
    expect(r.offset).toBe(statSync(o.file(ref)).size);
  });
  it("lock is exclusive and released", () => {
    const ref = { harness: "codex", session: "s" };
    const release = takeLock(tmp, ref);
    expect(release).not.toBeNull();
    expect(takeLock(tmp, ref)).toBeNull();
    release?.();
    expect(takeLock(tmp, ref)).not.toBeNull();
  });
  it("a lock whose worker is gone is taken at once, not after 5 min", () => {
    const ref = { harness: "codex", session: "gone" };
    mkdirSync(path.join(tmp, "locks"), { recursive: true });
    // No process has this pid (above every platform's limit); a lock a dead worker left.
    writeFileSync(path.join(tmp, "locks", "codex-gone.lock"), "2147483647");
    expect(takeLock(tmp, ref)).not.toBeNull();
    // One a live process holds (this one) is still exclusive.
    expect(takeLock(tmp, ref)).toBeNull();
  });
});

describe("outbox: never lose, never duplicate (PROTOCOL.md §6)", () => {
  const ref = { harness: "codex", session: "inv" };
  const key = "codex/inv";

  it("append-only: a later append never rewrites earlier bytes", () => {
    const o = new Outbox(tmp);
    o.append(ref, [ev(0), ev(1)]);
    const before = readFileSync(o.file(ref));
    o.append(ref, [ev(2)]);
    const after = readFileSync(o.file(ref));
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.toString("utf8").endsWith("\n")).toBe(true);
    expect(after.toString("utf8").split("\n").filter(Boolean)).toHaveLength(3);
  });

  it("appending nothing touches nothing", () => {
    const o = new Outbox(tmp);
    o.append(ref, []);
    expect(existsSync(o.file(ref))).toBe(false);
  });

  it("one cursor per sink, each in its own file, none moving another", () => {
    const o = new Outbox(tmp);
    o.append(ref, [ev(0), ev(1), ev(2)]);
    const a = new Cursors(tmp, "https://a.example/v1");
    const b = new Cursors(tmp, "file:/tmp/b.jsonl");
    const r = o.read(ref, 0, 2);
    a.write({ [a.key(ref)]: r.offset });
    expect(a.key(ref)).toBe(key);
    expect(b.read()).toEqual({});
    expect(o.read(ref, b.read()[key] ?? 0).events.map((e) => e.session.seq)).toEqual([0, 1, 2]);
    expect(o.read(ref, a.read()[key] ?? 0).events.map((e) => e.session.seq)).toEqual([2]);
    expect(readdirSync(path.join(tmp, "cursors")).sort()).toEqual(["https___a.example_v1.json"]);
  });

  it("the cursor moves only on a success; a failed delivery re-reads the same events", () => {
    const o = new Outbox(tmp);
    const c = new Cursors(tmp, "sink");
    o.append(ref, [ev(0), ev(1)]);
    // The drain a sink runs: read from the cursor, deliver, move the cursor on a 2xx only.
    const drain = (deliver: (events: Event[]) => boolean) => {
      const cur = c.read();
      const r = o.read(ref, cur[key] ?? 0);
      if (r.events.length && deliver(r.events)) c.write({ ...cur, [key]: r.offset });
      return r.events.map((e) => e.session.seq);
    };
    expect(drain(() => false)).toEqual([0, 1]); // a 5xx, a 429, a timeout
    expect(c.read()).toEqual({});
    expect(drain(() => false)).toEqual([0, 1]);
    expect(drain(() => true)).toEqual([0, 1]);
    expect(c.read()[key]).toBe(statSync(o.file(ref)).size);
    expect(drain(() => true)).toEqual([]);
    o.append(ref, [ev(2)]);
    expect(drain(() => true)).toEqual([2]);
  });

  it("a crash between the append and the cursor move loses nothing: the next worker re-reads", () => {
    const o = new Outbox(tmp);
    o.append(ref, [ev(0), ev(1), ev(2)]);
    const worker1 = new Cursors(tmp, "sink");
    const sent = o.read(ref, worker1.read()[key] ?? 0);
    expect(sent.events).toHaveLength(3);
    // worker1 dies here: delivered, cursor never written.
    const worker2 = new Cursors(tmp, "sink");
    const again = o.read(ref, worker2.read()[key] ?? 0);
    // A duplicate at worst, never a gap: the receiver dedups on seq.
    expect(again.events.map((e) => e.session.seq)).toEqual([0, 1, 2]);
    worker2.write({ [key]: again.offset });
    expect(new Cursors(tmp, "sink").read()[key]).toBe(again.offset);
  });

  it("a cursor file cut off mid-write reads as 'from the start', never past anything", () => {
    const c = new Cursors(tmp, "sink");
    mkdirSync(path.join(tmp, "cursors"), { recursive: true });
    writeFileSync(path.join(tmp, "cursors", "sink.json"), '{"codex/inv": 12');
    expect(c.read()).toEqual({});
  });

  it("the seq counter survives a crash that left it empty or unreadable", () => {
    const o = new Outbox(tmp);
    expect(o.nextSeq(ref)).toBe(0);
    expect(o.nextSeq(ref)).toBe(1);
    o.append(ref, [ev(0), ev(1)]);
    const seqFile = path.join(tmp, "outbox", "codex", "inv.seq");
    writeFileSync(seqFile, ""); // a crash between truncate and write
    expect(o.nextSeq(ref)).toBe(2);
    writeFileSync(seqFile, "abc");
    expect(o.nextSeq(ref)).toBe(2);
    expect(o.nextSeq(ref)).toBe(3);
  });

  it("recovering the seq skips lines without one and starts at 0 when none parses", () => {
    const o = new Outbox(tmp);
    mkdirSync(o.dir("codex"), { recursive: true });
    writeFileSync(
      o.file(ref),
      `${JSON.stringify(ev(4))}\n{"no":"session"}\n{"session":null}\n{"session":{}}\nnull\nnot json\n`,
    );
    expect(o.nextSeq(ref)).toBe(5);
    const junk = { harness: "codex", session: "junk-only" };
    writeFileSync(o.file(junk), "{}\nnot json\n");
    expect(o.nextSeq(junk)).toBe(0);
  });

  // A session's last seq is at its outbox's end, and only the end is read for it. Read
  // whole, a long session's outbox cannot be made a string at all (1.9 GB, 2026-11-20):
  // with its counter lost, every job of that session spent its worker's whole life and
  // 1.7 GB finding that out, under the session's lock.
  describe("the last seq, read from the outbox's end", () => {
    const lose = (o: Outbox) => writeFileSync(path.join(o.dir("codex"), "inv.seq"), "");
    const fresh = (): Outbox => {
      const o = new Outbox(tmp);
      mkdirSync(o.dir("codex"), { recursive: true });
      return o;
    };
    /** An event whose line is `bytes` long or more. */
    const long = (seq: number, bytes: number): string =>
      JSON.stringify({ ...ev(seq), data: { text: "x".repeat(bytes) } });

    it("an outbox that holds nothing, or was never written, starts at 0", () => {
      const o = fresh();
      expect(o.nextSeq(ref)).toBe(0);
      writeFileSync(o.file(ref), "");
      lose(o);
      expect(o.nextSeq(ref)).toBe(0);
    });

    it("one line with no newline at all; a last line cut short; lines that say no seq, for longer than is read at once", () => {
      const o = fresh();
      writeFileSync(o.file(ref), JSON.stringify(ev(7)));
      expect(o.nextSeq(ref)).toBe(8);
      // The line after it was cut by a full disk: the one before is the last event.
      writeFileSync(
        o.file(ref),
        `${JSON.stringify(ev(7))}\n${JSON.stringify(ev(9))}\n${JSON.stringify(ev(10)).slice(0, 40)}`,
      );
      lose(o);
      expect(o.nextSeq(ref)).toBe(10);
      // Only a cut line: nothing to go by.
      writeFileSync(o.file(ref), JSON.stringify(ev(3)).slice(0, 40));
      lose(o);
      expect(o.nextSeq(ref)).toBe(0);
      // 300 KB of lines without a seq after the last event.
      writeFileSync(
        o.file(ref),
        `${JSON.stringify(ev(20))}\n${`${JSON.stringify({ note: "y".repeat(990) })}\n`.repeat(300)}`,
      );
      lose(o);
      expect(o.nextSeq(ref)).toBe(21);
    });

    it("a last line longer than is read at once, and one that starts the file", () => {
      const o = fresh();
      writeFileSync(o.file(ref), `${JSON.stringify(ev(1))}\n${long(2, 200_000)}\n`);
      expect(o.nextSeq(ref)).toBe(3);
      writeFileSync(o.file(ref), `${long(5, 200_000)}\n\n`);
      lose(o);
      expect(o.nextSeq(ref)).toBe(6);
      // A newline exactly where one read ends and the next begins: the last 64 KiB of the
      // file are that newline, a line that says no seq, and the newline that ends it.
      writeFileSync(o.file(ref), `${JSON.stringify(ev(30))}\n${"z".repeat(64 * 1024 - 2)}\n`);
      lose(o);
      expect(o.nextSeq(ref)).toBe(31);
    });

    // A hole of 600 MB, then one event: more than a string can hold, and none of it read.
    // (Windows fills the hole with real zeros, which takes it a while: left to the others.)
    it.runIf(process.platform !== "win32")("an outbox bigger than a string can be is no slower", () => {
      const o = fresh();
      const fd = openSync(o.file(ref), "w");
      ftruncateSync(fd, 600 * 1024 * 1024);
      closeSync(fd);
      appendFileSync(o.file(ref), `\n${JSON.stringify(ev(41))}\n`);
      const t0 = Date.now();
      expect(o.nextSeq(ref)).toBe(42);
      expect(Date.now() - t0).toBeLessThan(2000);
    });

    // Nothing longer than an outbox line can be is held: of a longer line only the start is
    // read, where an event says its session, and so its seq.
    it("a run of nothing megabytes long at the end, and a line longer than any is written with", () => {
      const o = fresh();
      // A crash left 20 MB of nothing, with no newline, after the last event.
      writeFileSync(o.file(ref), `${JSON.stringify(ev(60))}\n`);
      appendFileSync(o.file(ref), Buffer.alloc(20 * 1024 * 1024));
      expect(o.nextSeq(ref)).toBe(61);
      // An event an older sessionpipe wrote whole, 9 MB of it: its seq is in its first bytes.
      writeFileSync(o.file(ref), `${JSON.stringify(ev(70))}\n${long(71, 9 * 1024 * 1024)}\n`);
      lose(o);
      expect(o.nextSeq(ref)).toBe(72);
      // 9 MB that is no event, and 9 MB whose session says no seq: the event before them.
      writeFileSync(o.file(ref), `${JSON.stringify(ev(80))}\n${"j".repeat(9 * 1024 * 1024)}\n`);
      appendFileSync(o.file(ref), `{"session":{"id":"s/1"},"data":{"text":"${"k".repeat(9 * 1024 * 1024)}"}}\n`);
      lose(o);
      expect(o.nextSeq(ref)).toBe(81);
    });

    it("the counter is written beside its file and moved into place: never left empty, nothing left beside", () => {
      const o = fresh();
      expect(o.nextSeq(ref)).toBe(0);
      o.append(ref, [ev(0)]);
      expect(o.nextSeq(ref)).toBe(1);
      expect(readFileSync(path.join(o.dir("codex"), "inv.seq"), "utf8")).toBe("2");
      expect(readdirSync(o.dir("codex")).sort()).toEqual(["inv.jsonl", "inv.seq"]);
      const f = path.join(tmp, "whole.txt");
      writeWhole(f, "one");
      writeWhole(f, "two");
      expect(readFileSync(f, "utf8")).toBe("two");
      expect(readdirSync(tmp).filter((n) => n.startsWith("whole"))).toEqual(["whole.txt"]);
    });
  });

  it("a truncated trailing line is left for the next read; a corrupt whole line is skipped", () => {
    const o = new Outbox(tmp);
    o.append(ref, [ev(0)]);
    appendFileSync(o.file(ref), "corrupt but complete\n\n");
    const afterCorrupt = statSync(o.file(ref)).size;
    const half = JSON.stringify(ev(1)).slice(0, 40);
    appendFileSync(o.file(ref), half);
    const r1 = o.read(ref, 0);
    expect(r1.events.map((e) => e.session.seq)).toEqual([0]);
    expect(r1.offset).toBe(afterCorrupt);
    expect(o.read(ref, r1.offset)).toEqual({ events: [], offset: afterCorrupt });
    appendFileSync(o.file(ref), `${JSON.stringify(ev(1)).slice(40)}\n`);
    const r2 = o.read(ref, r1.offset);
    expect(r2.events.map((e) => e.session.seq)).toEqual([1]);
    expect(r2.offset).toBe(statSync(o.file(ref)).size);
  });

  it("an append after one that was cut short starts on a line of its own, so only the cut event is lost", () => {
    const o = new Outbox(tmp);
    o.append(ref, [ev(0)]);
    const cut = JSON.stringify(ev(1)).slice(0, 40);
    appendFileSync(o.file(ref), cut);
    o.append(ref, [ev(2), ev(3)]);
    o.append(ref, [ev(4)]);
    const lines = readFileSync(o.file(ref), "utf8").split("\n");
    expect(lines[1]).toBe(cut);
    expect(lines.map((l) => l.length > 0)).toEqual([true, true, true, true, true, false]);
    const r = o.read(ref, 0);
    expect(r.events.map((e) => e.session.seq)).toEqual([0, 2, 3, 4]);
    expect(r.offset).toBe(statSync(o.file(ref)).size);
    // A file that is there and empty, like one that ends a line, gets no blank line.
    const empty = { harness: "codex", session: "empty" };
    writeFileSync(o.file(empty), "");
    o.append(empty, [ev(0)]);
    o.append(empty, [ev(1)]);
    expect(
      readFileSync(o.file(empty), "utf8")
        .split("\n")
        .map((l) => l.length > 0),
    ).toEqual([true, true, false]);
  });

  it("a torn append cut inside a character, with the next append glued on, moves the offset to the line's end, not past it", () => {
    const o = new Outbox(tmp);
    o.append(ref, [ev(0)]);
    const torn = Buffer.from(JSON.stringify({ ...ev(1), data: { text: "café" } }), "utf8");
    appendFileSync(o.file(ref), torn.subarray(0, torn.indexOf(Buffer.from("é")) + 1));
    // Glued on as a writer did before `append` looked at the file's end: such files are
    // still on disks, and a reader has to get through them.
    appendFileSync(o.file(ref), `${JSON.stringify(ev(2))}\n${JSON.stringify(ev(3))}\n`);
    const r1 = o.read(ref, 0);
    expect(r1.events.map((e) => e.session.seq)).toEqual([0, 3]);
    expect(r1.offset).toBe(statSync(o.file(ref)).size);
    o.append(ref, [ev(4)]);
    const r2 = o.read(ref, r1.offset);
    expect(r2.events.map((e) => e.session.seq)).toEqual([4]);
    expect(r2.offset).toBe(statSync(o.file(ref)).size);
    // The same in batches: the batch that ends after the torn line leaves the next one whole.
    const b1 = o.read(ref, 0, 2);
    expect(b1.events.map((e) => e.session.seq)).toEqual([0, 3]);
    expect(o.read(ref, b1.offset, 2).events.map((e) => e.session.seq)).toEqual([4]);
  });

  it("a read from past the end, or of a session with no file, returns the offset it was given", () => {
    const o = new Outbox(tmp);
    expect(o.read({ harness: "codex", session: "none" }, 7)).toEqual({ events: [], offset: 7 });
    o.append(ref, [ev(0)]);
    const size = statSync(o.file(ref)).size;
    expect(o.read(ref, size)).toEqual({ events: [], offset: size });
    expect(o.read(ref, size + 100)).toEqual({ events: [], offset: size + 100 });
  });

  it("a line longer than the largest read chunk stops the read before it, without hanging", () => {
    const o = new Outbox(tmp);
    o.append(ref, [ev(0)]);
    const first = statSync(o.file(ref)).size;
    appendFileSync(o.file(ref), `${"x".repeat(9 * 1024 * 1024)}\n`);
    o.append(ref, [ev(1)]);
    const r = o.read(ref, 0);
    expect(r.events.map((e) => e.session.seq)).toEqual([0]);
    expect(r.offset).toBe(first);
  });

  // Issue #200: so no one event can be such a line, a paste of megabytes or a Write of a
  // big file is appended with its text cut the way every sink is sent it anyway.
  it("an event too long for a line goes with its text cut as the filter cuts it, and reads back", () => {
    const o = new Outbox(tmp);
    // Three bytes of UTF-8 to each UTF-16 unit, the most there can be: 12 MiB a field.
    const text = "€".repeat(4 * 1024 * 1024);
    const at = "2026-11-19T00:00:00.000Z";
    const events: Event[] = [
      {
        ...ev(0),
        type: "tool.ended",
        tier: 3,
        data: { tool: "Write", ok: false, input: { file_path: "/a", content: text }, output: text, error: text },
      },
      { ...ev(1), type: "turn.transcript", tier: 3, data: { turn: 0, user: text, assistant: text, at } },
      { ...ev(2), type: "turn.progress", tier: 3, data: { turn: 1, user: "hi", assistant: text, at } },
      ev(3),
    ];
    o.append(ref, events);
    const file = readFileSync(o.file(ref));
    const lines: Buffer[] = [];
    for (let i = 0, nl = file.indexOf(0x0a); nl >= 0; i = nl + 1, nl = file.indexOf(0x0a, i))
      lines.push(file.subarray(i, nl));
    expect(lines).toHaveLength(4);
    for (const l of lines) expect(l.length).toBeLessThan(1024 * 1024);
    // An event that fits is written as it always was.
    expect(lines[3]?.toString()).toBe(JSON.stringify(events[3]));
    const back = o.read(ref, 0).events;
    expect(back.map((e) => e.session.seq)).toEqual([0, 1, 2, 3]);
    // Every sink is sent what the whole event would have given it...
    const sent = (e: Event | undefined) => filterEvent(e as Event, 3, false) as Event;
    const errorless = (e: Event) => ({ ...e, data: { ...e.data, error: undefined } });
    expect(errorless(sent(back[0]))).toEqual(errorless(sent(events[0])));
    for (const i of [1, 2, 3]) expect(sent(back[i])).toEqual(sent(events[i]));
    expect(sent(back[2])?.data.assistant).toBe(`…${text.slice(-19_999)}`);
    // ...and a field the filter leaves whole, which no adapter makes this long, is cut too.
    expect(back[0]?.data.error).toBe(`${text.slice(0, 64 * 1024)}…`);
  }, 60_000);

  it("sessions(): none without an outbox, a stray file in it is skipped, newest first", () => {
    const o = new Outbox(tmp);
    expect(o.sessions()).toEqual([]);
    expect(o.sessionsStrict()).toEqual([]);
    const older = { harness: "codex", session: "older" };
    const newer = { harness: "claude-code", session: "newer" };
    o.append(older, [ev(0)]);
    o.append(newer, [ev(0)]);
    writeFileSync(path.join(tmp, "outbox", "stray.txt"), "");
    const t = Date.now() / 1000;
    utimesSync(o.file(older), t - 100, t - 100);
    utimesSync(o.file(newer), t, t);
    expect(o.sessions()).toEqual([newer, older]);
    expect(o.sessionsStrict()).toEqual([newer, older]);
  });

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "sessionsStrict() throws on unreadable directories and read() propagates non-ENOENT errors",
    () => {
      const o = new Outbox(tmp);
      const s = { harness: "codex", session: "locked" };
      o.append(s, [ev(0)]);
      const harnessDir = o.dir("codex");
      const outboxFile = o.file(s);

      chmodSync(outboxFile, 0o000);
      try {
        expect(() => o.read(s, 0)).toThrow(/EACCES/);
      } finally {
        chmodSync(outboxFile, 0o600);
      }

      chmodSync(harnessDir, 0o000);
      try {
        expect(() => o.sessionsStrict()).toThrow(/EACCES/);
      } finally {
        chmodSync(harnessDir, 0o700);
      }

      const outboxRoot = path.join(tmp, "outbox");
      chmodSync(outboxRoot, 0o000);
      try {
        expect(() => o.sessionsStrict()).toThrow(/EACCES/);
      } finally {
        chmodSync(outboxRoot, 0o700);
      }

      const danglingHarness = path.join(outboxRoot, "dangling-dir");
      const danglingSession = path.join(harnessDir, "dangling.jsonl");
      symlinkSync(path.join(tmp, "does-not-exist"), danglingHarness);
      symlinkSync(path.join(tmp, "does-not-exist-file"), danglingSession);
      expect(o.sessionsStrict()).toEqual([s]);
      rmSync(danglingHarness);
      rmSync(danglingSession);

      const loopA = path.join(outboxRoot, "loop-a");
      const loopB = path.join(outboxRoot, "loop-b");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      expect(() => o.sessionsStrict()).toThrow(/ELOOP/);
      rmSync(loopA);
      rmSync(loopB);

      const fileLoopA = path.join(harnessDir, "loop-a.jsonl");
      const fileLoopB = path.join(harnessDir, "loop-b.jsonl");
      symlinkSync(fileLoopB, fileLoopA);
      symlinkSync(fileLoopA, fileLoopB);
      expect(() => o.sessionsStrict()).toThrow(/ELOOP/);
    },
  );

  it("prune: files older than the window go, their counters stay, the rest stay", () => {
    const o = new Outbox(tmp);
    const old = { harness: "codex", session: "old" };
    const live = { harness: "codex", session: "live" };
    for (const r of [old, live]) {
      o.nextSeq(r);
      o.append(r, [ev(0)]);
    }
    const t = Date.now() / 1000 - 40 * 86_400;
    utimesSync(o.file(old), t, t);
    expect(o.prune(30)).toBe(1);
    expect(existsSync(o.file(old))).toBe(false);
    expect(existsSync(path.join(tmp, "outbox", "codex", "old.seq"))).toBe(true);
    expect(existsSync(o.file(live))).toBe(true);
    expect(existsSync(path.join(tmp, "outbox", "codex", "live.seq"))).toBe(true);
    expect(o.prune(30)).toBe(0);
    expect(o.prune(0, Date.now() + 1000)).toBe(1);
  });

  it("prune: a session resumed after the window counts on, and every sink reads its new file from the start", () => {
    const o = new Outbox(tmp);
    const old = { harness: "codex", session: "old" };
    const live = { harness: "codex", session: "live" };
    for (const r of [old, live]) for (let i = 0; i < 3; i++) o.append(r, [ev(o.nextSeq(r))]);
    const end = (r: typeof old) => o.read(r, 0).offset;
    const a = new Cursors(tmp, "a");
    const b = new Cursors(tmp, "b");
    const other = new Cursors(tmp, "other");
    a.write({ [a.key(old)]: end(old), [a.key(live)]: end(live) });
    b.write({ [b.key(old)]: end(old) });
    other.write({ [other.key(live)]: end(live) });
    const t = Math.floor(Date.now() / 1000) - 40 * 86_400;
    utimesSync(o.file(old), t, t);
    utimesSync(path.join(tmp, "cursors", "other.json"), t, t);
    expect(o.prune(30)).toBe(1);
    expect(a.read()).toEqual({ [a.key(live)]: end(live) });
    expect(b.read()).toEqual({});
    expect(statSync(path.join(tmp, "cursors", "other.json")).mtimeMs).toBe(t * 1000);
    // The session comes back (a resume keeps its id): seq 3, not 0, and a sink reads it.
    o.append(old, [ev(o.nextSeq(old))]);
    const back = o.read(old, b.read()[b.key(old)] ?? 0).events;
    expect(back.map((e) => e.session.seq)).toEqual([3]);
  });

  it("prune: while a drain holds the flush lock nothing goes, so a session resumed meanwhile is read on from its cursor", () => {
    const o = new Outbox(tmp);
    const old = { harness: "codex", session: "old" };
    o.append(old, [ev(o.nextSeq(old))]);
    const a = new Cursors(tmp, "a");
    a.write({ [a.key(old)]: o.read(old, 0).offset, "codex/forgotten": 99 });
    const t = Date.now() / 1000 - 40 * 86_400;
    utimesSync(o.file(old), t, t);
    const drain = takeNamedLock(tmp, "flush");
    expect(o.prune(30)).toBe(0);
    expect(existsSync(o.file(old))).toBe(true);
    expect(Object.keys(a.read())).toEqual([a.key(old), "codex/forgotten"]);
    o.append(old, [ev(o.nextSeq(old))]);
    drain?.();
    // A later prune: the resumed file is fresh, and only the key with no file goes.
    expect(o.prune(30)).toBe(0);
    expect(Object.keys(a.read())).toEqual([a.key(old)]);
    expect(o.read(old, a.read()[a.key(old)] ?? 0).events.map((e) => e.session.seq)).toEqual([1]);
    expect(existsSync(path.join(tmp, "locks", "flush.lock"))).toBe(false);
  });

  it("prune: a cursor file it can't write keeps the aged file, and an unreadable outbox doesn't throw", () => {
    const o = new Outbox(tmp);
    const old = { harness: "codex", session: "old" };
    o.append(old, [ev(o.nextSeq(old))]);
    const a = new Cursors(tmp, "a");
    a.write({ [a.key(old)]: o.read(old, 0).offset });
    const t = Date.now() / 1000 - 40 * 86_400;
    utimesSync(o.file(old), t, t);
    // The cursor write's temp file can't be made: a directory sits where it goes.
    mkdirSync(path.join(tmp, "cursors", `a.json.${process.pid}.tmp`));
    expect(o.prune(30)).toBe(0);
    expect(existsSync(o.file(old))).toBe(true);
    expect(existsSync(path.join(tmp, "locks", "flush.lock"))).toBe(false);
    // A file listed and then gone before its age is read (another prune, by hand).
    vi.spyOn(o, "sessions").mockReturnValueOnce([{ harness: "codex", session: "gone" }]);
    expect(o.prune(30)).toBe(0);
    rmSync(path.join(tmp, "outbox"), { recursive: true });
    writeFileSync(path.join(tmp, "outbox"), "");
    expect(o.prune(30)).toBe(0);
    expect(existsSync(path.join(tmp, "locks", "flush.lock"))).toBe(false);
  });

  it("prune: a file a hook appends to while its keys go stays, and is read again from the start", () => {
    const o = new Outbox(tmp);
    const old = { harness: "codex", session: "old" };
    o.append(old, [ev(o.nextSeq(old))]);
    const a = new Cursors(tmp, "a");
    a.write({ [a.key(old)]: o.read(old, 0).offset });
    const t = Date.now() / 1000 - 40 * 86_400;
    utimesSync(o.file(old), t, t);
    const write = Cursors.prototype.write;
    const spy = vi.spyOn(Cursors.prototype, "write").mockImplementation(function (this: Cursors, c) {
      write.call(this, c);
      o.append(old, [ev(o.nextSeq(old))]);
    });
    expect(o.prune(30)).toBe(0);
    spy.mockRestore();
    expect(a.read()).toEqual({});
    expect(o.read(old, 0).events.map((e) => e.session.seq)).toEqual([0, 1]);
  });

  it("prune: an aged file goes once the flush lock is free, with every sink's key into it", () => {
    const o = new Outbox(tmp);
    const old = { harness: "codex", session: "old" };
    o.append(old, [ev(o.nextSeq(old))]);
    const a = new Cursors(tmp, "a");
    a.write({ [a.key(old)]: o.read(old, 0).offset, "codex/forgotten": 99 });
    const t = Date.now() / 1000 - 40 * 86_400;
    utimesSync(o.file(old), t, t);
    const drain = takeNamedLock(tmp, "flush");
    expect(o.prune(30)).toBe(0);
    drain?.();
    expect(o.prune(30)).toBe(1);
    expect(existsSync(o.file(old))).toBe(false);
    expect(a.read()).toEqual({});
    expect(existsSync(path.join(tmp, "locks", "flush.lock"))).toBe(false);
  });

  it("delete removes the file and the counter, and is quiet when they are gone", () => {
    const o = new Outbox(tmp);
    o.nextSeq(ref);
    o.append(ref, [ev(0)]);
    o.delete(ref);
    expect(existsSync(o.file(ref))).toBe(false);
    expect(existsSync(path.join(tmp, "outbox", "codex", "inv.seq"))).toBe(false);
    expect(() => o.delete(ref)).not.toThrow();
  });

  it("two processes appending to one session file never tear a line", async () => {
    const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
    expect(existsSync(dist), "build core before the tests").toBe(true);
    mkdirSync(tmp, { recursive: true });
    const script = path.join(tmp, "writer.mjs");
    writeFileSync(
      script,
      [
        "const { Outbox } = await import(process.argv[2]);",
        "const [root, tag, count] = process.argv.slice(3);",
        "const o = new Outbox(root);",
        "for (let i = 0; i < Number(count); i++)",
        "  o.append({ harness: 'codex', session: 'shared' }, [{ protocol: 1, id: tag + i, type: 'session.heartbeat',",
        "    time: 't', tier: 0, harness: { name: 'codex' }, session: { id: 'shared', seq: i },",
        "    privacy: { rulesets: [], pii: false }, data: { tag, i, pad: 'x'.repeat(3000) } }]);",
      ].join("\n"),
    );
    const run = (tag: string) =>
      new Promise<number>((resolve) => {
        const p = spawn(process.execPath, [script, pathToFileURL(dist).href, tmp, tag, "300"], { stdio: "ignore" });
        p.on("close", (code) => resolve(code ?? -1));
      });
    expect(await Promise.all([run("a"), run("b")])).toEqual([0, 0]);
    const shared = { harness: "codex", session: "shared" };
    const o = new Outbox(tmp);
    // Neither writer holds the session lock here (every real one does), so one can see the
    // other's line while it is being written, take it for a cut one and start its own with a
    // newline. That leaves a blank line, which a reader skips (OUTBOX.md §3); no line is torn
    // and none is lost.
    const raw = readFileSync(o.file(shared), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    const lines = raw.split("\n").filter(Boolean);
    expect(lines).toHaveLength(600);
    const seen: Record<string, number[]> = { a: [], b: [] };
    for (const l of lines) {
      const j = JSON.parse(l) as Event & { data: { tag: "a" | "b"; i: number; pad: string } };
      expect(j.data.pad).toHaveLength(3000);
      seen[j.data.tag]?.push(j.data.i);
    }
    const want = Array.from({ length: 300 }, (_, i) => i);
    expect(seen.a).toEqual(want);
    expect(seen.b).toEqual(want);
    const all = o.read(shared, 0, 10_000);
    expect(all.events).toHaveLength(600);
    expect(all.offset).toBe(statSync(o.file(shared)).size);
  }, 30_000);
});

describe("locks", () => {
  it("a lock that cannot be written (something else sits at its path) is not taken", () => {
    mkdirSync(path.join(tmp, "locks", "busy.lock"), { recursive: true });
    expect(takeNamedLock(tmp, "busy")).toBeNull();
  });
  it("a lock older than the stale window is taken over, a fresh one is not", () => {
    mkdirSync(path.join(tmp, "locks"), { recursive: true });
    const f = path.join(tmp, "locks", "aged.lock");
    writeFileSync(f, String(process.pid));
    expect(takeNamedLock(tmp, "aged", 60_000)).toBeNull();
    const t = Date.now() / 1000 - 120;
    utimesSync(f, t, t);
    const release = takeNamedLock(tmp, "aged", 60_000);
    expect(release).not.toBeNull();
    expect(readFileSync(f, "utf8")).toMatch(new RegExp(`^${process.pid} [0-9a-f]{16}$`));
    release?.();
    expect(existsSync(f)).toBe(false);
    expect(() => release?.()).not.toThrow();
  });
  it("processAlive: a pid that cannot be read counts as running; this process is; a stale one is not", () => {
    expect(processAlive(0)).toBe(true);
    expect(processAlive(-5)).toBe(true);
    expect(processAlive(1.5)).toBe(true);
    expect(processAlive(Number.NaN)).toBe(true);
    expect(processAlive(process.pid)).toBe(true);
    if (process.platform !== "win32") expect(processAlive(1)).toBe(true); // init: alive, and not ours to signal
    expect(processAlive(2147483647)).toBe(false);
  });
});
