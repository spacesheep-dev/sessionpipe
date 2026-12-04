// SPDX-License-Identifier: Apache-2.0
// The notices a receiver holds for one machine (spec/CONTROL.md §14.2 to §14.4): what its last
// hello allows, what waits for delivery, what a machine said it took, and what became of each.
// Every function but the file pair is pure: it returns a new state and never changes the one
// it was given. Everything a machine sends is untrusted JSON, read against a schema first.
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  type ControlHelloTriggers,
  type ControlNotice,
  NOTICE_SEEN_MS,
  NOTICES_PER_POLL,
  type NoticeAck,
  parseNotice,
  problems,
  writeWhole,
} from "@sessionpipe/core";
import { type JsonSchema, SCHEMAS } from "@sessionpipe/core/schema";

/** A notice waiting at the receiver; `seq` is the order it was offered in. */
export interface HeldNotice {
  notice: ControlNotice;
  seq: number;
}

/** What a machine said became of a notice; `until` (epoch ms) is when it may be forgotten. */
export interface NoticeOutcome {
  id: string;
  outcome: NoticeAck["outcome"];
  at: string;
  session?: string;
  code?: string;
  until: number;
}

export interface MachineNotices {
  v: 1;
  /** The last hello's `triggers`; null when it said none (a daemon that predates triggers). */
  triggers: ControlHelloTriggers | null;
  /** Deliverable: sent on every poll until acked. */
  held: HeldNotice[];
  /** Acked `taken`: not sent again; kept until its `expires_at`. */
  taken: HeldNotice[];
  outcomes: NoticeOutcome[];
  seq: number;
}

/** At most this many notices, held and taken together, for one machine. */
export const NOTICES_HELD_MAX = 200;
/** At most this many outcomes remembered for one machine; the oldest go first. */
export const NOTICE_OUTCOMES_MAX = 1000;

/** What `offer` made of a notice. `queued`: new, or its id was already there (nothing
 *  changes). `replaced`: it took the place of the held notice on the same topic and subject.
 *  `not_listed`: the last hello did not list its topic. `off`: the last hello had no triggers
 *  or `on: false`. `full`: every place is taken by a notice a machine acked `taken`. `bad`:
 *  not a notice (`why` says why). */
export type OfferResult = "queued" | "replaced" | "not_listed" | "off" | "full" | "bad";

export function emptyNotices(): MachineNotices {
  return { v: 1, triggers: null, held: [], taken: [], outcomes: [], seq: 0 };
}

const TRIGGERS_SCHEMA = SCHEMAS["control-hello"].properties.triggers;

/** Take the hello's `triggers`, and drop the held notices it no longer allows. */
export function onHello(m: MachineNotices, hello: unknown): MachineNotices {
  const said =
    hello && typeof hello === "object" && Object.hasOwn(hello, "triggers")
      ? (hello as { triggers: unknown }).triggers
      : undefined;
  let triggers: ControlHelloTriggers | null = null;
  if (said !== undefined && problems(TRIGGERS_SCHEMA, said).length === 0) {
    const t = said as ControlHelloTriggers;
    // Copied, so nothing of the machine's object lives on in the state.
    triggers = { on: t.on, topics: [...t.topics] };
  }
  const next = { ...m, triggers };
  return { ...next, held: m.held.filter((h) => allowed(next, h.notice)) };
}

function allowed(m: MachineNotices, n: ControlNotice): boolean {
  return m.triggers?.on === true && m.triggers.topics.includes(n.topic);
}

/** Forget what has expired: notices at their `expires_at`, outcomes past `until`, and the
 *  oldest outcomes past the cap. */
function prune(m: MachineNotices, now: number): MachineNotices {
  const live = (h: HeldNotice) => Date.parse(h.notice.expires_at) > now;
  return {
    ...m,
    held: m.held.filter(live),
    taken: m.taken.filter(live),
    outcomes: m.outcomes.filter((o) => o.until > now).slice(-NOTICE_OUTCOMES_MAX),
  };
}

const known = (m: MachineNotices, id: string): boolean =>
  m.held.some((h) => h.notice.id === id) ||
  m.taken.some((h) => h.notice.id === id) ||
  m.outcomes.some((o) => o.id === id);

/** Hold a notice for the machine. One deliverable notice per topic and subject: the later
 *  offer wins. An id the state already knows (held, taken or answered) changes nothing, so
 *  offering the same notice twice is safe. */
export function offer(
  m: MachineNotices,
  input: unknown,
  now: number,
): { m: MachineNotices; result: OfferResult; why?: string } {
  const p = prune(m, now);
  const read = parseNotice(input, now);
  if (!read.ok) return { m: p, result: "bad", why: read.why };
  const n = read.notice;
  if (p.triggers?.on !== true) return { m: p, result: "off" };
  if (!p.triggers.topics.includes(n.topic)) return { m: p, result: "not_listed" };
  if (known(p, n.id)) return { m: p, result: "queued" };
  const same = (h: HeldNotice) => h.notice.topic === n.topic && h.notice.subject === n.subject;
  const replaced = p.held.some(same);
  let held = p.held.filter((h) => !same(h));
  if (held.length + p.taken.length >= NOTICES_HELD_MAX) {
    if (held.length === 0) return { m: p, result: "full" };
    // Held is in offer order, so the first is the oldest deliverable.
    held = held.slice(1);
  }
  const seq = p.seq + 1;
  // A copy of the notice: the caller's object may change after this.
  held = [...held, { notice: { ...n }, seq }];
  return { m: { ...p, held, seq }, result: replaced ? "replaced" : "queued" };
}

