// SPDX-License-Identifier: Apache-2.0
// The notices step's own corners (control/notices.ts): the 25-hour dedup store, the acks that
// wait for their receiver, and §14.7 steps 1 to 6 in order. The scenario files drive the same
// function through the engine (trigger-engine-fixtures.test.ts); the daemon's poll, live.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ControlNotice, NOTICE_SEEN_MS, type TriggerRule } from "@sessionpipe/core";
import { afterAll, describe, expect, it } from "vitest";
import {
  NOTICE_ACK_MAX,
  NOTICE_SEEN_MAX,
  NoticeAckOutbox,
  NoticeSeen,
  type StoredNoticeAck,
  takeNotice,
} from "../src/control/notices.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-notices-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => path.join(tmp, `${++n}`, name);

const T0 = Date.parse("2026-11-24T09:14:05.000Z");
const R = "https://board.example/api/sessionpipe/v1/controlm_1";
const ID = "01KB4M2Q8V3T6Y9C0D1E2F3G4H";
const notice = (over: Record<string, unknown> = {}): ControlNotice =>
  ({
    id: ID,
    topic: "acme/tasks",
    event: "record.updated",
    subject: "X-001",
    at: "2026-11-24T09:14:02.000Z",
    expires_at: "2026-11-25T09:14:02.000Z",
    ...over,
  }) as ControlNotice;
const rule = { name: "card" } as TriggerRule;

