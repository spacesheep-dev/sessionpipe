// SPDX-License-Identifier: Apache-2.0
// The notices step (spec/CONTROL.md §14.7 steps 1 to 6): what the daemon does with each notice
// of a poll answer before the engine (control/triggers.ts) is asked to run anything. The id read,
// the switch, the shape and the times, the 25-hour dedup and the match, in that order, in one
// function (`takeNotice`), with the two stores it needs: the ids seen from each receiver, and the
// acks not yet accepted. Both files are the claim holder's only (`triggers-state.lock`): a daemon
// without the claim reads no notice and writes neither.
//
//   <state>/control/notices-seen.jsonl   {"r":"<control url><machine id>","i":"01KB…","t":1764000000000}
//   <state>/control/notice-acks.jsonl    {"receiver":"<control url><machine id>","id":"01KB…","outcome":"ran","at":"…Z","session":"…"}

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  type ControlNotice,
  NOTICE_SEEN_MS,
  type NoticeAck,
  type NoticeResult,
  noticeId,
  parseNotice,
  type TriggerRule,
} from "@sessionpipe/core";

/** Live ids a machine keeps per receiver. Notices are unsigned, so a paired receiver could send
 *  fresh ids without end: past this many, a notice is held (not acked, nothing runs) until the
 *  oldest age out. A day of an honest board is far below it. */
export const NOTICE_SEEN_MAX = 20_000;
/** The pause before polling again after an answer that carried notices. */
export const NOTICE_POLL_GAP_MS = 1_000;
/** How long a poll that produced acks waits for them to land before it polls again (§14.4: a
 *  machine SHOULD ack every notice of an answer before it polls that receiver again). */
export const NOTICE_ACK_WAIT_MS = 3_000;
/** Acks per `POST {control}/notices/ack` (control-notice-ack.json). */
export const NOTICE_ACKS_PER_POST = 50;
const DAY_MS = 24 * 3600_000;

/** The ids each receiver sent in the last 25 hours, as NonceStore keeps nonces: in memory,
 *  appended and synced before `record` returns, the file rewritten with only the live window at
 *  start and once a day. A line a crash cut short is skipped. */
