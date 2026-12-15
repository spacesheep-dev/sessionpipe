// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { capTail, filterEvent, fitText, TYPE_TIER } from "../src/privacy/filter.js";
import { hashMachine } from "../src/privacy/pii.js";
import { REDACTED, redactSecrets } from "../src/privacy/secrets.js";
import type { Event, Tier } from "../src/types.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const base = (over: Partial<Event> & { data?: Record<string, unknown> }): Event => ({
  protocol: 1,
  id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  type: "tool.ended",
  time: "2026-09-28T00:00:00.000Z",
  tier: 3,
  harness: { name: "codex", event: "PostToolUse" },
  session: { id: "s1", seq: 4, machine: "misha-air", cwd: "~/x", account_id: "acct-1" },
  privacy: { rulesets: [], pii: false },
  data: { tool: "Bash", call_id: "c1", ok: true, input: { command: "export DB_PASSWORD=hunter2" }, output: "ok" },
  ...over,
});

describe("filterEvent", () => {
  it("drops a type above the tier", () => {
    expect(filterEvent(base({}), 0, false)).toBeNull();
    expect(
      filterEvent(
        base({ type: "turn.transcript", data: { turn: 1, user: "u", assistant: "a", at: "2026-09-28T00:00:00.000Z" } }),
        1,
        false,
      ),
    ).toBeNull();
  });
  it("keeps only the allowlisted data keys per tier", () => {
    const t1 = filterEvent(base({}), 1, false)!;
    expect(Object.keys(t1.data).sort()).toEqual(["call_id", "ok", "tool"]);
    const t3 = filterEvent(base({}), 3, false)!;
    expect(Object.keys(t3.data).sort()).toEqual(["call_id", "input", "ok", "output", "tool"]);
  });
  it("a turn's end keeps its background count at tier 0, and its error only from tier 1", () => {
    const end = base({
      type: "turn.ended",
      harness: { name: "claude-code", event: "Stop" },
      data: { turn_id: "p1", reason: "stop", background: 2, error: "overloaded" },
    });
    expect(filterEvent(end, 0, false)!.data).toEqual({ turn_id: "p1", reason: "stop", background: 2 });
    expect(filterEvent(end, 1, false)!.data).toEqual({
      turn_id: "p1",
      reason: "stop",
      background: 2,
      error: "overloaded",
    });
  });
  it("a subagent's end keeps the background count it restates (PROTOCOL.md §4, #153)", () => {
    const end = base({
      type: "subagent.ended",
      harness: { name: "claude-code", event: "SubagentStop" },
      data: { agent_id: "a1", agent_type: "Explore", background: 0 },
    });
    expect(filterEvent(end, 0, false)).toBeNull();
    expect(filterEvent(end, 1, false)!.data).toEqual({ agent_id: "a1", agent_type: "Explore", background: 0 });
  });
  it("redacts above tier 0 and records the ruleset", () => {
    const t3 = filterEvent(base({}), 3, false)!;
    expect((t3.data.input as { command: string }).command).toBe(`export DB_PASSWORD=${REDACTED}`);
    expect(t3.privacy).toEqual({ rulesets: ["secrets@1"], pii: false });
    const t0 = filterEvent(base({ type: "session.started", data: { source: "startup" } }), 0, false)!;
    expect(t0.privacy.rulesets).toEqual([]);
  });
  it("pii@1 hashes the machine, drops account_id, rewrites home", () => {
    const e = filterEvent(
      base({
        type: "attention.needed",
        data: { attention_id: "a", kind: "permission", message: "mail bob@example.com at /Users/misha/x" },
      }),
      1,
      true,
      { home: "/Users/misha" },
    )!;
    expect(e.session.machine).toHaveLength(8);
    expect(e.session.account_id).toBeUndefined();
    expect(e.data.message).toBe("mail [email] at ~/x");
    expect(e.privacy).toEqual({ rulesets: ["secrets@1", "pii@1"], pii: true });
    // The account a pooled session's numbers belong to is the same identifier: dropped too.
    const limits = base({
      type: "limits.observed",
      data: { windows: [{ id: "five_hour", used_percent: 40 }], plan: "max", account_id: "acct-2" },
    });
    expect(filterEvent(limits, 1, false)!.data.account_id).toBe("acct-2");
    expect(filterEvent(limits, 1, true)!.data).toEqual({
      windows: [{ id: "five_hour", used_percent: 40 }],
      plan: "max",
    });
  });
  it("keeps an unknown type whole", () => {
    const e = filterEvent(base({ type: "x.y", data: { anything: 1 } }), 0, false)!;
    expect(e.data).toEqual({ anything: 1 });
  });
  it("caps transcript sides", () => {
    const e = filterEvent(
      base({
        type: "turn.transcript",
        data: { turn: 1, user: "u".repeat(30_000), assistant: "a", at: "2026-09-28T00:00:00.000Z" },
      }),
      2,
      false,
    )!;
    expect((e.data.user as string).length).toBe(20_001);
  });
});