describe("NoticeSeen", () => {
  it("records an id before it answers, on disk; a restart still knows it; another receiver's is another notice", () => {
    let now = T0;
    const file = fresh("notices-seen.jsonl");
    const s = new NoticeSeen(file, () => now);
    expect(existsSync(file)).toBe(false);
    expect(s.has(R, ID)).toBe(false);
    s.record(R, ID);
    expect(s.has(R, ID)).toBe(true);
    expect(s.has("other", ID)).toBe(false);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(new NoticeSeen(file, () => now).has(R, ID)).toBe(true);
    now += NOTICE_SEEN_MS;
    expect(s.has(R, ID)).toBe(false);
    // Read again past its 25 hours: forgotten, and the file rewritten empty.
    expect(new NoticeSeen(file, () => now).has(R, ID)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("");
  });

  it("skips a line a crash cut short, and lines that are not its own", () => {
    const file = fresh("notices-seen.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        JSON.stringify({ r: R, i: ID, t: T0 }),
        '{"r":"x","i":"01KB',
        JSON.stringify({ r: 1, i: ID, t: T0 }),
        JSON.stringify({ r: R, i: 2, t: T0 }),
        JSON.stringify({ r: R, i: "B", t: "now" }),
        "",
      ].join("\n"),
    );
    const s = new NoticeSeen(file, () => T0);
    expect(s.has(R, ID)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify({ r: R, i: ID, t: T0 })}\n`);
  });

  it("compacts once a day as it records", () => {
    let now = T0;
    const file = fresh("notices-seen.jsonl");
    const s = new NoticeSeen(file, () => now);
    s.record(R, ID);
    s.record("other", "01KB4M2Q8V3T6Y9C0D1E2F3G4J");
    now += NOTICE_SEEN_MS + 1;
    s.record(R, "01KB4M2Q8V3T6Y9C0D1E2F3G4K");
    expect(readFileSync(file, "utf8").trim().split("\n")).toEqual([
      JSON.stringify({ r: R, i: "01KB4M2Q8V3T6Y9C0D1E2F3G4K", t: now }),
    ]);
  });

  it("compaction is synced and leaves no file beside it; one that fails leaves the old file whole", () => {
    let now = T0;
    const file = fresh("notices-seen.jsonl");
    const s = new NoticeSeen(file, () => now);
    s.record(R, ID);
    s.compact();
    expect(readdirSync(path.dirname(file))).toEqual(["notices-seen.jsonl"]);
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify({ r: R, i: ID, t: T0 })}\n`);
    if (process.platform === "win32") return;
    chmodSync(path.dirname(file), 0o500);
    try {
      now += NOTICE_SEEN_MS;
      s.compact();
    } finally {
      chmodSync(path.dirname(file), 0o700);
    }
    expect(readdirSync(path.dirname(file))).toEqual(["notices-seen.jsonl"]);
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify({ r: R, i: ID, t: T0 })}\n`);
  });

  it("throws when the disk won't take it", () => {
    const file = fresh("notices-seen.jsonl");
    mkdirSync(file, { recursive: true });
    const s = new NoticeSeen(file, () => T0);
    expect(() => s.record(R, ID)).toThrow();
    expect(s.has(R, ID)).toBe(false);
  });

  it(`holds at most ${NOTICE_SEEN_MAX} live ids per receiver; ones past 25 hours make room`, () => {
    let now = T0;
    const file = fresh("notices-seen.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    const lines = Array.from({ length: NOTICE_SEEN_MAX }, (_, i) =>
      JSON.stringify({ r: R, i: `x${i}`, t: T0 - NOTICE_SEEN_MS + 3600_000 + i }),
    );
    writeFileSync(file, `${lines.join("\n")}\n`);
    const s = new NoticeSeen(file, () => now);
    expect(() => s.record(R, ID)).toThrow(`${NOTICE_SEEN_MAX} notices in 25 hours from one receiver`);
    // Another receiver is not held by this one's flood.
    s.record("other", ID);
    // Two hours on (no daily compaction due yet), the flood is past its 25 hours.
    now = T0 + 2 * 3600_000;
    s.record(R, ID);
    expect(s.has(R, ID)).toBe(true);
  });
});

describe("NoticeAckOutbox", () => {
  const ack = (outcome: StoredNoticeAck["outcome"], o: Partial<StoredNoticeAck> = {}): StoredNoticeAck =>
    ({ receiver: R, id: ID, outcome, at: new Date(T0).toISOString(), ...o }) as StoredNoticeAck;

  it("one ack waits per notice: a final replaces taken; nothing replaces a final; duplicate waits behind anything", () => {
    const file = fresh("notice-acks.jsonl");
    const o = new NoticeAckOutbox(file, () => T0);
    o.add(ack("taken"));
    o.add(ack("duplicate"));
    o.add(ack("taken"));
    expect(o.all().map((a) => a.outcome)).toEqual(["taken"]);
    o.add(ack("ran", { session: "codex:1" }));
    expect(o.all()).toEqual([ack("ran", { session: "codex:1" })]);
    o.add(ack("failed"));
    o.add(ack("taken"));
    o.add(ack("duplicate"));
    expect(o.all()).toEqual([ack("ran", { session: "codex:1" })]);
    // A final after a duplicate that still waits: the final.
    o.add(ack("duplicate", { id: "01KB4M2Q8V3T6Y9C0D1E2F3G4J" }));
    o.add(ack("no_match", { id: "01KB4M2Q8V3T6Y9C0D1E2F3G4J" }));
    o.add(ack("taken", { receiver: "other" }));
    expect(
      new NoticeAckOutbox(file, () => T0).all().map((a) => `${a.receiver === R ? "r" : "o"} ${a.outcome}`),
    ).toEqual(["r ran", "r no_match", "o taken"]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("an ack accepted goes; one that replaced it meanwhile stays; a receiver no longer paired loses its", () => {
    const file = fresh("notice-acks.jsonl");
    const o = new NoticeAckOutbox(file, () => T0);
    o.add(ack("taken"));
    o.add(ack("no_match", { receiver: "other" }));
    const sending = o.all();
    o.add(ack("ran", { session: "codex:1" }));
    o.sent(sending);
    expect(o.all()).toEqual([ack("ran", { session: "codex:1" })]);
    o.sent(sending);
    o.only(new Set([R]));
    expect(o.all()).toHaveLength(1);
    o.only(new Set());
    expect(new NoticeAckOutbox(file, () => T0).all()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("");
  });

  it(`a hostile receiver's flood: at most ${NOTICE_ACK_MAX} wait for it, ran and taken kept, another receiver untouched`, () => {
    const file = fresh("notice-acks.jsonl");
    const o = new NoticeAckOutbox(file, () => T0);
    const id = (i: number) => `01KB4M2Q8V3T6Y9C0D${String(i).padStart(8, "0")}`;
    o.add(ack("ran", { id: id(0), session: "codex:1" }));
    o.add(ack("taken", { id: id(1) }));
    o.add(ack("no_match", { receiver: "other", id: id(2) }));
    const flood = NOTICE_ACK_MAX + 50;
    for (let i = 10; i < 10 + flood; i++) o.add(ack("refused", { id: id(i), code: "bad_notice" }));
    const mine = o.all().filter((a) => a.receiver === R);
    expect(mine).toHaveLength(NOTICE_ACK_MAX);
    expect(mine.slice(0, 2).map((a) => a.outcome)).toEqual(["ran", "taken"]);
    // The newest of the flood are the ones kept.
    expect(mine.at(-1)?.id).toBe(id(9 + flood));
    expect(o.all().filter((a) => a.receiver === "other")).toHaveLength(1);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(NOTICE_ACK_MAX + 1);
    // Read again, the same.
    expect(new NoticeAckOutbox(file, () => T0).all()).toEqual(o.all());
  });

  it("at the cap with only ran and taken waiting, a taken gives way first, then the oldest", () => {
    const o = new NoticeAckOutbox(fresh("notice-acks.jsonl"), () => T0);
    const id = (i: number) => `01KB4M2Q8V3T6Y9C0D${String(i).padStart(8, "0")}`;
    o.add(ack("ran", { id: id(0), session: "codex:1" }));
    for (let i = 1; i < NOTICE_ACK_MAX; i++) o.add(ack("taken", { id: id(i) }));
    o.add(ack("taken", { id: id(NOTICE_ACK_MAX) }));
    expect(o.all()[0]?.outcome).toBe("ran");
    expect(o.all().some((a) => a.id === id(1))).toBe(false);
    const ran = new NoticeAckOutbox(fresh("notice-acks.jsonl"), () => T0);
    for (let i = 0; i <= NOTICE_ACK_MAX; i++) ran.add(ack("ran", { id: id(i), session: "codex:1" }));
    expect(ran.all()).toHaveLength(NOTICE_ACK_MAX);
    expect(ran.all()[0]?.id).toBe(id(1));
  });

  it("read back, one ack per notice whatever the file says; written again only when reading changed it", () => {
    const file = fresh("notice-acks.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    const lines = [ack("taken"), ack("ran", { session: "codex:1" }), ack("duplicate"), ack("taken")];
    writeFileSync(file, `${lines.map((a) => JSON.stringify(a)).join("\n")}\n`);
    expect(new NoticeAckOutbox(file, () => T0).all()).toEqual([ack("ran", { session: "codex:1" })]);
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(ack("ran", { session: "codex:1" }))}\n`);
  });

  it.skipIf(process.platform === "win32")("a write the disk refuses throws and changes nothing", () => {
    const file = fresh("notice-acks.jsonl");
    const o = new NoticeAckOutbox(file, () => T0);
    o.add(ack("taken"));
    // Neither beside it nor in place: the folder and the file both refuse.
    chmodSync(path.dirname(file), 0o500);
    chmodSync(file, 0o400);
    try {
      expect(() => o.add(ack("ran", { session: "codex:1" }))).toThrow();
      expect(o.all()).toEqual([ack("taken")]);
      expect(() => o.sent(o.all())).toThrow();
      expect(() => o.only(new Set())).toThrow();
      expect(o.all()).toEqual([ack("taken")]);
    } finally {
      chmodSync(path.dirname(file), 0o700);
      chmodSync(file, 0o600);
    }
    // A file it can't rewrite on reading is still read.
    writeFileSync(file, `${JSON.stringify(ack("taken"))}\n{"torn\n`);
    chmodSync(path.dirname(file), 0o500);
    chmodSync(file, 0o400);
    try {
      expect(new NoticeAckOutbox(file, () => T0).all()).toEqual([ack("taken")]);
    } finally {
      chmodSync(path.dirname(file), 0o700);
      chmodSync(file, 0o600);
    }
  });

  it("past 25 hours an ack is dropped, and a line a crash cut short is skipped", () => {
    let now = T0;
    const file = fresh("notice-acks.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      [JSON.stringify(ack("taken")), '{"receiver":"x","id":', JSON.stringify({ receiver: R, id: 3 }), "null", ""].join(
        "\n",
      ),
    );
    const o = new NoticeAckOutbox(file, () => now);
    expect(o.all()).toEqual([ack("taken")]);
    now += NOTICE_SEEN_MS + 1;
    expect(o.all()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("");
    o.add(ack("ran", { at: new Date(now).toISOString(), session: "codex:1" }));
    expect(o.all()).toHaveLength(1);
  });
});