export class NoticeSeen {
  private readonly ids = new Map<string, Map<string, number>>();
  private compacted = 0;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
    } catch {}
    const cut = this.now() - NOTICE_SEEN_MS;
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const { r, i, t } = JSON.parse(line) as { r: unknown; i: unknown; t: unknown };
        if (typeof r === "string" && typeof i === "string" && typeof t === "number" && t > cut) this.mine(r).set(i, t);
      } catch {}
    }
    this.compact();
  }

  private mine(r: string): Map<string, number> {
    let m = this.ids.get(r);
    if (!m) {
      m = new Map();
      this.ids.set(r, m);
    }
    return m;
  }

  /** `id` came from `r` within the last 25 hours. */
  has(r: string, id: string): boolean {
    const t = this.ids.get(r)?.get(id);
    return t !== undefined && t > this.now() - NOTICE_SEEN_MS;
  }

  /** Record `id` from `r`, on disk before this returns. Throws when it can't: the write failed,
   *  or `r` already has NOTICE_SEEN_MAX live ids. Either way nothing may run for it. */
  record(r: string, id: string): void {
    const at = this.now();
    if (at - this.compacted >= DAY_MS) this.compact();
    const m = this.mine(r);
    if (m.size >= NOTICE_SEEN_MAX) {
      for (const [i, t] of m) if (t <= at - NOTICE_SEEN_MS) m.delete(i);
      if (m.size >= NOTICE_SEEN_MAX) throw new Error(`${NOTICE_SEEN_MAX} notices in 25 hours from one receiver`);
    }
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const fd = openSync(this.file, "a", 0o600);
    try {
      appendFileSync(fd, `${JSON.stringify({ r, i: id, t: at })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    m.set(id, at);
  }

  /** Rewrite the file with only the live window. */
  compact(): void {
    const at = this.now();
    this.compacted = at;
    const lines: string[] = [];
    for (const [r, m] of this.ids) {
      for (const [i, t] of m)
        if (t <= at - NOTICE_SEEN_MS) m.delete(i);
        else lines.push(JSON.stringify({ r, i, t }));
      if (!m.size) this.ids.delete(r);
    }
    if (!existsSync(this.file) && !lines.length) return;
    // Only a smaller file: one that can't be rewritten is still read whole, and `record` says
    // whether the disk takes anything.
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(`${this.file}.tmp`, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
    } catch {}
  }
}

/** A notice's ack waiting for its receiver to accept it, and which pairing it is for. */
export interface StoredNoticeAck extends NoticeAck {
  receiver: string;
}

const isFinal = (o: NoticeAck["outcome"]): boolean => o !== "taken" && o !== "duplicate";

/** Notice acks not yet accepted, as AckOutbox keeps a command's: on disk before they are sent,
 *  so a restart sends rather than forgets. At most one waits per notice: a `taken` gives way to
 *  the final that follows it, a `duplicate` is not added while anything waits for that notice
 *  (the receiver would learn it before the session), and nothing ever goes back to `taken`. One
 *  older than 25 hours is no use to anyone (its notice expired) and is dropped. */
export class NoticeAckOutbox {
  private list: StoredNoticeAck[] = [];

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
    } catch {}
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const a = JSON.parse(line) as StoredNoticeAck;
        if (typeof a?.receiver === "string" && typeof a.id === "string" && typeof a.outcome === "string")
          this.list.push(a);
      } catch {}
    }
    this.prune();
  }

  private prune(): boolean {
    const cut = this.now() - NOTICE_SEEN_MS;
    const n = this.list.length;
    this.list = this.list.filter((a) => Date.parse(a.at) > cut);
    return this.list.length !== n;
  }

  /** Every ack that waits, oldest first. */
  all(): StoredNoticeAck[] {
    if (this.prune()) this.write();
    return [...this.list];
  }

  add(a: StoredNoticeAck): void {
    this.prune();
    const i = this.list.findIndex((x) => x.receiver === a.receiver && x.id === a.id);
    if (i < 0) {
      this.list.push(a);
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      appendFileSync(this.file, `${JSON.stringify(a)}\n`, { mode: 0o600 });
      return;
    }
    const was = this.list[i] as StoredNoticeAck;
    // Only a final replaces what waits, and only what is not final itself.
    if (!isFinal(a.outcome) || isFinal(was.outcome)) return;
    this.list[i] = a;
    this.write();
  }

  /** Accepted by their receiver: gone, unless something replaced them meanwhile. */
  sent(acks: readonly StoredNoticeAck[]): void {
    const n = this.list.length;
    this.list = this.list.filter((x) => !acks.includes(x));
    if (this.list.length !== n) this.write();
  }

  /** Only these pairings' acks are kept: one no longer paired has nobody to tell. */
  only(receivers: ReadonlySet<string>): void {
    const n = this.list.length;
    this.list = this.list.filter((x) => receivers.has(x.receiver));
    if (this.list.length !== n) this.write();
  }

  private write(): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const body = this.list.map((a) => JSON.stringify(a)).join("\n");
    writeFileSync(`${this.file}.tmp`, body ? `${body}\n` : "", { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}

/** What to do with one notice of a poll answer. `drop`: nothing to ack, its id can't be read.
 *  `hold`: no ack and nothing runs, so the receiver sends it again (it could not be recorded).
 *  `ack`: answered here, nothing runs. `fire`: the engine runs `rule` for it, and says its
 *  outcome. */
export type NoticeStep =
  | { do: "drop" }
  | { do: "hold"; id: string }
  | { do: "ack"; id: string; result: NoticeResult }
  | { do: "fire"; id: string; rule: string; notice: ControlNotice };

export interface NoticeCtx {
  now: number;
  /** Triggers are on, the rules file read whole, and this receiver's name is its own. */
  on: boolean;
  seen: NoticeSeen;
  /** The pairing the notice came from (`control + machine`): what `seen` keys it by. */
  receiver: string;
  /** The first rule that takes it (§14.7 step 6), the machine's pauses counted. */
  match(n: ControlNotice): TriggerRule | null;
}

/** One notice, §14.7 steps 1 to 6 in order, stopping at the first that fails. The id is recorded
 *  before anything runs: a crash after it means the notice comes again as `duplicate` and runs
 *  nothing, at most once as the spec chooses. */
export function takeNotice(raw: unknown, ctx: NoticeCtx): NoticeStep {
  const id = noticeId(raw);
  if (id === null) return { do: "drop" };
  if (!ctx.on) return { do: "ack", id, result: { outcome: "refused", code: "triggers_off" } };
  const r = parseNotice(raw, ctx.now);
  if (!r.ok)
    return {
      do: "ack",
      id,
      result: r.code === "expired" ? { outcome: "expired" } : { outcome: "refused", code: "bad_notice" },
    };
  if (ctx.seen.has(ctx.receiver, id)) return { do: "ack", id, result: { outcome: "duplicate" } };
  try {
    ctx.seen.record(ctx.receiver, id);
  } catch {
    return { do: "hold", id };
  }
  const rule = ctx.match(r.notice);
  return rule
    ? { do: "fire", id, rule: rule.name, notice: r.notice }
    : { do: "ack", id, result: { outcome: "no_match" } };
}