/** PROTOCOL.md §4: the data keys each type carries, per tier (cumulative). */
const SPEC: Record<string, Partial<Record<Tier, string[]>>> = {
  "session.started": { 0: ["source"] },
  "session.heartbeat": {},
  "session.ended": { 0: ["reason"] },
  "session.backfill": { 0: ["started_at", "last_at", "turns"] },
  "session.forgotten": {},
  "turn.started": { 0: ["turn_id", "submitted_by", "injected"], 1: ["prompt_chars"] },
  "turn.ended": { 0: ["turn_id", "reason", "ms", "background"], 1: ["error"] },
  "turn.transcript": { 2: ["turn", "user", "assistant", "at", "injected"] },
  "turn.progress": { 2: ["turn", "user", "assistant", "at", "injected"] },
  "tool.started": { 1: ["tool", "call_id", "turn_id", "agent_id"], 3: ["input"] },
  "tool.ended": { 1: ["tool", "call_id", "turn_id", "agent_id", "ms", "ok", "error"], 3: ["input", "output"] },
  "files.changed": { 1: ["paths"] },
  "attention.needed": { 0: ["attention_id", "kind"], 1: ["tool", "message", "agent_id"] },
  "attention.cleared": { 0: ["attention_id", "how"] },
  "subagent.started": { 1: ["agent_id", "agent_type"] },
  "subagent.ended": { 1: ["agent_id", "agent_type", "background"] },
  "context.compacted": { 1: ["trigger"] },
  "limits.observed": { 1: ["windows", "plan", "account_id"] },
  "delegation.started": { 0: ["ask_id", "via", "harness", "to"], 1: ["text"] },
  "delegation.ended": { 0: ["ask_id", "to", "ok", "ms", "error", "relayed"], 2: ["reply"] },
};
/** Every key any type carries, plus one the spec never names. */
const EVERY_KEY: Record<string, unknown> = {
  source: "startup",
  reason: "stop",
  started_at: "2026-09-28T00:00:00.000Z",
  last_at: "2026-09-28T00:00:00.000Z",
  turns: 3,
  turn_id: "t1",
  prompt_chars: 12,
  ms: 5,
  background: 2,
  error: "boom",
  turn: 1,
  user: "u",
  assistant: "a",
  at: "2026-09-28T00:00:00.000Z",
  tool: "Bash",
  call_id: "c1",
  agent_id: "ag",
  input: { x: 1 },
  output: "o",
  ok: true,
  paths: ["a.ts"],
  attention_id: "at1",
  kind: "permission",
  message: "m",
  how: "answered",
  agent_type: "x",
  trigger: "auto",
  submitted_by: "loop_wakeup",
  injected: true,
  windows: [{ id: "five_hour", used_percent: 23.5 }],
  plan: "max",
  account_id: "acct-2",
  ask_id: "01K6ABCXYZ0123456789ABCDEF",
  via: "ask",
  harness: "codex",
  to: "codex:0199a",
  text: "review this",
  relayed: "delivered",
  reply: "r",
  extra: "never sent",
};
const TIERS: Tier[] = [0, 1, 2, 3];