describe("takeNotice: §14.7 steps 1 to 6, in order", () => {
  const ctx = (o: Partial<Parameters<typeof takeNotice>[1]> = {}) => ({
    now: T0,
    on: true,
    seen: new NoticeSeen(fresh("notices-seen.jsonl"), () => T0),
    receiver: R,
    match: () => rule,
    inHand: () => false,
    ...o,
  });

  it("an id that can't be read is dropped, whatever else", () => {
    expect(takeNotice({ ...notice(), id: "nope" }, ctx({ on: false }))).toEqual({ do: "drop" });
    expect(takeNotice(null, ctx())).toEqual({ do: "drop" });
  });
  it("off (or the rules unread, or a name two pairings share) is refused triggers_off before the shape", () => {
    expect(takeNotice({ ...notice(), words: "rm -rf" }, ctx({ on: false }))).toEqual({
      do: "ack",
      id: ID,
      result: { outcome: "refused", code: "triggers_off" },
    });
  });
  it("a notice with a field of its own (words, session, __proto__) is bad_notice, and nothing is recorded", () => {
    const c = ctx();
    for (const extra of [{ words: "hi" }, { session: "codex:1" }, JSON.parse('{"__proto__": {"x": 1}}')])
      expect(takeNotice({ ...notice(), ...extra }, c)).toEqual({
        do: "ack",
        id: ID,
        result: { outcome: "refused", code: "bad_notice" },
      });
    expect(c.seen.has(R, ID)).toBe(false);
  });
  it("expired is expired, before the dedup", () => {
    const c = ctx({ now: Date.parse("2026-11-25T09:14:02.000Z") });
    expect(takeNotice(notice(), c)).toEqual({ do: "ack", id: ID, result: { outcome: "expired" } });
    expect(c.seen.has(R, ID)).toBe(false);
  });
  it("recorded before the match: once fired, the same id is duplicate; no rule is no_match, recorded too", () => {
    const c = ctx();
    expect(takeNotice(notice(), c)).toEqual({ do: "fire", id: ID, rule: "card", notice: notice() });
    expect(takeNotice(notice(), c)).toEqual({ do: "ack", id: ID, result: { outcome: "duplicate" } });
    const other = "01KB4M2Q8V3T6Y9C0D1E2F3G4J";
    expect(takeNotice(notice({ id: other }), { ...c, match: () => null })).toEqual({
      do: "ack",
      id: other,
      result: { outcome: "no_match" },
    });
    expect(c.seen.has(R, other)).toBe(true);
  });
  it("sent again while the engine still has it in hand with nothing said: held, never duplicate ahead of its outcome", () => {
    const c = ctx();
    expect(takeNotice(notice(), c).do).toBe("fire");
    expect(takeNotice(notice(), { ...c, inHand: (id) => id === ID })).toEqual({ do: "hold", id: ID, why: "in_hand" });
    expect(takeNotice(notice(), c)).toEqual({ do: "ack", id: ID, result: { outcome: "duplicate" } });
  });
  it("an id that can't be recorded is held: no ack, and nothing runs", () => {
    const file = fresh("notices-seen.jsonl");
    mkdirSync(file, { recursive: true });
    let matched = false;
    const step = takeNotice(
      notice(),
      ctx({
        seen: new NoticeSeen(file, () => T0),
        match: () => {
          matched = true;
          return rule;
        },
      }),
    );
    expect(step).toEqual({ do: "hold", id: ID, why: "unrecorded" });
    expect(matched).toBe(false);
  });
});