/** The notices for one poll answer: the oldest held, at most NOTICES_PER_POLL. They stay
 *  held, and are sent again on every poll, until the machine acks them. */
export function forPoll(m: MachineNotices, now: number): { m: MachineNotices; notices: ControlNotice[] } {
  const p = prune(m, now);
  const notices = p.held
    .filter((h) => allowed(p, h.notice))
    .slice(0, NOTICES_PER_POLL)
    .map((h) => h.notice);
  return { m: p, notices };
}

const BASE_ACK = SCHEMAS["control-notice-ack"];
/** The generated schema leaves both objects open; this reader closes them, as §14.4's
 *  "closed" shape asks, so a member nobody named fails the whole body. */
const ACK_SCHEMA = {
  ...BASE_ACK,
  additionalProperties: false,
  properties: {
    acks: {
      ...BASE_ACK.properties.acks,
      items: { ...BASE_ACK.properties.acks.items, additionalProperties: false },
    },
  },
} satisfies JsonSchema;

/** Take a machine's acks. A body that is not the closed shape changes nothing (`ok: false`).
 *  `taken` pauses delivery until `expires_at`; a final outcome ends the notice and replaces
 *  whatever was recorded; `duplicate` is recorded only when nothing else is, and never
 *  replaces an outcome. The same ack twice lands once. */
export function onAcks(m: MachineNotices, body: unknown, now: number): { m: MachineNotices; ok: boolean } {
  if (problems(ACK_SCHEMA, body).length > 0) return { m, ok: false };
  const acks = (body as { acks: NoticeAck[] }).acks;
  // `session` comes only with `ran` and `code` only with `refused` (core's NoticeResult).
  if (
    acks.some(
      (a) =>
        (a.outcome === "ran") !== (a.session !== undefined) || (a.outcome === "refused") !== (a.code !== undefined),
    )
  )
    return { m, ok: false };
  let s = prune(m, now);
  for (const a of acks) s = ackOne(s, a);
  return { m: s, ok: true };
}

function ackOne(m: MachineNotices, a: NoticeAck): MachineNotices {
  const h = m.held.find((x) => x.notice.id === a.id) ?? m.taken.find((x) => x.notice.id === a.id);
  const was = m.outcomes.find((o) => o.id === a.id);
  if (!h && !was) return m;
  // Kept as long as a machine remembers the id: 25 hours from the notice's `at`.
  const until = h ? Date.parse(h.notice.at) + NOTICE_SEEN_MS : (was as NoticeOutcome).until;
  const record: NoticeOutcome = { id: a.id, outcome: a.outcome, at: a.at, until };
  if (a.session !== undefined) record.session = a.session;
  if (a.code !== undefined) record.code = a.code;
  const others = m.outcomes.filter((o) => o.id !== a.id);
  const held = m.held.filter((x) => x.notice.id !== a.id);
  if (a.outcome === "taken") {
    if (was && was.outcome !== "taken") return m;
    const taken = h && m.held.includes(h) ? [...m.taken, h] : m.taken;
    return { ...m, held, taken, outcomes: [...others, record] };
  }
  // A duplicate never replaces an outcome. Without one, the machine saw the notice before, so
  // like a final outcome it ends delivery. And once it ran, the session it ran in stays: a
  // machine gives one final ack, so another one after it is not believed.
  if (a.outcome === "duplicate" && was) return m;
  if (was?.outcome === "ran" && a.outcome !== "ran") return m;
  return { ...m, held, taken: m.taken.filter((x) => x.notice.id !== a.id), outcomes: [...others, record] };
}

const HELD_SCHEMA = {
  type: "object",
  properties: { notice: SCHEMAS["control-notice"], seq: { type: "integer", minimum: 1 } },
  required: ["notice", "seq"],
  additionalProperties: false,
} satisfies JsonSchema;

const ACK_ITEM = BASE_ACK.properties.acks.items.properties;
const FILE_SCHEMA = {
  type: "object",
  properties: {
    v: { const: 1 },
    triggers: { anyOf: [{ type: "null" }, { ...TRIGGERS_SCHEMA, additionalProperties: false }] },
    held: { type: "array", items: HELD_SCHEMA },
    taken: { type: "array", items: HELD_SCHEMA },
    outcomes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: ACK_ITEM.id,
          outcome: ACK_ITEM.outcome,
          at: ACK_ITEM.at,
          session: ACK_ITEM.session,
          code: ACK_ITEM.code,
          until: { type: "number" },
        },
        required: ["id", "outcome", "at", "until"],
        additionalProperties: false,
      },
    },
    seq: { type: "integer", minimum: 0 },
  },
  required: ["v", "triggers", "held", "taken", "outcomes", "seq"],
  additionalProperties: false,
} satisfies JsonSchema;

/** One machine's notices from its file. A file that is missing, torn, or not this shape
 *  reads as empty: the receiver starts over rather than trusting part of it. */
export function readMachineNotices(file: string): MachineNotices {
  try {
    const j: unknown = JSON.parse(readFileSync(file, "utf8"));
    return problems(FILE_SCHEMA, j).length === 0 ? (j as MachineNotices) : emptyNotices();
  } catch {
    return emptyNotices();
  }
}

/** Write one machine's notices whole: its folder made if need be (0700), a file beside it, then a
 *  rename, mode 0600. */
export function writeMachineNotices(file: string, m: MachineNotices): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeWhole(file, `${JSON.stringify(m)}\n`);
}