describe("filterEvent: the allowlist is the spec's table (PRIVACY.md §1)", () => {
  it("knows exactly the spec's types", () => {
    expect(Object.keys(TYPE_TIER).sort()).toEqual([...Object.keys(SPEC), "native"].sort());
  });
  for (const type of Object.keys(SPEC)) {
    it(`${type}: dropped below its tier, then exactly the named keys, never one the spec omits`, () => {
      for (const tier of TIERS) {
        const out = filterEvent(base({ type, data: EVERY_KEY }), tier, false);
        if ((TYPE_TIER[type] as Tier) > tier) {
          expect(out, `${type} at ${tier}`).toBeNull();
          continue;
        }
        const want = TIERS.filter((t) => t <= tier).flatMap((t) => SPEC[type]?.[t] ?? []);
        expect(out, `${type} at ${tier}`).not.toBeNull();
        expect(Object.keys(out!.data).sort(), `${type} at ${tier}`).toEqual(want.sort());
        expect(out!.tier).toBe(tier);
        expect(out!.type).toBe(type);
      }
    });
  }
  it("a higher tier only adds keys, never removes one", () => {
    for (const type of Object.keys(SPEC))
      for (let t = 0; t < 3; t++) {
        const lo = filterEvent(base({ type, data: EVERY_KEY }), t as Tier, false);
        const hi = filterEvent(base({ type, data: EVERY_KEY }), (t + 1) as Tier, false)!;
        if (lo) for (const k of Object.keys(lo.data)) expect(hi.data).toHaveProperty(k);
      }
  });
  it("native is tier 3 only and goes through whole", () => {
    for (const tier of [0, 1, 2] as Tier[])
      expect(filterEvent(base({ type: "native", data: EVERY_KEY }), tier, false)).toBeNull();
    expect(filterEvent(base({ type: "native", data: EVERY_KEY }), 3, false)!.data).toEqual(EVERY_KEY);
  });
  it("never answers above the sink's tier, whatever the event claimed", () => {
    for (const tier of TIERS)
      for (const claimed of TIERS) {
        const out = filterEvent(
          base({ type: "session.started", tier: claimed, data: { source: "startup" } }),
          tier,
          false,
        )!;
        expect(out.tier).toBe(tier);
      }
  });
  it("only the session fields the spec names survive", () => {
    const out = filterEvent(
      base({
        session: {
          id: "s",
          seq: 1,
          machine: "m",
          email: "x@y.z",
          attended: false,
          parent_id: null,
          launched_by: "codex:l",
          delegated_by: "claude-code:d",
          triggered_by: "card-todo",
        } as Event["session"],
      }),
      3,
      false,
    )!;
    expect(out.session).toEqual({
      id: "s",
      seq: 1,
      machine: "m",
      attended: false,
      parent_id: null,
      launched_by: "codex:l",
      delegated_by: "claude-code:d",
      triggered_by: "card-todo",
    });
  });
  it("is idempotent without pii", () => {
    for (const type of Object.keys(SPEC))
      for (const tier of TIERS) {
        const once = filterEvent(base({ type, data: EVERY_KEY }), tier, false);
        if (once) expect(filterEvent(once, tier, false)).toEqual(once);
      }
  });
});

describe("filterEvent: pii@1 runs only when opted in", () => {
  const fx = JSON.parse(readFileSync(path.join(root, "conformance/redaction/pii.json"), "utf8")) as {
    cases: { name: string; in: string; out: string; home?: string }[];
  };
  const transcript = (user: string) =>
    base({ type: "turn.transcript", data: { turn: 1, user, assistant: "a", at: "2026-09-28T00:00:00.000Z" } });
  for (const c of fx.cases) {
    it(c.name, () => {
      expect(redactSecrets(c.in), "the vector carries no secret").toBe(c.in);
      const opts = c.home === undefined ? {} : { home: c.home };
      const off = filterEvent(transcript(c.in), 2, false, opts)!;
      expect(off.data.user).toBe(c.in);
      expect(off.session.account_id).toBe("acct-1");
      expect(off.privacy).toEqual({ rulesets: ["secrets@1"], pii: false });
      const on = filterEvent(transcript(c.in), 2, true, opts)!;
      expect(on.data.user).toBe(c.out);
      expect(on.privacy).toEqual({ rulesets: ["secrets@1", "pii@1"], pii: true });
    });
  }
  it("at tier 0 pii@1 still reduces the session block, and secrets@1 does not run", () => {
    const e = filterEvent(base({ type: "session.started", data: { source: "startup" } }), 0, true)!;
    expect(e.session.machine).toBe(hashMachine("misha-air"));
    expect(e.session.account_id).toBeUndefined();
    expect(e.privacy).toEqual({ rulesets: ["pii@1"], pii: true });
    const bare = filterEvent(base({ type: "session.started", session: { id: "s", seq: 0 }, data: {} }), 0, true)!;
    expect(bare.session).toEqual({ id: "s", seq: 0 });
    // Who attends a session is tier 0, and pii@1 leaves it alone.
    const att = filterEvent(
      base({ type: "session.started", session: { id: "s", seq: 0, attended: false }, data: {} }),
      0,
      true,
    )!;
    expect(att.session).toEqual({ id: "s", seq: 0, attended: false });
  });
});

