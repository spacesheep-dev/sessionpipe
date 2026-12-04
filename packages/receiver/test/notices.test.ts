// SPDX-License-Identifier: Apache-2.0
// The notices a receiver holds for one machine: hello, offer, poll and acks (CONTROL.md §14),
// and the file they are kept in.
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ControlNotice } from "@sessionpipe/core";
import { afterAll, describe, expect, it } from "vitest";
import {
  emptyNotices,
  forPoll,
  type MachineNotices,
  NOTICE_OUTCOMES_MAX,
  NOTICES_HELD_MAX,
  offer,
  onAcks,
  onHello,
  readMachineNotices,
  writeMachineNotices,
} from "../src/index.js";

const NOW = Date.parse("2026-11-24T10:00:00.000Z");
const HOUR = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A ULID per number, so ids sort as they are made. */
const id = (i: number) => `01KB4M2Q8V3T6Y9C0D1E2F3G${B32[Math.floor(i / 32)]}${B32[i % 32]}`;

function notice(i: number, over: Partial<ControlNotice> = {}): ControlNotice {
  return {
    id: id(i),
    topic: "acme/tasks",
    event: "record.updated",
    subject: `X-${i}`,
    at: iso(NOW - 60_000),
    expires_at: iso(NOW + HOUR),
    ...over,
  };
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

const on = (topics = ["acme/tasks"]) => onHello(emptyNotices(), { triggers: { on: true, topics } });

/** Offer every notice in turn, each expected to land. */
function offered(m: MachineNotices, ns: ControlNotice[], now = NOW): MachineNotices {
  for (const n of ns) {
    const r = offer(m, n, now);
    expect(r.result).toBe("queued");
    m = r.m;
  }
  return m;
}

const ack = (m: MachineNotices, acks: object[], now = NOW) => onAcks(deepFreeze(m), { acks }, now);
const ids = (m: MachineNotices) => forPoll(m, NOW).notices.map((n) => n.id);
const outcome = (m: MachineNotices, i: number) => m.outcomes.find((o) => o.id === id(i));

describe("the hello", () => {
  it("takes triggers, copied, and reads anything else as none", () => {
    const hello = { triggers: { on: true, topics: ["acme/tasks"] } };
    const m = onHello(deepFreeze(emptyNotices()), hello);
    expect(m.triggers).toEqual({ on: true, topics: ["acme/tasks"] });
    expect(m.triggers?.topics).not.toBe(hello.triggers.topics);
    for (const h of [null, "hi", [], {}, { triggers: { on: "yes", topics: [] } }, { triggers: { on: true } }])
      expect(onHello(m, h).triggers).toBeNull();
    // An inherited `triggers` is not the hello's own.
    expect(onHello(m, Object.create({ triggers: { on: true, topics: [] } })).triggers).toBeNull();
  });

  it("on to off drops every held notice; a topic leaving drops its own", () => {
    let m = on(["acme/tasks", "acme/bugs"]);
    m = offered(m, [notice(1), notice(2, { topic: "acme/bugs" })]);
    deepFreeze(m);
    expect(onHello(m, { triggers: { on: false, topics: [] } }).held).toEqual([]);
    expect(onHello(m, {}).held).toEqual([]);
    expect(onHello(m, { triggers: { on: true, topics: ["acme/bugs"] } }).held.map((h) => h.notice.id)).toEqual([id(2)]);
  });

  it("keeps taken notices when the topic leaves: a machine still owes their final ack", () => {
    let m = offered(on(), [notice(1)]);
    m = ack(m, [{ id: id(1), outcome: "taken", at: iso(NOW) }]).m;
    expect(onHello(m, { triggers: { on: false, topics: [] } }).taken).toHaveLength(1);
  });
});

describe("offer", () => {
  it("refuses what is not a notice", () => {
    const m = on();
    expect(offer(m, { ...notice(1), extra: 1 }, NOW)).toMatchObject({ result: "bad", why: expect.any(String) });
    const proto = JSON.parse(`{"__proto__":{"x":1},${JSON.stringify(notice(1)).slice(1)}`);
    expect(offer(m, proto, NOW).result).toBe("bad");
    expect(offer(m, notice(1, { expires_at: iso(NOW - 1) }), NOW)).toEqual({
      m,
      result: "bad",
      why: "the notice expired",
    });
  });

  it("is off without triggers or with on false, and refuses an unlisted topic", () => {
    expect(offer(emptyNotices(), notice(1), NOW).result).toBe("off");
    const off = onHello(emptyNotices(), { triggers: { on: false, topics: [] } });
    expect(offer(off, notice(1), NOW).result).toBe("off");
    expect(offer(on(), notice(1, { topic: "acme/other" }), NOW).result).toBe("not_listed");
  });

  it("holds one notice per topic and subject: the later offer wins, at the back", () => {
    let m = offered(on(), [notice(1), notice(2)]);
    const r = offer(deepFreeze(m), notice(3, { subject: "X-1", state: "done" }), NOW);
    expect(r.result).toBe("replaced");
    m = r.m;
    expect(ids(m)).toEqual([id(2), id(3)]);
    expect(m.held.map((h) => h.seq)).toEqual([2, 3]);
  });

  it("an id it already knows changes nothing", () => {
    let m = offered(on(), [notice(1), notice(2)]);
    expect(offer(m, notice(1), NOW)).toEqual({ m, result: "queued" });
    m = ack(m, [{ id: id(1), outcome: "taken", at: iso(NOW) }]).m;
    expect(offer(m, notice(1), NOW)).toEqual({ m, result: "queued" });
    m = ack(m, [{ id: id(2), outcome: "no_match", at: iso(NOW) }]).m;
    expect(offer(m, notice(2), NOW)).toEqual({ m, result: "queued" });
  });

  it("keeps a copy, not the caller's object", () => {
    const n = notice(1);
    const m = offered(on(), [n]);
    n.subject = "changed";
    expect(m.held[0]?.notice.subject).toBe("X-1");
  });

  it("caps held and taken at 200, dropping the oldest deliverable first", () => {
    let m = offered(on(), [notice(0)]);
    m = ack(m, [{ id: id(0), outcome: "taken", at: iso(NOW) }]).m;
    m = offered(
      m,
      Array.from({ length: NOTICES_HELD_MAX - 1 }, (_, i) => notice(i + 1)),
    );
    const r = offer(deepFreeze(m), notice(NOTICES_HELD_MAX), NOW);
    expect(r.result).toBe("queued");
    expect(r.m.held).toHaveLength(NOTICES_HELD_MAX - 1);
    expect(r.m.held[0]?.notice.id).toBe(id(2));
    expect(r.m.taken.map((h) => h.notice.id)).toEqual([id(0)]);
  });

  it("is full when every place is taken", () => {
    let m = offered(
      on(),
      Array.from({ length: NOTICES_HELD_MAX }, (_, i) => notice(i)),
    );
    for (let i = 0; i < NOTICES_HELD_MAX; i += 50)
      m = ack(
        m,
        Array.from({ length: 50 }, (_, j) => ({ id: id(i + j), outcome: "taken", at: iso(NOW) })),
      ).m;
    expect(m.taken).toHaveLength(NOTICES_HELD_MAX);
    expect(offer(m, notice(NOTICES_HELD_MAX), NOW)).toEqual({ m, result: "full" });
  });
});

describe("the poll", () => {
  it("gives the 50 oldest of 51, and again until they are acked", () => {
    const m = offered(
      on(),
      Array.from({ length: 51 }, (_, i) => notice(i)),
    );
    const first = forPoll(deepFreeze(m), NOW).notices.map((n) => n.id);
    expect(first).toEqual(Array.from({ length: 50 }, (_, i) => id(i)));
    expect(ids(m)).toEqual(first);
    const after = ack(
      m,
      first.slice(0, 10).map((x) => ({ id: x, outcome: "no_match", at: iso(NOW) })),
    ).m;
    expect(ids(after)).toEqual(Array.from({ length: 50 }, (_, i) => id(i + 10)).slice(0, 41));
  });

  it("forgets notices at their expires_at", () => {
    const m = offered(on(), [notice(1, { expires_at: iso(NOW + 1000) }), notice(2)]);
    const r = forPoll(m, NOW + 1000);
    expect(r.notices.map((n) => n.id)).toEqual([id(2)]);
    expect(r.m.held).toHaveLength(1);
  });

  it("sends only what the last hello allows, even from a state written by hand", () => {
    const m = offered(on(["acme/tasks", "acme/bugs"]), [notice(1), notice(2, { topic: "acme/bugs" })]);
    const narrowed = { ...m, triggers: { on: true, topics: ["acme/bugs"] } };
    expect(ids(narrowed)).toEqual([id(2)]);
    expect(ids({ ...m, triggers: null })).toEqual([]);
  });
});

describe("acks", () => {
  const base = () => offered(on(), [notice(1), notice(2), notice(3)]);

  it("taken pauses delivery until expires_at, then it is forgotten", () => {
    const m = ack(base(), [{ id: id(1), outcome: "taken", at: iso(NOW) }]).m;
    expect(ids(m)).toEqual([id(2), id(3)]);
    expect(m.taken.map((h) => h.notice.id)).toEqual([id(1)]);
    expect(outcome(m, 1)).toMatchObject({ outcome: "taken", until: NOW - 60_000 + 25 * HOUR });
    const later = forPoll(m, NOW + HOUR).m;
    expect(later.taken).toEqual([]);
    expect(later.held).toEqual([]);
    expect(outcome(later, 1)?.outcome).toBe("taken");
  });

  it("a final outcome replaces taken and ends the notice", () => {
    let m = ack(base(), [{ id: id(1), outcome: "taken", at: iso(NOW) }]).m;
    m = ack(m, [{ id: id(1), outcome: "ran", at: iso(NOW + 1), session: "claude-code:abc" }]).m;
    expect(m.taken).toEqual([]);
    expect(outcome(m, 1)).toMatchObject({ outcome: "ran", session: "claude-code:abc" });
    // A late taken does not undo it.
    expect(ack(m, [{ id: id(1), outcome: "taken", at: iso(NOW + 2) }]).m).toEqual(m);
    const refused = ack(base(), [{ id: id(2), outcome: "refused", code: "cooldown", at: iso(NOW) }]).m;
    expect(outcome(refused, 2)).toMatchObject({ outcome: "refused", code: "cooldown" });
  });

  it("taken again, after the notice expired, keeps the outcome's own lifetime", () => {
    let m = ack(base(), [{ id: id(1), outcome: "taken", at: iso(NOW) }]).m;
    m = forPoll(m, NOW + HOUR).m;
    const r = onAcks(m, { acks: [{ id: id(1), outcome: "taken", at: iso(NOW + HOUR) }] }, NOW + HOUR);
    expect(outcome(r.m, 1)).toMatchObject({ outcome: "taken", at: iso(NOW + HOUR), until: NOW - 60_000 + 25 * HOUR });
    expect(r.m.taken).toEqual([]);
  });

  it("ran after duplicate keeps the session; duplicate after ran changes nothing", () => {
    let m = ack(base(), [{ id: id(1), outcome: "duplicate", at: iso(NOW) }]).m;
    expect(ids(m)).toEqual([id(2), id(3)]);
    expect(outcome(m, 1)?.outcome).toBe("duplicate");
    m = ack(m, [{ id: id(1), outcome: "ran", at: iso(NOW + 1), session: "codex:s1" }]).m;
    expect(outcome(m, 1)).toMatchObject({ outcome: "ran", session: "codex:s1", until: NOW - 60_000 + 25 * HOUR });
    expect(ack(m, [{ id: id(1), outcome: "duplicate", at: iso(NOW + 2) }]).m).toEqual(m);
    // A second, different final after `ran` is not believed: the session stays.
    expect(ack(m, [{ id: id(1), outcome: "failed", at: iso(NOW + 3) }]).m).toEqual(m);
    expect(ack(m, [{ id: id(1), outcome: "refused", code: "cap", at: iso(NOW + 3) }]).m).toEqual(m);
    const taken = ack(base(), [{ id: id(2), outcome: "taken", at: iso(NOW) }]).m;
    expect(ack(taken, [{ id: id(2), outcome: "duplicate", at: iso(NOW) }]).m).toEqual(taken);
  });

  it("the same ack twice lands once", () => {
    const a = { id: id(1), outcome: "taken", at: iso(NOW) };
    const once = ack(base(), [a]).m;
    const twice = ack(once, [a]).m;
    expect(twice.taken).toEqual(once.taken);
    expect(twice.outcomes).toEqual(once.outcomes);
    const ran = { id: id(2), outcome: "ran", at: iso(NOW), session: "codex:s2" };
    const both = ack(base(), [ran, ran]).m;
    expect(both.outcomes.filter((o) => o.id === id(2))).toHaveLength(1);
  });

  it("ignores an id it does not know", () => {
    const m = base();
    const r = ack(m, [{ id: id(9), outcome: "ran", at: iso(NOW), session: "codex:s" }]);
    expect(r).toEqual({ m, ok: true });
  });

  it("refuses a body that is not the closed shape, changing nothing", () => {
    const m = base();
    const one = { id: id(1), outcome: "no_match", at: iso(NOW) };
    for (const body of [
      {},
      { acks: [] },
      { acks: Array.from({ length: 51 }, () => one) },
      { acks: [one], extra: 1 },
      { acks: [{ ...one, extra: 1 }] },
      { acks: [{ ...one, outcome: "ran" }] },
      { acks: [{ ...one, session: "codex:s" }] },
      { acks: [{ ...one, outcome: "refused" }] },
      { acks: [{ ...one, code: "cap" }] },
      JSON.parse(`{"acks":[${JSON.stringify(one)}],"__proto__":{"x":1}}`),
    ])
      expect(onAcks(m, body, NOW)).toEqual({ m, ok: false });
  });

  it("forgets outcomes 25 hours after the notice, and keeps at most the newest 1000", () => {
    const m = ack(base(), [{ id: id(1), outcome: "no_match", at: iso(NOW) }]).m;
    expect(forPoll(m, NOW - 60_000 + 25 * HOUR).m.outcomes).toEqual([]);
    const many: MachineNotices = {
      ...emptyNotices(),
      outcomes: Array.from({ length: NOTICE_OUTCOMES_MAX + 1 }, (_, i) => ({
        id: id(i),
        outcome: "no_match" as const,
        at: iso(NOW),
        until: NOW + HOUR,
      })),
    };
    expect(forPoll(many, NOW).m.outcomes[0]?.id).toBe(id(1));
  });
});

describe("the file", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sp-notices-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("round trips, whole, at 0600, with no temp file left", () => {
    let m = offered(on(), [notice(1), notice(2, { state: "todo", for: "studio-claude", by: "u-41c9" })]);
    m = ack(m, [
      { id: id(1), outcome: "taken", at: iso(NOW) },
      { id: id(2), outcome: "refused", code: "cap", at: iso(NOW) },
    ]).m;
    const file = path.join(dir, "machine.json");
    writeMachineNotices(file, m);
    expect(readMachineNotices(file)).toEqual(m);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["machine.json"]);
  });

  it("makes the machine's folder when it is not there", () => {
    const file = path.join(dir, "machines", "m_1", "notices.json");
    writeMachineNotices(file, on());
    expect(readMachineNotices(file)).toEqual(on());
    if (process.platform !== "win32") expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it("reads a missing, torn or foreign file as empty", () => {
    const file = path.join(dir, "other.json");
    expect(existsSync(file)).toBe(false);
    expect(readMachineNotices(file)).toEqual(emptyNotices());
    writeFileSync(file, '{"v":1,"triggers":null,"held":[');
    expect(readMachineNotices(file)).toEqual(emptyNotices());
    writeFileSync(file, JSON.stringify({ ...emptyNotices(), v: 2 }));
    expect(readMachineNotices(file)).toEqual(emptyNotices());
    writeFileSync(file, JSON.stringify({ ...emptyNotices(), held: [{ notice: { id: "x" }, seq: 1 }] }));
    expect(readMachineNotices(file)).toEqual(emptyNotices());
  });
});
