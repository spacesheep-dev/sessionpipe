// SPDX-License-Identifier: Apache-2.0
// A receiver that speaks the control half of HTTP.md §3, in-process, for the daemon
// tests: well-known, pairing (with a passkey's proof), the per-machine poll with
// redelivery until acked (paused by `taken`), acks, hello, off and the files a start
// names (GET {control}/files/{sha256}), and notices (CONTROL.md §14) through the reference
// receiver's own state machine (packages/receiver/src/notices.ts). The person's side (signing)
// uses the core test authenticator, so every signature is real.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ControlNotice } from "@sessionpipe/core";
import { sha256 } from "../../../core/src/control/verify.js";
import { commandStr, DayKey, DeviceKeySim, nonce, Passkey } from "../../../core/test/helpers/authenticator.js";
import {
  emptyNotices,
  forPoll,
  type MachineNotices,
  type OfferResult,
  offer,
  onAcks,
  onHello,
} from "../../../receiver/src/notices.js";

export interface Queued {
  id: string;
  cmd: string;
  csig?: string | null;
  grant?: unknown;
  confirm?: unknown;
  at: string;
  expires_at: string;
  takenAt?: number;
  servedAt?: number;
}

let seq = 0;
const ulid = () => {
  const s = `01K6${String(Date.now()).padStart(13, "0")}${String(++seq).padStart(9, "0")}`;
  return s.replace(/[ILOU]/g, "0").slice(0, 26);
};

export class FakeReceiver {
  server!: Server;
  url = "";
  readonly queue = new Map<string, Queued[]>();
  readonly acks: Record<string, unknown>[] = [];
  readonly hellos: Record<string, unknown>[] = [];
  readonly pairs: Record<string, unknown>[] = [];
  readonly polls: number[] = [];
  /** The machine's notices as the reference receiver keeps them. */
  notices: MachineNotices = emptyNotices();
  /** Every notice ack posted, accepted or not, in the order they came. */
  readonly noticeAcks: Record<string, unknown>[] = [];
  /** A misbehaving receiver: these go out as the poll's `notices` on every poll, as they are,
   *  whatever the machine's hello said. */
  rawNotices: unknown[] | null = null;
  /** What `POST {control}/notices/ack` answers; 202 checks the body first (400 when it is not one),
   *  and 0 drops the connection unanswered. */
  noticeAckStatus = 202;
  /** How long a message just handed over is held back before it is handed over again.
   *  The daemon asks again the moment a poll answers, before its ack for that answer has
   *  landed; handed the same message, it waits two seconds before its next poll, so as
   *  not to spin, and the next message a test sends waits with it. A receiver gives an
   *  ack this long to land first. 0 redelivers at once. */
  redeliverAfterMs = 300;
  machine = "m_fakemachine0000000001";
  token = "tok_machine_0123456789abcdef";
  sinkToken = "sink_token_abc";
  passkey!: Passkey;
  day!: DayKey;
  pairCode = "PAIR-1234";
  paired = false;
  /** Hand the machine this key (a key swap attack when it isn't the one that proved). */
  handKey: "same" | "other" = "same";
  other!: Passkey;
  offCalled = false;
  /** Declare control.open_pairing: pairing may start with no token and a poll_key. */
  openPairing = false;
  /** The first code this pairing is handed expires unapproved; the next one pairs. */
  expireFirst = false;
  codesIssued = 0;
  pollKey: string | null = null;
  /** `control.session_tools` in the well-known file, when set (CONTROL.md §6 `start`). */
  sessionTools: unknown = undefined;
  /** What the well-known file answers with; a receiver that is away answers nothing useful. */
  wellKnownStatus = 200;
  /** Files by base64url sha256, as the person uploaded them (or as a bad receiver swaps them). */
  readonly files = new Map<string, { bytes: Uint8Array; type: string }>();
  /** How the files route misbehaves: `chunked` sends without content-length, in 64 KiB
   *  pieces (a stream the machine must cap); `error` answers 500; `stall-headers` never
   *  answers; `stall-body` sends the headers and then nothing. */
  fileMode: "plain" | "chunked" | "error" | "stall-headers" | "stall-body" = "plain";
  /** The next this many file requests answer 503, whatever `fileMode` says. */
  fileFailures = 0;
  readonly fileGets: string[] = [];
  /** Bytes of the last file request the server actually got written before the client hung up. */
  lastFileSent = 0;