describe("filterEvent: links that carry a key", () => {
  it("a tier-2 prompt keeps both links, each without its key", () => {
    const boardKey = "AbCdEfGhIjKlMnOpQrStUv";
    const signature = "0123456789abcdef0123456789abcdef";
    const user = [
      "Look at the 2 attached pictures:",
      `http://192.0.2.10:7461/attachments/01M7P7707DCXFRRZDA7VSGD62J.png?k=${boardKey}`,
      `https://example.com/talk-files/o1/9f2c1e0a7b.png?e=1795139368424&k=${signature}`,
    ].join("\n");
    const e = filterEvent(
      base({
        type: "turn.transcript",
        harness: { name: "claude-code", event: "Stop" },
        data: { turn: 1, user, assistant: "Both are cats.", at: "2026-09-28T00:00:00.000Z" },
      }),
      2,
      false,
    )!;
    expect(e.data.user).toBe(
      [
        "Look at the 2 attached pictures:",
        `http://192.0.2.10:7461/attachments/01M7P7707DCXFRRZDA7VSGD62J.png?k=${REDACTED}`,
        `https://example.com/talk-files/o1/9f2c1e0a7b.png?e=1795139368424&k=${REDACTED}`,
      ].join("\n"),
    );
    expect(JSON.stringify(e)).not.toContain(boardKey);
    expect(JSON.stringify(e)).not.toContain(signature);
    expect(e.privacy.rulesets).toEqual(["secrets@1"]);
  });
});

// No UTF-16 unit that is half of a pair: what String.prototype.isWellFormed says, which the
// build's lib does not type.
const wellFormed = (s: string): string | true =>
  /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")) ? "lone surrogate" : true;

describe("filterEvent: caps", () => {
  it("tool input and output: a string or an object over 64 KB is cut, anything else passes as is", () => {
    const big = { blob: "x".repeat(70_000) };
    const e = filterEvent(base({ data: { tool: "Bash", input: big, output: "y".repeat(70_000) } }), 3, false)!;
    expect(typeof e.data.input).toBe("string");
    expect((e.data.input as string).length).toBe(64 * 1024 + 1);
    expect((e.data.input as string).startsWith('{"blob":"xxx')).toBe(true);
    expect((e.data.output as string).length).toBe(64 * 1024 + 1);
    const small = filterEvent(base({ data: { tool: "Bash", input: { a: 1 }, output: 5 } }), 3, false)!;
    expect(small.data.input).toEqual({ a: 1 });
    expect(small.data.output).toBe(5);
  });
  it("a string under a secret-named key in tool input is redacted at tier 3, whatever the input's size (#206)", () => {
    // A value with a quote in it, and one longer than the text rule reads: over 64 KB the
    // input becomes text, so it is redacted while it still has its keys.
    const long = "Kq7mZx81".repeat(50);
    const login = { api_key: "Zx81kfjQ02mmAq", password: 'Ab"Hunter2xyz9', private_key: long, user: "sam" };
    const at3 = (key: "input" | "output", value: unknown) =>
      JSON.stringify(
        filterEvent(base({ type: "tool.ended", data: { tool: "login", ok: true, [key]: value } }), 3, false)!.data[key],
      );
    const kept = `{"api_key":"${REDACTED}","password":"${REDACTED}","private_key":"${REDACTED}","user":"sam"`;
    for (const key of ["input", "output"] as const) {
      expect(at3(key, login)).toBe(`${kept}}`);
      const over = JSON.parse(at3(key, { ...login, pad: "x".repeat(70_000) })) as string;
      expect(over.startsWith(`${kept},"pad":"xxx`)).toBe(true);
      expect(over).toHaveLength(64 * 1024 + 1);
    }
  });
  it("a running turn's reply keeps its end; an attention message is cut at 200", () => {
    const reply = `${"a".repeat(10)}${"b".repeat(30_000)}`;
    const p = filterEvent(
      base({ type: "turn.progress", data: { turn: 1, user: "u", assistant: reply, at: "2026-09-28T00:00:00.000Z" } }),
      2,
      false,
    )!;
    expect(p.data.assistant).toBe(`…${"b".repeat(19_999)}`);
    const t = filterEvent(
      base({ type: "turn.transcript", data: { turn: 1, user: "u", assistant: reply, at: "2026-09-28T00:00:00.000Z" } }),
      2,
      false,
    )!;
    expect(t.data.assistant).toBe(`${"a".repeat(10)}${"b".repeat(19_990)}…`);
    const a = filterEvent(
      base({ type: "attention.needed", data: { attention_id: "a", kind: "permission", message: "m".repeat(300) } }),
      1,
      false,
    )!;
    expect(a.data.message).toBe(`${"m".repeat(200)}…`);
  });
  it("an ask's text is cut at 200 and its reply at 20 000, each at the tier that carries it", () => {
    const started = filterEvent(
      base({
        type: "delegation.started",
        data: { ask_id: "01K6ABCXYZ0123456789ABCDEF", via: "ask", harness: "codex", text: "t".repeat(300) },
      }),
      1,
      false,
    )!;
    expect(started.data.text).toBe(`${"t".repeat(200)}…`);
    const ended = filterEvent(
      base({
        type: "delegation.ended",
        data: { ask_id: "01K6ABCXYZ0123456789ABCDEF", ok: true, ms: 5, reply: "r".repeat(30_000) },
      }),
      2,
      false,
    )!;
    expect((ended.data.reply as string).length).toBe(20_001);
    expect(filterEvent(base({ type: "delegation.ended", data: ended.data }), 1, false)!.data).not.toHaveProperty(
      "reply",
    );
  });
  it("capTail", () => {
    expect(capTail("abc", 5)).toBe("abc");
    expect(capTail("abcdef", 4)).toBe("…def");
  });
  it("a cut never leaves half of an astral character: head caps drop a high surrogate at the end", () => {
    const smile = "\u{1F600}"; // two UTF-16 units
    const straddle = `${"a".repeat(199)}${smile}tail`; // the pair spans units 199 and 200
    const t = filterEvent(
      base({ type: "attention.needed", data: { attention_id: "a", kind: "permission", message: straddle } }),
      1,
      false,
    )!;
    expect(t.data.message).toBe(`${"a".repeat(199)}…`);
    expect(wellFormed(t.data.message as string)).toBe(true);
    // the whole character fits: it stays; a BMP or ASCII unit at the boundary is cut as before
    expect(fitText("attention.needed", { message: `${"a".repeat(198)}${smile}tail` }).message).toBe(
      `${"a".repeat(198)}${smile}…`,
    );
    expect(fitText("attention.needed", { message: `${"a".repeat(200)}${smile}` }).message).toBe(`${"a".repeat(200)}…`);
    // a unit just above the high-surrogate range (U+E000) is a plain character
    expect(fitText("attention.needed", { message: `${"a".repeat(199)}\uE000${"b".repeat(5)}` }).message).toBe(
      `${"a".repeat(199)}\uE000…`,
    );
    // a unit just below it (U+D7FF) is too
    expect(fitText("attention.needed", { message: `${"a".repeat(199)}\uD7FF${"b".repeat(5)}` }).message).toBe(
      `${"a".repeat(199)}\uD7FF…`,
    );
  });
  it("a structured input cut at 64 KB does not split an astral character in its JSON text", () => {
    const smile = "\u{1F600}";
    // `{"k":"` is 6 units, so the pair starts at unit 65535 and its low half is the first unit past the cap
    const input = { k: `${"a".repeat(64 * 1024 - 7)}${smile}${"b".repeat(10)}` };
    const e = filterEvent(base({ data: { tool: "Bash", input } }), 3, false)!;
    expect(typeof e.data.input).toBe("string");
    expect(wellFormed(e.data.input as string)).toBe(true);
    expect((e.data.input as string).endsWith("aa…")).toBe(true);
    expect((e.data.input as string).length).toBe(64 * 1024); // 65 535 units and the ellipsis
  });
  it("capTail keeps the end without starting on the low half of an astral character", () => {
    const smile = "\u{1F600}";
    // 12 units, max 11: the tail would start inside the pair
    expect(capTail(`c${smile}${"b".repeat(9)}`, 11)).toBe(`…${"b".repeat(9)}`);
    expect(wellFormed(capTail(`c${smile}${"b".repeat(9)}`, 11))).toBe(true);
    // the tail starts on the high half: the whole character stays
    expect(capTail(`cc${smile}${"b".repeat(9)}`, 12)).toBe(`…${smile}${"b".repeat(9)}`);
    // units just above (U+E000) and just below (U+D7FF) the surrogate ranges are plain characters
    expect(capTail("a\uE000bbb", 4)).toBe("…bbb");
    expect(capTail("aa\uE000bbb", 5)).toBe("…\uE000bbb");
    expect(capTail("a\uD7FFbbb", 4)).toBe("…bbb");
    expect(capTail("aa\uD7FFbbb", 5)).toBe("…\uD7FFbbb");
  });
});