  /** The person uploads a file: answers the entry a start's `files` names it with. */
  async upload(
    name: string,
    type: string,
    bytes: Uint8Array,
  ): Promise<{ name: string; type: string; size: number; sha256: string }> {
    const h = Buffer.from(await sha256(bytes)).toString("base64url");
    this.files.set(h, { bytes, type });
    return { name, type, size: bytes.length, sha256: h };
  }

  async start(port = 0): Promise<void> {
    this.server = createServer((req, res) => void this.route(req, res));
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", () => r()));
    this.url = `http://localhost:${(this.server.address() as AddressInfo).port}`;
    this.passkey = await Passkey.create({ rpId: "localhost", origin: this.url });
    this.other = await Passkey.create({ rpId: "localhost", origin: this.url });
    this.day = await DayKey.create();
  }

  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }

  /** The person signs a command and the receiver queues it for the machine (`hold`:
   *  signed only, so several can be enqueued together and arrive in one poll). */
  async send(
    fields: Record<string, unknown>,
    o: {
      confirm?: boolean;
      expiresInMs?: number;
      tamper?: (c: string) => string;
      as?: Passkey | DeviceKeySim;
      hold?: boolean;
    } = {},
  ): Promise<Queued> {
    const now = Date.now();
    const cmd = commandStr({ machine: this.machine, iat: now, nonce: nonce(), ...fields });
    let signed: { cmd: string; csig?: string; grant?: unknown; confirm?: unknown };
    const pk = o.as ?? this.passkey;
    if (pk instanceof DeviceKeySim) {
      // An app's device key: its signature over the device message (CONTROL.md §3.2).
      if (o.confirm) signed = { cmd, confirm: await pk.sign("confirm", await sha256(cmd)) };
      else {
        const grant = await this.day.deviceGrant(pk, { iat: now - 60_000, exp: now + 3600_000 });
        signed = { cmd, csig: await this.day.sign(cmd), grant };
      }
    } else if (o.confirm) signed = { cmd, confirm: await pk.assert(await sha256(cmd)) };
    else {
      const grant = await this.day.grant(pk, { iat: now - 60_000, exp: now + 3600_000 });
      signed = { cmd, csig: await this.day.sign(cmd), grant };
    }
    if (o.tamper) signed.cmd = o.tamper(signed.cmd);
    const q: Queued = {
      id: ulid(),
      ...signed,
      at: new Date(now).toISOString(),
      expires_at: new Date(now + (o.expiresInMs ?? 3600_000)).toISOString(),
    };
    if (!o.hold) this.enqueue(q);
    return q;
  }

  /** The receiver has news on a topic: held for the machine when its last hello allows it. */
  notify(input: Partial<ControlNotice> & { id: string }): OfferResult {
    const now = Date.now();
    const r = offer(
      this.notices,
      {
        topic: "acme/tasks",
        event: "record.updated",
        subject: "X-001",
        at: new Date(now).toISOString(),
        expires_at: new Date(now + 3600_000).toISOString(),
        ...input,
      },
      now,
    );
    this.notices = r.m;
    for (const w of this.waiters.splice(0)) w();
    return r.result;
  }

  /** The final ack a notice got (the latest that is not `taken`). */
  noticeFinal(id: string): Record<string, unknown> | undefined {
    return this.noticeAcks.filter((a) => a.id === id && a.outcome !== "taken").at(-1);
  }

  async waitNotice(id: string, ms = 10_000): Promise<Record<string, unknown>> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const a = this.noticeFinal(id);
      if (a) return a;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no final notice ack for ${id}; acks: ${JSON.stringify(this.noticeAcks)}`);
  }

  private noticesNow(): unknown[] {
    if (this.rawNotices) return this.rawNotices;
    const r = forPoll(this.notices, Date.now());
    this.notices = r.m;
    return r.notices;
  }

  enqueue(q: Queued): void {
    const list = this.queue.get(this.machine) ?? [];
    list.push(q);
    this.queue.set(this.machine, list);
    for (const w of this.waiters.splice(0)) w();
  }

  private waiters: (() => void)[] = [];

  finalAck(id: string): Record<string, unknown> | undefined {
    return this.acks.find((a) => a.id === id && a.outcome !== "taken" && a.outcome !== "progress");
  }

  /** The `progress` acks for one message, in the order they came. */
  progress(id: string): Record<string, unknown>[] {
    return this.acks.filter((a) => a.id === id && a.outcome === "progress");
  }

  async waitAck(id: string, ms = 10_000): Promise<Record<string, unknown>> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const a = this.finalAck(id);
      if (a) return a;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no final ack for ${id}; acks: ${JSON.stringify(this.acks)}`);
  }

  private pending(): Queued[] {
    const now = Date.now();
    const list = (this.queue.get(this.machine) ?? []).filter((q) => Date.parse(q.expires_at) > now);
    this.queue.set(this.machine, list);
    return list.filter(
      (q) =>
        (!q.takenAt || now - q.takenAt > 35 * 60_000) && (!q.servedAt || now - q.servedAt >= this.redeliverAfterMs),
    );
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    let b = "";
    for await (const c of req) b += c;
    try {
      return JSON.parse(b || "{}");
    } catch {
      return {};
    }
  }

  private async route(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const u = new URL(req.url ?? "/", this.url);
    const auth = req.headers.authorization ?? "";
    const send = (status: number, j?: unknown) => {
      res.writeHead(status, j ? { "content-type": "application/json" } : {});
      res.end(j ? JSON.stringify(j) : "");
    };
    const machineAuth = auth === `Bearer ${this.token}`;
    const sinkAuth = auth === `Bearer ${this.sinkToken}`;
    if (u.pathname === "/.well-known/sessionpipe" && this.wellKnownStatus !== 200) return send(this.wellKnownStatus);
    if (u.pathname === "/.well-known/sessionpipe")
      return send(200, {
        protocol: [1],
        max_tier: 2,
        capabilities: ["events", "control"],
        auth: ["bearer"],
        endpoints: { events: "/api/sessionpipe/v1/events", control: "/api/sessionpipe/v1/control" },
        batch: { max_events: 50, max_bytes: 262144 },
        control: {
          wait_max_s: 25,
          ...(this.openPairing ? { open_pairing: true } : {}),
          ...(this.sessionTools !== undefined ? { session_tools: this.sessionTools } : {}),
          signing: { rp_id: "localhost", algs: [-7, -257] },
        },
      });
    const base = "/api/sessionpipe/v1/control";
    if (u.pathname === `${base}/pair` && req.method === "POST") {
      const b = await this.body(req);
      this.pairs.push(b);
      if (!sinkAuth) {
        if (!this.openPairing || auth || typeof b.poll_key !== "string") return send(401);
        this.pollKey = b.poll_key;
      }
      const stale = this.expireFirst && this.codesIssued++ === 0;
      return send(201, {
        machine: this.machine,
        code: stale ? "PAIR-STALE" : this.pairCode,
        url: `${this.url}/pair/${this.pairCode}`,
        check: "123456",
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      });
    }
    if (u.pathname === `${base}/pair` && req.method === "GET") {
      const open = this.pollKey !== null && auth === `Bearer ${this.pollKey}`;
      if (!sinkAuth && !open) return send(401);
      if (u.searchParams.get("code") === "PAIR-STALE") return send(200, { status: "expired" });
      if (u.searchParams.get("code") !== this.pairCode) return send(404);
      if (!this.paired) return send(200, { status: "pending" });
      const proof = await this.passkey.enroll(this.machine, this.pairCode);
      const key = this.handKey === "same" ? this.passkey.key : this.other.key;
      return send(200, {
        status: "paired",
        key,
        proof,
        token: this.token,
        ...(open ? { sink_token: "sink_from_pairing_0123456789", account: "@fake on localhost" } : {}),
      });
    }
    if (!u.pathname.startsWith(base)) return send(404);
    if (!machineAuth) return send(401);
    if (u.pathname.startsWith(`${base}/files/`) && req.method === "GET") return this.serveFile(u, req, res);
    if (u.pathname === `${base}/hello`) {
      const b = await this.body(req);
      this.hellos.push(b);
      this.notices = onHello(this.notices, b);
      return send(204);
    }
    if (u.pathname === `${base}/notices/ack` && req.method === "POST") {
      const b = (await this.body(req)) as { acks?: Record<string, unknown>[] };
      this.noticeAcks.push(...(Array.isArray(b.acks) ? b.acks : []));
      if (this.noticeAckStatus === 0) {
        req.socket.destroy();
        return;
      }
      if (this.noticeAckStatus !== 202) return send(this.noticeAckStatus);
      const r = onAcks(this.notices, b, Date.now());
      this.notices = r.m;
      return send(r.ok ? 202 : 400);
    }
    if (u.pathname === `${base}/ack`) {
      const b = (await this.body(req)) as { acks?: Record<string, unknown>[] };
      for (const a of b.acks ?? []) {
        this.acks.push(a);
        if (a.outcome === "progress") continue;
        const list = this.queue.get(this.machine) ?? [];
        const q = list.find((x) => x.id === a.id);
        if (!q) continue;
        if (a.outcome === "taken") q.takenAt = Date.now();
        else list.splice(list.indexOf(q), 1);
      }
      return send(202);
    }
    if (u.pathname === `${base}/off`) {
      this.offCalled = true;
      return send(204);
    }
    if (u.pathname === base && req.method === "GET") {
      if (u.searchParams.get("machine") !== this.machine) return send(404);
      this.polls.push(Date.now());
      const wait = Math.min(Number(u.searchParams.get("wait") ?? 25), 25) * 1000;
      const until = Date.now() + wait;
      for (;;) {
        const p = this.pending();
        const notices = this.noticesNow();
        if (p.length || notices.length) {
          for (const q of p) q.servedAt = Date.now();
          return send(200, {
            messages: p.map(({ takenAt: _t, servedAt: _s, ...q }) => q),
            ...(notices.length ? { notices } : {}),
          });
        }
        if (Date.now() >= until || req.destroyed) return send(204);
        await new Promise<void>((r) => {
          const t = setTimeout(r, Math.min(until - Date.now(), 50));
          this.waiters.push(() => {
            clearTimeout(t);
            r();
          });
        });
      }
    }
    return send(404);
  }

  private async serveFile(u: URL, req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const base = "/api/sessionpipe/v1/control/files/";
    const h = decodeURIComponent(u.pathname.slice(base.length));
    this.fileGets.push(h);
    const f = this.files.get(h);
    if (!f) {
      res.writeHead(404);
      res.end();
      return;
    }
    const gone = new Promise<void>((r) => req.once("close", () => r()));
    this.lastFileSent = 0;
    if (this.fileFailures > 0) {
      this.fileFailures--;
      res.writeHead(503);
      res.end("busy");
      return;
    }
    switch (this.fileMode) {
      case "error":
        res.writeHead(500);
        res.end("boom");
        return;
      case "stall-headers":
        await gone;
        return;
      case "stall-body":
        res.writeHead(200, { "content-type": f.type });
        res.flushHeaders();
        await gone;
        return;
      case "chunked": {
        res.writeHead(200, { "content-type": f.type });
        for (let i = 0; i < f.bytes.length && !res.destroyed; i += 65_536) {
          const chunk = f.bytes.subarray(i, i + 65_536);
          if (!res.write(Buffer.from(chunk))) await new Promise((r) => res.once("drain", r).once("close", r));
          if (!res.destroyed) this.lastFileSent += chunk.length;
          await new Promise((r) => setTimeout(r, 1));
        }
        res.end();
        return;
      }
      default:
        res.writeHead(200, { "content-type": f.type, "content-length": String(f.bytes.length) });
        res.end(Buffer.from(f.bytes));
        this.lastFileSent = f.bytes.length;
    }
  }
}
