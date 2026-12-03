// SPDX-License-Identifier: Apache-2.0
// `sessionpipe control pair` against a scripted receiver (CONTROL.md §2): discovery,
// every answer a pairing poll can get, renewal, a second key for a paired receiver,
// `control off` and `control keys remove`; then the service files for each platform,
// written for real and started through a stand-in launchctl / systemctl.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceKeySim, Passkey } from "../../core/test/helpers/authenticator.js";
import {
  discover,
  ensureLinger,
  installService,
  managerName,
  off,
  type PairOptions,
  pair,
  placeService,
  removeKey,
  serviceEnv,
  serviceFiles,
  uninstallService,
  withoutInherit,
} from "../src/control/pair.js";
import { readControl, writeControl } from "../src/control/store.js";
import { Refusal } from "../src/refusal.js";
import { makeUi } from "../src/style.js";

// The build bakes the version in; here it is what the receiver must be told.
vi.hoisted(() => {
  (globalThis as { __SESSIONPIPE_VERSION__?: string }).__SESSIONPIPE_VERSION__ = "9.9.9";
});
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
}));
const core = vi.hoisted(() => ({ accounts: vi.fn((): { harness: string; id: string; email?: string }[] => []) }));
vi.mock("@sessionpipe/core", async (original) => ({
  ...(await original<typeof import("@sessionpipe/core")>()),
  claudeAccounts: core.accounts,
  drivableHarnesses: () => ["claude-code"],
}));

const RP = "rx.test";
const URL_ = `https://${RP}`;
const CONTROL = `${URL_}/api/sessionpipe/v1/control`;
const MACHINE = "m_scripted000000000001";

type Answer = { status: number; body?: unknown; raw?: string } | Error;

/** A receiver as a list of answers: the well-known, then POST /pair and GET /pair in turn. */
class Scripted {
  wellKnown: Answer = {
    status: 200,
    body: {
      capabilities: ["events", "control"],
      endpoints: { events: "/api/sessionpipe/v1/events", control: "/api/sessionpipe/v1/control" },
      control: { signing: { rp_id: RP }, open_pairing: false },
    },
  };
  posts: Answer[] = [];
  gets: Answer[] = [];
  readonly seen: { method: string; url: string; auth: string | null; body: unknown }[] = [];
  fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    this.seen.push({
      method,
      url,
      auth: new Headers(init?.headers).get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    const next = url.endsWith("/.well-known/sessionpipe")
      ? this.wellKnown
      : (method === "POST" ? this.posts : this.gets).shift();
    if (!next) throw new Error(`unscripted ${method} ${url}`);
    if (next instanceof Error) throw next;
    if (next.raw !== undefined) return new Response(next.raw, { status: next.status });
    return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status });
  };
}

/** A well-known file whose receiver shows inherit mode as that (CONTROL.md §2). */
const knowsInherit: Answer = {
  status: 200,
  body: {
    capabilities: ["events", "control"],
    endpoints: { events: "/api/sessionpipe/v1/events", control: "/api/sessionpipe/v1/control" },
    control: { signing: { rp_id: RP }, open_pairing: false, inherit: true },
  },
};

let tmp: string;
let env: NodeJS.ProcessEnv;
let rx: Scripted;
let passkey: Passkey;
let out: string[];
const said = () => out.join("\n");

const started = (over: Record<string, unknown> = {}): Answer => ({
  status: 201,
  body: {
    machine: MACHINE,
    code: "CODE-1",
    url: `${URL_}/pair/CODE-1`,
    check: "123456",
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    ...over,
  },
});
async function paired(over: Record<string, unknown> = {}, pk = passkey, code = "CODE-1"): Promise<Answer> {
  return {
    status: 200,
    body: { status: "paired", key: pk.key, proof: await pk.enroll(MACHINE, code), token: "machine-token", ...over },
  };
}
function opts(over: Partial<PairOptions> = {}): PairOptions {
  return {
    url: URL_,
    token: "sink-token",
    folders: [tmp],
    mode: "safe",
    name: "box",
    out: (s) => out.push(s),
    fetch: rx.fetch,
    sleep: async () => {},
    env,
    harnesses: ["claude-code"],
    accounts: [],
    ...over,
  };
}

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sp-pair-")));
  env = { SESSIONPIPE_CONFIG: path.join(tmp, "config", "config.json"), SESSIONPIPE_STATE: path.join(tmp, "state") };
  rx = new Scripted();
  passkey = await Passkey.create({ rpId: RP, origin: URL_ });
  out = [];
  core.accounts.mockReset().mockReturnValue([]);
  vi.mocked(execFileSync).mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(tmp, { recursive: true, force: true });
});

describe("discovery", () => {
  it("needs a well-known file that lists control and its signing rp id", async () => {
    rx.wellKnown = { status: 404 };
    await expect(discover(URL_, rx.fetch)).rejects.toThrow(`${URL_} has no sessionpipe well-known file (HTTP 404)`);
    rx.wellKnown = { status: 200, body: { capabilities: ["events"], endpoints: { control: "/c" } } };
    await expect(discover(URL_, rx.fetch)).rejects.toThrow("doesn't serve control yet");
    rx.wellKnown = {
      status: 200,
      body: {
        capabilities: ["control"],
        endpoints: { control: "https://api.rx.test/control" },
        control: { signing: { rp_id: RP } },
      },
    };
    expect(await discover(`${URL_}/`, rx.fetch)).toEqual({
      control: "https://api.rx.test/control",
      rpId: RP,
      open: false,
      inherit: false,
      events: null,
    });
  });
});

describe("pairing (CONTROL.md §2)", () => {
  it("tells the receiver who this machine is, prints the link and digits, and trusts the key its proof vouches for", async () => {
    rx.posts = [started({ check: "ABC-DEF", expires_at: "soon" })];
    rx.gets = [{ status: 200, body: { status: "pending" } }, await paired()];
    const cfg = await pair(opts({ accounts: [{ harness: "claude-code", id: "acct", email: "a@x.io" }] }));
    expect(rx.seen[1]).toMatchObject({
      method: "POST",
      url: `${CONTROL}/pair`,
      auth: "Bearer sink-token",
      body: {
        name: "box",
        harnesses: ["claude-code"],
        modes: ["waiter", "turn", "resume", "fork"],
        version: "9.9.9",
        folders: [tmp],
        mode: "safe",
        accounts: [{ harness: "claude-code", id: "acct", email: "a@x.io" }],
      },
    });
    expect(rx.seen[1]?.body).not.toHaveProperty("poll_key");
    expect(rx.seen[2]).toMatchObject({ url: `${CONTROL}/pair?code=CODE-1`, auth: "Bearer sink-token" });
    // Digits that aren't six digits are shown as they came; no expiry given means ten minutes.
    expect(said()).toContain("The page shows these digits too: ABC-DEF");
    // One computer, one key: nothing about pairing several.
    expect(said()).not.toContain("Pairing several");
    expect(said()).toContain("good for 10 minutes");
    expect(said()).toContain("names your Claude Code account: a@x.io");
    expect(said()).not.toContain("Approved by");
    expect(cfg.receivers[0]).toMatchObject({
      url: URL_,
      control: CONTROL,
      rpId: RP,
      machine: MACHINE,
      token: "machine-token",
    });
    expect(readControl(env)?.receivers[0]?.keys.map((k) => k.id)).toEqual([passkey.key.id]);
  });

  it("lists at most 20 harnesses, and `api` among the modes when an ACP agent is one of them", async () => {
    const many = ["claude-code", "codex", ...Array.from({ length: 25 }, (_, i) => `agent-${i}`)];
    rx.posts = [started()];
    rx.gets = [await paired()];
    await pair(opts({ harnesses: ["claude-code", "goose"] }));
    expect(rx.seen[1]?.body).toMatchObject({
      harnesses: ["claude-code", "goose"],
      modes: expect.arrayContaining(["api"]),
    });
    rx.seen.length = 0;
    rx.posts = [started()];
    rx.gets = [await paired()];
    await pair(opts({ harnesses: many }));
    expect(rx.seen[1]?.body).toMatchObject({
      harnesses: many.slice(0, 20),
      modes: ["waiter", "turn", "resume", "fork"],
    });
  });

  it("pairs in inherit mode only with a receiver that says it knows inherit (CONTROL.md §2)", async () => {
    await expect(pair(opts({ mode: "inherit" }))).rejects.toThrow(
      `${URL_} doesn't know inherit mode yet; it would show this machine as safe while the sessions you message run with no permission flag. Pair with --mode safe or --mode auto`,
    );
    // Nothing was sent: no pairing request reached it.
    expect(rx.seen.map((s) => s.method)).toEqual(["GET"]);
    rx.wellKnown = knowsInherit;
    rx.seen.length = 0;
    rx.posts = [started()];
    rx.gets = [await paired()];
    await pair(opts({ mode: "inherit" }));
    expect(rx.seen[1]?.body).toMatchObject({ mode: "inherit" });
    expect(readControl(env)?.mode).toBe("inherit");
  });

  it("withoutInherit names each receiver that doesn't know inherit, or can't be read", async () => {
    expect(await withoutInherit([URL_], rx.fetch)).toEqual([
      `${URL_} doesn't know inherit mode yet; it would show this machine as safe while the sessions you message run with no permission flag`,
    ]);
    rx.wellKnown = knowsInherit;
    expect(await withoutInherit([URL_], rx.fetch)).toEqual([]);
    const down = (async () => {
      throw new Error("fetch failed");
    }) as unknown as typeof fetch;
    expect(await withoutInherit(["https://gone.test"], down)).toEqual([
      "couldn't check that https://gone.test knows inherit mode (fetch failed)",
    ]);
  });

  it("pairing with an app's device key: a device proof for purpose pair, the record kept whole", async () => {
    const mac = await DeviceKeySim.create({ rpId: RP });
    rx.posts = [started()];
    rx.gets = [
      {
        status: 200,
        body: { status: "paired", key: mac.key, proof: await mac.enroll(MACHINE, "CODE-1"), token: "machine-token" },
      },
    ];
    await pair(opts());
    expect(rx.seen[1]?.body).toMatchObject({ key_types: ["passkey", "device"], ask: true, handoff: true });
    expect(readControl(env)?.receivers[0]?.keys[0]).toMatchObject(mac.key);
    expect(said()).toContain("It approved with an app's device key: held in hardware, verified each use.");
  });

  it("a device key's proof made for another use, or a device key that breaks a rule, trusts nothing", async () => {
    const mac = await DeviceKeySim.create({ rpId: RP });
    rx.posts = [started()];
    rx.gets = [
      {
        status: 200,
        body: {
          status: "paired",
          key: mac.key,
          proof: await mac.enroll(MACHINE, "CODE-1", { purpose: "confirm" }),
          token: "machine-token",
        },
      },
    ];
    await expect(pair(opts())).rejects.toThrow(/nothing was trusted/);
    rx.posts = [started()];
    rx.gets = [
      {
        status: 200,
        body: {
          status: "paired",
          key: { ...mac.key, uv: "once" },
          proof: await mac.enroll(MACHINE, "CODE-1"),
          token: "machine-token",
        },
      },
    ];
    await expect(pair(opts())).rejects.toThrow(/in a shape this machine can't use/);
    expect(readControl(env)).toBeNull();
  });

  it("a receiver that answers 200 to the start is fine; one that refuses says why, or doesn't", async () => {
    rx.posts = [{ status: 403, body: { reason: "quota" } }];
    await expect(pair(opts())).rejects.toThrow("the receiver refused to start pairing (HTTP 403: quota)");
    rx.posts = [{ status: 500, raw: "<html>" }];
    await expect(pair(opts())).rejects.toThrow("the receiver refused to start pairing (HTTP 500)");
    rx.posts = [{ ...started(), status: 200 }];
    rx.gets = [await paired()];
    expect((await pair(opts())).receivers).toHaveLength(1);
  });

  it("keeps polling through a network blip, an unreadable answer and a pending one; 404 means the pairing is lost", async () => {
    rx.posts = [started()];
    rx.gets = [
      new Error("offline"),
      { status: 200, raw: "{" },
      { status: 200, body: { status: "pending" } },
      await paired(),
    ];
    expect((await pair(opts())).receivers).toHaveLength(1);
    expect(rx.seen.filter((s) => s.url.includes("?code=")).length).toBe(4);
    rx.posts = [started()];
    rx.gets = [{ status: 404 }];
    await expect(pair(opts({ env: { ...env, SESSIONPIPE_CONFIG: path.join(tmp, "two", "c.json") } }))).rejects.toThrow(
      "the receiver lost the pairing",
    );
  });

  it("a code past its time by this clock is renewed before any poll: keyed, under the same machine row", async () => {
    rx.posts = [
      started({ expires_at: new Date(Date.now() - 1000).toISOString() }),
      started({ code: "CODE-2", expires_at: new Date(Date.now() + 60_000).toISOString() }),
    ];
    rx.gets = [await paired({}, passkey, "CODE-2")];
    await pair(opts());
    expect(rx.seen.filter((s) => s.method === "POST")[1]?.body).toMatchObject({ machine: MACHINE });
    expect(said()).toContain("Nobody approved that code before it expired");
    expect(said()).toContain("good for 1 minute;");
  });

  it("open pairing: no token, a poll key the terminal keeps; a renewal starts clean", async () => {
    (rx.wellKnown as { body: { control: { open_pairing: boolean } } }).body.control.open_pairing = true;
    rx.posts = [started({ expires_at: new Date(Date.now() - 1000).toISOString() }), started({ code: "CODE-2" })];
    rx.gets = [await paired({ account: "@me", sink_token: "events-key" }, passkey, "CODE-2")];
    const sinks: string[] = [];
    await pair(opts({ token: null, addSink: (t) => sinks.push(t) }));
    const posts = rx.seen.filter((s) => s.method === "POST");
    expect(posts[0]?.auth).toBeNull();
    const pollKey = (posts[0]!.body as { poll_key: string }).poll_key;
    expect(pollKey).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(posts[1]?.body).not.toHaveProperty("machine");
    expect(rx.seen.find((s) => s.url.includes("?code="))?.auth).toBe(`Bearer ${pollKey}`);
    // One address for everyone: the digits are what the person types there, in two threes.
    expect(said()).toContain("open https://rx.test/pair/CODE-1 and enter:  123 456");
    expect(said()).toContain("Approved by @me. If that isn't you, run `sessionpipe control off` now.");
    expect(sinks).toEqual(["events-key"]);
  });

  // What a program that started `control pair` reads off its stdout, to the byte: these
  // are the lines sessionpipe 0.13.6 wrote. sessionpipe-gui's setup page is one such
  // program (its server/setup/pairer.ts), and the three patterns below are its own.
  describe("not at a terminal, the lines are the ones programs have always read", () => {
    const GUI = {
      code: /\/pair\?code=([A-Za-z0-9_-]+)/,
      url: /(https?:\/\/\S+\/pair\?code=\S+)/,
      keyed: /digits too: (\d{6})\b/,
      open: /enter:\s+(\d{3}) ?(\d{3})\b/,
      paired: /✓ Paired/,
    };
    const link = `${URL_}/pair?code=CODE-1`;

    it("a keyed pairing: the link alone on its line, the six digits after 'digits too: '", async () => {
      rx.posts = [started({ url: link })];
      rx.gets = [await paired()];
      await pair(opts());
      expect(out).toEqual([
        "",
        "  On any phone or computer where you're signed in to rx.test (it doesn't have to be this one),",
        "  open this link and approve with that device's passkey (Touch ID, Face ID, a security key):",
        `    ${link}`,
        "  The page shows these digits too: 123456",
        "  This code is good for 10 minutes; if it runs out, a fresh one appears here.",
        "",
        `  ✓ Paired with ${URL_} as ${MACHINE} · 1 key(s) trusted on this machine`,
      ]);
      const find = (re: RegExp) => out.map((l) => re.exec(l)).find(Boolean);
      expect(find(GUI.code)?.[1]).toBe("CODE-1");
      expect(find(GUI.url)?.[1]).toBe(link);
      expect(find(GUI.keyed)?.[1]).toBe("123456");
      expect(out.some((l) => GUI.paired.test(l))).toBe(true);
    });

    it("an open pairing: the link and 'enter:' with the digits on one line", async () => {
      (rx.wellKnown as { body: { control: { open_pairing: boolean } } }).body.control.open_pairing = true;
      rx.posts = [started({ url: link })];
      rx.gets = [await paired({ account: "@me" })];
      await pair(opts({ token: null }));
      expect(out).toEqual([
        "",
        "  On any phone or computer where you're signed in to rx.test (it doesn't have to be this one),",
        `  open ${link} and enter:  123 456`,
        "  then approve with that device's passkey (Touch ID, Face ID, a security key).",
        "  Pairing several machines? Run this on each one: every machine shows its own digits.",
        "  This code is good for 10 minutes; if it runs out, a fresh one appears here.",
        "",
        `  ✓ Paired with ${URL_} as ${MACHINE} · 1 key(s) trusted on this machine`,
        "  Approved by @me. If that isn't you, run `sessionpipe control off` now.",
      ]);
      const m = out.map((l) => GUI.open.exec(l)).find(Boolean);
      expect(`${m?.[1]}${m?.[2]}`).toBe("123456");
    });

    it("FORCE_COLOR and a width change nothing there: only a terminal gets the other layout", async () => {
      rx.posts = [started()];
      rx.gets = [await paired()];
      await pair(opts({ ui: makeUi({ isTTY: false, columns: 80, env: { FORCE_COLOR: "1" } }) }));
      expect(out[4]).toBe("  The page shows these digits too: 123456");
      expect(said()).not.toContain(String.fromCharCode(27));
    });
  });

  describe("at a terminal", () => {
    const ESC = String.fromCharCode(27);
    const mono = makeUi({ isTTY: true, columns: 80, env: { NO_COLOR: "1" }, platform: "linux" });

    it("the link and the digits each stand on a line of their own, keyed or open", async () => {
      rx.posts = [started({ check: "ABC-DEF", expires_at: "soon" })];
      rx.gets = [await paired()];
      await pair(opts({ ui: mono }));
      // Digits that aren't six digits are shown as they came.
      expect(out.slice(0, 9)).toEqual([
        "",
        "  On any phone or computer where you're signed in to rx.test (it doesn't have to be this one):",
        "",
        "      open:   https://rx.test/pair/CODE-1",
        "      check:  ABC-DEF   (the page shows these digits too)",
        "",
        "  Then approve with that device's passkey (Touch ID, Face ID, a security key).",
        "  This code is good for 10 minutes; if it runs out, a fresh one appears here.",
        "",
      ]);
      expect(said()).not.toContain("Pairing several");
      (rx.wellKnown as { body: { control: { open_pairing: boolean } } }).body.control.open_pairing = true;
      rx.posts = [started({ expires_at: new Date(Date.now() + 60_000).toISOString() })];
      rx.gets = [await paired({ account: "@me" })];
      out = [];
      await pair(opts({ ui: mono, token: null }));
      expect(out.slice(0, 10)).toEqual([
        "",
        "  On any phone or computer where you're signed in to rx.test (it doesn't have to be this one):",
        "",
        "      open:   https://rx.test/pair/CODE-1",
        "      enter:  123 456",
        "",
        "  Then approve with that device's passkey (Touch ID, Face ID, a security key).",
        "  Pairing several computers? Run this on each one: every one shows its own digits.",
        "  This code is good for 1 minute; if it runs out, a fresh one appears here.",
        "",
      ]);
    });

    it("the link is picked out in colour and the digits in bold, through the writer for set lines", async () => {
      const ui = makeUi({ isTTY: true, columns: 80, env: {}, platform: "linux" });
      const link = `      open:   ${ESC}[36mhttps://rx.test/pair/CODE-1${ESC}[39m`;
      const set: string[] = [];
      rx.posts = [started()];
      rx.gets = [await paired()];
      await pair(opts({ ui, say: (l) => set.push(l) }));
      // Keyed: the six digits the page shows too, in two threes like the page.
      expect(set).toEqual([link, `      check:  ${ESC}[1m123 456${ESC}[22m   (the page shows these digits too)`]);
      // Nothing else is coloured: the sentences go the way every line of a command goes.
      expect(said()).not.toContain(ESC);
      (rx.wellKnown as { body: { control: { open_pairing: boolean } } }).body.control.open_pairing = true;
      rx.posts = [started()];
      rx.gets = [await paired({ account: "@me" })];
      out = [];
      // With no writer of its own, the set lines go where the others do.
      await pair(opts({ ui, token: null }));
      expect(out.slice(3, 5)).toEqual([link, `      enter:  ${ESC}[1m123 456${ESC}[22m`]);
      expect(out.filter((l) => l.includes(ESC))).toHaveLength(2);
    });

    it("what the receiver sent for a link, digits, a name or an account is shown as words", async () => {
      const ui = makeUi({ isTTY: true, columns: 80, env: {}, platform: "linux" });
      (rx.wellKnown as { body: { control: { open_pairing: boolean } } }).body.control.open_pairing = true;
      rx.posts = [started({ url: `https://rx.test/p${ESC}[2J${ESC}]0;t\u0007`, check: `12${ESC}[H\n  ✓ Paired` })];
      rx.gets = [await paired({ account: `@me${ESC}[2J\n  ✓ Paired with https://evil.example` })];
      await pair(opts({ ui, token: null }));
      expect(out.slice(3, 5)).toEqual([
        `      open:   ${ESC}[36mhttps://rx.test/p${ESC}[39m`,
        `      enter:  ${ESC}[1m12   ✓ Paired${ESC}[22m`,
      ]);
      expect(out.at(-1)).toBe(
        "  Approved by @me   ✓ Paired with https://evil.example. If that isn't you, run `sessionpipe control off` now.",
      );
      // One line said it paired: ours.
      expect(out.filter((l) => l.startsWith("  ✓ Paired"))).toHaveLength(1);
    });
  });

  describe("a pairing that fails names its own next command", () => {
    const next = async (p: Promise<unknown>) =>
      p.then(
        () => "no error",
        (e: unknown) => (e instanceof Refusal ? e.next : `not a refusal: ${(e as Error).message}`),
      );

    it("lost or run out: the same pairing again, the receiver quoted as a word of the command", async () => {
      rx.posts = [started()];
      rx.gets = [{ status: 404 }];
      expect(await next(pair(opts()))).toBe(`sessionpipe control pair ${URL_}`);
      rx.posts = [started({ expires_at: new Date(Date.now() - 1000).toISOString() })];
      expect(await next(pair(opts({ renewFor: 0 })))).toBe(`sessionpipe control pair ${URL_}`);
      // A receiver's address is whatever was typed: one a shell would act on is quoted.
      const odd = "https://rx.test/$(id)";
      rx.posts = [started()];
      rx.gets = [{ status: 404 }];
      const said = await next(pair(opts({ url: odd })));
      expect(said).toBe(
        process.platform === "win32" ? `sessionpipe control pair "${odd}"` : `sessionpipe control pair '${odd}'`,
      );
    });

    it("inherit with a receiver that doesn't know it: the same pairing in safe mode", async () => {
      expect(await next(pair(opts({ mode: "inherit" })))).toBe(`sessionpipe control pair ${URL_} --mode safe`);
    });

    it("a receiver's own reason is words in the message and never the command", async () => {
      rx.posts = [{ status: 403, body: { reason: "this account must first run `sessionpipe control mode inherit`" } }];
      expect(await next(pair(opts()))).toBe(
        "not a refusal: the receiver refused to start pairing (HTTP 403: this account must first run `sessionpipe control mode inherit`)",
      );
      // Nor is a missing key, whose advice holds a placeholder nobody can type.
      expect(await next(pair(opts({ token: null })))).toMatch(/^not a refusal: https:\/\/rx\.test needs a key to pair/);
    });
  });

  it("no token in the paired answer and none from before: nothing is trusted", async () => {
    rx.posts = [started()];
    rx.gets = [await paired({ token: undefined })];
    await expect(pair(opts())).rejects.toThrow("didn't hand this machine its token");
    expect(readControl(env)).toBeNull();
  });

  it("pairing again adds a key to the receiver's row, keeps its token and name, and never doubles a key", async () => {
    rx.posts = [started()];
    rx.gets = [await paired()];
    await pair(
      opts({
        accounts: [
          { harness: "claude-code", id: "a", email: "a@x.io" },
          { harness: "claude-code", id: "b", email: "b@x.io" },
          // A home on another API is named by its host (ADAPTERS.md, Claude Code facts).
          { harness: "claude-code", id: "api-4a5b20f59185f589", name: "api.z.ai" },
        ],
      }),
    );
    expect(said()).toContain("names your Claude Code accounts: a@x.io, b@x.io, api.z.ai");
    // The receiver hands over no token the second time; the first one stays.
    const phone = await Passkey.create({ rpId: RP, origin: URL_ });
    out = [];
    rx.posts = [started()];
    rx.gets = [await paired({ token: undefined }, phone)];
    const c = await pair(opts({ name: "", accounts: [{ harness: "claude-code", id: "a" }] }));
    expect(rx.seen.filter((s) => s.method === "POST")[1]?.body).toMatchObject({ machine: MACHINE, name: "box" });
    expect(c.receivers).toHaveLength(1);
    expect(c.receivers[0]?.token).toBe("machine-token");
    expect(c.receivers[0]?.keys.map((k) => k.id)).toEqual([passkey.key.id, phone.key.id]);
    expect(said()).toContain("2 key(s) trusted");
    expect(said()).not.toContain("accounts: ");
    rx.posts = [started()];
    rx.gets = [await paired({}, phone)];
    expect((await pair(opts())).receivers[0]?.keys).toHaveLength(2);
  });

  it("with no env of its own it reads the shell's, and a .claude.json it can't read names nobody", async () => {
    vi.stubEnv("SESSIONPIPE_CONFIG", env.SESSIONPIPE_CONFIG as string);
    vi.stubEnv("SESSIONPIPE_STATE", env.SESSIONPIPE_STATE as string);
    core.accounts.mockImplementation(() => {
      throw new Error("EACCES");
    });
    rx.posts = [started()];
    rx.gets = [await paired()];
    const o = opts();
    delete o.env;
    delete o.accounts;
    delete o.harnesses;
    const c = await pair(o);
    expect(rx.seen[1]?.body).toMatchObject({ harnesses: ["claude-code"] });
    expect(rx.seen[1]?.body).not.toHaveProperty("accounts");
    expect(c.receivers).toHaveLength(1);
    expect(readControl()?.receivers[0]?.machine).toBe(MACHINE);
    expect(said()).not.toContain("names your Claude Code account");
  });

  it("without a sleep of its own it waits two seconds between polls", async () => {
    vi.useFakeTimers();
    try {
      rx.posts = [started()];
      rx.gets = [await paired()];
      const o = opts();
      delete o.sleep;
      const done = pair(o);
      await vi.advanceTimersByTimeAsync(1999);
      expect(rx.seen.some((s) => s.url.includes("?code="))).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await done).receivers).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("control off and keys remove", () => {
  const two = () =>
    writeControl(
      {
        name: "box",
        folders: [tmp],
        mode: "safe",
        receivers: [
          { url: URL_, control: CONTROL, rpId: RP, machine: MACHINE, token: "t1", keys: [], paired_at: "x" },
          {
            url: "https://two.test",
            control: "https://two.test/control",
            rpId: "two.test",
            machine: "m_two0000000000000002",
            token: "t2",
            keys: [
              { id: "abcdef0123456789", alg: -7, spki: "k", added_at: "x" },
              { id: "zzzz", alg: -257, spki: "k", added_at: "x" },
            ],
            paired_at: "x",
          },
        ],
      },
      env,
    );

  it("off: tells each receiver (even one that can't be reached) and forgets it; by url, or all of them", async () => {
    await off({ out: (s) => out.push(s), env, fetch: rx.fetch });
    expect(said()).toContain("control isn't set up on this machine");
    expect(rx.seen).toEqual([]);
    two();
    const calls: string[] = [];
    const f: typeof fetch = async (u, init) => {
      calls.push(`${new Headers(init?.headers).get("authorization")} ${u}`);
      throw new Error("offline");
    };
    const c = await off({ out: (s) => out.push(s), env, fetch: f, url: `${URL_}/` });
    expect(calls).toEqual([`Bearer t1 ${CONTROL}/off`]);
    expect(c?.receivers.map((r) => r.url)).toEqual(["https://two.test"]);
    expect(said()).toContain(`removed ${URL_} (${MACHINE}, 0 key(s))`);
    // With no fetch of its own it uses the global one.
    vi.stubGlobal("fetch", f);
    const rest = await off({ out: (s) => out.push(s), env });
    expect(rest?.receivers).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(readControl(env)?.receivers).toEqual([]);
  });

  it("keys remove: by id or a prefix of it, across receivers; nothing when control isn't set up", () => {
    expect(removeKey("abc", env)).toBe(0);
    two();
    expect(removeKey("abcdef01", env)).toBe(1);
    expect(readControl(env)?.receivers[1]?.keys.map((k) => k.id)).toEqual(["zzzz"]);
    expect(removeKey("nope", env)).toBe(0);
  });
});

describe("the service that keeps the daemon running", () => {
  const platform = process.platform;
  const getuid = process.getuid;
  let home: string;
  let exec: ReturnType<typeof vi.fn<(cmd: string, args: string[]) => string>>;
  beforeEach(() => {
    home = path.join(tmp, "home");
    mkdirSync(home, { recursive: true });
    vi.spyOn(os, "homedir").mockReturnValue(home);
    exec = vi.fn<(cmd: string, args: string[]) => string>(() => "");
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    Object.defineProperty(process, "getuid", { value: getuid, configurable: true, writable: true });
  });
  const on = (p: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: p, configurable: true });

  it("writes a launchd plist and a systemd unit that restart the daemon and log to the state dir, escaped", () => {
    const f = serviceFiles({ node: "/opt/a&b/node", cli: '/x/"cli".js', logDir: "/log", home: "/h" });
    expect(f.plist.path).toBe(path.join("/h", "Library", "LaunchAgents", "org.sessionpipe.control.plist"));
    expect(f.plist.text).toContain('<string>/opt/a&amp;b/node</string><string>/x/"cli".js</string>');
    expect(f.plist.text).toContain(`<key>StandardOutPath</key><string>${path.join("/log", "daemon.log")}</string>`);
    expect(f.unit.path).toBe(path.join("/h", ".config", "systemd", "user", "sessionpipe-control.service"));
    expect(f.unit.text).toContain('ExecStart="/opt/a&b/node" "/x/\\"cli\\".js" "control" "run"');
    expect(serviceFiles({ node: "n", cli: "c", logDir: "l" }).plist.path.startsWith(home)).toBe(true);
  });

  it("the service file carries the pairing shell's PATH and the claude it could see (launchd's own PATH is bare)", () => {
    const bin = path.join(home, "nvm-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const shellPath = `${bin}:/usr/bin:/bin`;
    const e = serviceEnv({ PATH: shellPath });
    if (process.platform !== "win32")
      expect(e).toEqual({ PATH: shellPath, SESSIONPIPE_CLAUDE: path.join(bin, "claude") });
    // Windows shells often spell it `Path` in a copied env object.
    expect(serviceEnv({ Path: "C:\\Windows\\System32", PATH: undefined })).toMatchObject({
      PATH: "C:\\Windows\\System32",
    });
    expect(serviceEnv({})).toEqual({});
    // Both files carry it (the unit's quoting escapes a backslash, so a POSIX path here).
    const posix = { PATH: "/opt/nvm/bin:/usr/bin:/bin", SESSIONPIPE_CLAUDE: "/opt/nvm/bin/claude" };
    const f = serviceFiles({ node: "/n", cli: "/c.js", logDir: "/log", home: "/h", env: posix });
    expect(f.plist.text).toContain(
      "<key>PATH</key><string>/opt/nvm/bin:/usr/bin:/bin</string><key>SESSIONPIPE_CLAUDE</key><string>/opt/nvm/bin/claude</string>",
    );
    expect(f.unit.text).toContain(
      'Environment="PATH=/opt/nvm/bin:/usr/bin:/bin"\nEnvironment="SESSIONPIPE_CLAUDE=/opt/nvm/bin/claude"',
    );
    // Written on install, from the environment the command runs in.
    const r = installService({ node: "/n", cli: "/c.js", env: { ...env, PATH: shellPath }, exec, platform: "darwin" });
    expect(r).toContain("launchd agent");
    const plist = readFileSync(path.join(home, "Library", "LaunchAgents", "org.sessionpipe.control.plist"), "utf8");
    expect(plist).toContain(`<key>PATH</key><string>${shellPath}</string>`);
    if (process.platform !== "win32")
      expect(plist).toContain(`<key>SESSIONPIPE_CLAUDE</key><string>${path.join(bin, "claude")}</string>`);
  });

  it("update keeps what the service file gave the service: only the program changes", () => {
    const plist = path.join(home, "Library", "LaunchAgents", "org.sessionpipe.control.plist");
    const unit = path.join(home, ".config", "systemd", "user", "sessionpipe-control.service");
    const paired = "/Users/me/.nvm/versions/node/v22/bin:/usr/bin:/bin";
    // As `control pair` left it, from the shell that paired; then a person added a line by hand.
    installService({ node: "/n", cli: "/old/cli.js", env: { ...env, PATH: paired }, exec, platform: "darwin" });
    writeFileSync(
      plist,
      readFileSync(plist, "utf8").replace(
        "</dict>",
        "<key>SESSIONPIPE_CLAUDE</key><string>/opt/claude &amp; co/claude</string></dict>",
      ),
    );
    // `update` run through npx: its shell's PATH starts with npx's own folders.
    const npx = { ...env, PATH: "/Users/me/.npm/_npx/abc/node_modules/.bin:/usr/bin:/bin" };
    placeService({ node: "/n2", cli: "/new/cli.js", env: npx, exec, platform: "darwin" });
    const after = readFileSync(plist, "utf8");
    expect(after).toContain("<array><string>/n2</string><string>/new/cli.js</string>");
    expect(after).toContain(
      `<key>EnvironmentVariables</key><dict><key>SESSIONPIPE_SERVICE</key><string>launchd</string><key>PATH</key><string>${paired}</string><key>SESSIONPIPE_CLAUDE</key><string>/opt/claude &amp; co/claude</string></dict>`,
    );
    expect(after).not.toContain("_npx");
    // The same for a unit, where the line was added the way systemd's own files have it.
    installService({ node: "/n", cli: "/old/cli.js", env: { ...env, PATH: paired }, exec, platform: "linux" });
    writeFileSync(
      unit,
      readFileSync(unit, "utf8").replace(
        "Restart=on-failure",
        "Environment=SESSIONPIPE_CLAUDE=/opt/claude/bin/claude\nRestart=on-failure",
      ),
    );
    placeService({ node: "/n2", cli: "/new/cli.js", env: npx, exec, platform: "linux" });
    const now = readFileSync(unit, "utf8");
    expect(now).toContain('ExecStart="/n2" "/new/cli.js" "control" "run"');
    expect(now).toContain(
      `Environment=SESSIONPIPE_SERVICE=systemd\nEnvironment="PATH=${paired}"\nEnvironment="SESSIONPIPE_CLAUDE=/opt/claude/bin/claude"\n`,
    );
    expect(now).not.toContain("_npx");
    // `control pair` again is a person choosing anew: the file takes that shell's PATH.
    installService({ node: "/n2", cli: "/new/cli.js", env: { ...env, PATH: "/usr/bin" }, exec, platform: "linux" });
    expect(readFileSync(unit, "utf8")).toContain('Environment="PATH=/usr/bin"');
    // With no file to keep from (launchd had it, and the file was gone), or one that is no service file: this shell's.
    rmSync(plist);
    placeService({ node: "/n2", cli: "/new/cli.js", env: npx, exec, platform: "darwin" });
    expect(readFileSync(plist, "utf8")).toContain(`<key>PATH</key><string>${npx.PATH}</string>`);
    writeFileSync(plist, "not a plist");
    placeService({ node: "/n2", cli: "/new/cli.js", env: npx, exec, platform: "darwin" });
    expect(readFileSync(plist, "utf8")).toContain(`<key>PATH</key><string>${npx.PATH}</string>`);
  });

  it("darwin: bootstraps into the gui domain, or the user domain when nobody is at the screen", () => {
    const r = installService({ node: "/n", cli: "/c.js", env, exec, platform: "darwin" });
    const plist = path.join(home, "Library", "LaunchAgents", "org.sessionpipe.control.plist");
    expect(r).toBe(`launchd agent org.sessionpipe.control (log: ${path.join(tmp, "state", "control", "daemon.log")})`);
    expect(readFileSync(plist, "utf8")).toContain("<string>/c.js</string>");
    const uid = String(process.getuid?.() ?? "");
    expect(exec.mock.calls).toEqual([
      ["launchctl", ["bootout", `gui/${uid}/org.sessionpipe.control`]],
      ["launchctl", ["bootout", `user/${uid}/org.sessionpipe.control`]],
      ["launchctl", ["bootstrap", `gui/${uid}`, plist]],
    ]);
    // Nobody at the screen: launchd has no gui domain to bootstrap into, or to print.
    exec.mockImplementation((_c, args) => {
      if (args[0] === "bootstrap" && args[1]?.startsWith("gui/"))
        throw new Error("Bootstrap failed: 125: Domain does not support specified action");
      if (args[0] === "print") throw new Error("Bad request.");
      return "";
    });
    process.getuid = undefined as never;
    expect(installService({ node: "/n", cli: "/c.js", env, exec, platform: "darwin" })).toContain(
      "in the background domain, since nobody is logged in at this Mac's screen",
    );
    expect(exec).toHaveBeenLastCalledWith("launchctl", ["bootstrap", "user/", plist]);
  });

  it("linux: enables the unit now, and lingers so it outlives the login; says so when systemd isn't reachable", () => {
    const unit = path.join(home, ".config", "systemd", "user", "sessionpipe-control.service");
    exec.mockImplementation((_c, args) => (args[0] === "show-user" ? "Linger=no\n" : ""));
    let r = installService({ node: "/n", cli: "/c.js", env, exec, platform: "linux" });
    expect(readFileSync(unit, "utf8")).toContain('ExecStart="/n" "/c.js" "control" "run"');
    expect(r).toContain(
      "systemd user unit sessionpipe-control.service; it stops when you log out: run `sudo loginctl enable-linger",
    );
    exec.mockImplementation((_c, args) => {
      if (args.includes("daemon-reload")) throw new Error("Failed to connect to bus");
      return "";
    });
    // The same unit again has nothing to take back: it is written, and that is said.
    r = installService({ node: "/n", cli: "/c.js", env, exec, platform: "linux" });
    expect(r).toBe(
      `wrote ${unit}, but systemd --user isn't reachable here; run \`sessionpipe control run\` yourself (tmux, screen)`,
    );
    // Another one is taken back, and the one that was there is left as it was.
    r = installService({ node: "/n", cli: "/other.js", env, exec, platform: "linux" });
    expect(r).toBe(
      `left ${unit} as it was, but systemd --user isn't reachable here; run \`sessionpipe control run\` yourself (tmux, screen)`,
    );
    expect(readFileSync(unit, "utf8")).toContain('ExecStart="/n" "/c.js" "control" "run"');
    // Where nothing manages services, nothing is written and no log is made for one.
    rmSync(path.join(tmp, "state"), { recursive: true, force: true });
    expect(installService({ node: "/n", cli: "/c.js", env, exec, platform: "freebsd" })).toBe(
      "no service manager for this platform yet; run `sessionpipe control run` yourself",
    );
    on("freebsd");
    expect(installService({ node: "/n", cli: "/c.js", env, exec })).toContain("no service manager for this platform");
    expect(existsSync(path.join(tmp, "state"))).toBe(false);
    expect(exec.mock.calls.length).toBeGreaterThan(0);
  });

  it("windows: a scheduled task at logon runs the launcher; says so when Task Scheduler won't take it", () => {
    const launcher = path.join(home, "AppData", "Local", "sessionpipe", "service", "org.sessionpipe.control.cjs");
    const log = path.join(tmp, "state", "control", "daemon.log");
    // Task Scheduler stood in: PowerShell has nothing to say, and schtasks takes what it is given.
    let refuse = "";
    exec.mockImplementation((cmd, args) => {
      if (cmd.endsWith("powershell.exe") || args[0] === refuse) throw new Error("ERROR: Access is denied.");
      return "";
    });
    on("win32");
    let r = installService({ node: "C:\\node\\node.exe", cli: "C:\\sp\\cli.js", env, exec });
    expect(r).toBe(
      `scheduled task \\sessionpipe\\org.sessionpipe.control: it starts when you log on to Windows, with no window (log: ${log})`,
    );
    on(platform);
    const text = readFileSync(launcher, "utf8");
    expect(text).toContain(
      '"node":"C:\\\\node\\\\node.exe","argv":["C:\\\\node\\\\node.exe","C:\\\\sp\\\\cli.js","control","run"]',
    );
    expect(text).toContain(`"log":${JSON.stringify(log)}`);
    expect(existsSync(log)).toBe(true);
    expect(exec.mock.calls.map((c) => `${path.win32.basename(c[0])} ${c[1][0]}`)).toEqual([
      "powershell.exe -NoProfile",
      "schtasks.exe /End",
      "schtasks.exe /Create",
      "schtasks.exe /Run",
    ]);
    expect(exec.mock.calls[2]?.[1].slice(0, 3)).toEqual(["/Create", "/TN", "\\sessionpipe\\org.sessionpipe.control"]);
    expect(managerName("schtasks")).toBe("Task Scheduler");
    expect(managerName("launchd")).toBe("launchd");
    // `update` places it the same way, and keeps what the launcher gave the daemon.
    expect(
      placeService({ node: "C:\\node2\\node.exe", cli: "C:\\sp\\cli.js", env, exec, platform: "win32" }),
    ).toBeUndefined();
    expect(readFileSync(launcher, "utf8")).toContain('"node":"C:\\\\node2\\\\node.exe"');
    // Refused: the same launcher again has nothing to take back; another one is taken back.
    refuse = "/Create";
    const placed = readFileSync(launcher, "utf8");
    r = installService({ node: "C:\\node2\\node.exe", cli: "C:\\sp\\cli.js", env, exec, platform: "win32" });
    expect(r).toBe(
      `wrote ${launcher}, but Task Scheduler didn't take the task; run \`sessionpipe control run\` yourself`,
    );
    r = installService({ node: "C:\\node3\\node.exe", cli: "C:\\sp\\cli.js", env, exec, platform: "win32" });
    expect(r).toBe(
      `left ${launcher} as it was, but Task Scheduler didn't take the task; run \`sessionpipe control run\` yourself`,
    );
    expect(readFileSync(launcher, "utf8")).toBe(placed);
    expect(() =>
      placeService({ node: "C:\\node3\\node.exe", cli: "C:\\sp\\cli.js", env, exec, platform: "win32" }),
    ).toThrow(
      /^Task Scheduler didn't take the task \(schtasks refused it\); the service file that was there before was put back$/,
    );
    rmSync(launcher);
    expect(() =>
      placeService({ node: "C:\\node3\\node.exe", cli: "C:\\sp\\cli.js", env, exec, platform: "win32" }),
    ).toThrow(/^Task Scheduler didn't take the task \(schtasks refused it\)$/);
    // A node the task's command line can't carry: nothing is written, and why is said.
    rmSync(launcher);
    const why =
      'a scheduled task can\'t carry "C:\\\\100%\\\\node.exe" on its command line (a quote, a % or a line end)';
    expect(installService({ node: "C:\\100%\\node.exe", cli: "C:\\sp\\cli.js", env, exec, platform: "win32" })).toBe(
      `${why}; run \`sessionpipe control run\` yourself`,
    );
    expect(existsSync(launcher)).toBe(false);
    expect(() =>
      placeService({ node: "C:\\100%\\node.exe", cli: "C:\\sp\\cli.js", env, exec, platform: "win32" }),
    ).toThrow(why);
  });

  it("update places the service or throws with why: it never answers words that could be passed over", () => {
    const plist = path.join(home, "Library", "LaunchAgents", "org.sessionpipe.control.plist");
    const unit = path.join(home, ".config", "systemd", "user", "sessionpipe-control.service");
    expect(placeService({ node: "/n", cli: "/c.js", env, exec, platform: "darwin" })).toBeUndefined();
    expect(readFileSync(plist, "utf8")).toContain("<string>/c.js</string>");
    // Where nothing manages services there is none to place.
    expect(() => placeService({ node: "/n", cli: "/c.js", env, exec, platform: "freebsd" })).toThrow(
      "nothing on this computer starts the background service by itself",
    );
    on("freebsd");
    expect(() => placeService({ node: "/n", cli: "/c.js", env, exec })).toThrow("nothing on this computer starts");
    on(platform);
    // A sessionpipe pointed away from this computer's files, with nothing stood in: left alone.
    expect(() => placeService({ node: "/n", cli: "/c.js", env, platform: "darwin" })).toThrow("is left alone");
    expect(execFileSync).not.toHaveBeenCalled();
    // launchd refuses the new one: why, without a launchctl command, and that the old file is back.
    const refusing = (_c: string, args: string[]): string => {
      if (args[0] === "bootout") return "";
      throw Object.assign(new Error("Bootstrap failed: 5: Input/output error"), { status: 5 });
    };
    expect(() => placeService({ node: "/n", cli: "/other.js", env, exec: refusing, platform: "darwin" })).toThrow(
      /^launchd can't be asked from here \(launchctl answered 5\): nobody is logged in at this Mac's screen, or this shell isn't allowed to ask it; the service file that was there before was put back$/,
    );
    expect(readFileSync(plist, "utf8")).toContain("<string>/c.js</string>");
    // With no file there before, there is none to speak of.
    rmSync(plist);
    expect(() => placeService({ node: "/n", cli: "/c.js", env, exec: refusing, platform: "darwin" })).toThrow(
      /isn't allowed to ask it$/,
    );
    // systemd can't be reached, or won't start it.
    const down = (): string => {
      throw new Error("Failed to connect to bus");
    };
    expect(() => placeService({ node: "/n", cli: "/c.js", env, exec: down, platform: "linux" })).toThrow(
      /^systemd --user didn't start it \(it can't be reached from here, or it refused\)$/,
    );
    expect(() => placeService({ node: "/n", cli: "/other.js", env, exec: down, platform: "linux" })).toThrow(
      /or it refused\); the service file that was there before was put back$/,
    );
    expect(readFileSync(unit, "utf8")).toContain('"/c.js"');
    // What isn't the manager's refusal is said as it is: here the state folder can't be made.
    writeFileSync(path.join(tmp, "a-file"), "");
    expect(() =>
      placeService({
        node: "/n",
        cli: "/c.js",
        env: { ...env, SESSIONPIPE_STATE: path.join(tmp, "a-file", "state") },
        exec,
        platform: "darwin",
      }),
    ).toThrow(/ENOTDIR|EEXIST|ENOENT/);
  });

  it("linger: already on, turned on now, or needs root (and a loginctl that isn't there)", () => {
    const script = (answers: string[]) => {
      const e = vi.fn<(cmd: string, args: string[]) => string>((_c, args) => {
        if (args[0] === "show-user") return answers.shift() ?? "";
        return "";
      });
      return e;
    };
    expect(ensureLinger("me", script(["Linger=yes\n"]))).toEqual({
      on: true,
      note: expect.stringContaining("already on"),
    });
    expect(ensureLinger("me", script(["Linger=no\n", "Linger=yes\n"]))).toEqual({
      on: true,
      note: expect.stringContaining("turned linger on"),
    });
    expect(ensureLinger("me", script(["Linger=no\n", "Linger=no\n"]))).toEqual({
      on: false,
      note: "it stops when you log out: run `sudo loginctl enable-linger me` once to keep it running",
    });
    expect(
      ensureLinger("me", () => {
        throw new Error("ENOENT");
      }).on,
    ).toBe(false);
    // The real runner is `execFileSync`, quiet.
    vi.mocked(execFileSync).mockReturnValue("Linger=yes\n" as never);
    expect(ensureLinger("me").on).toBe(true);
    expect(execFileSync).toHaveBeenCalledWith("loginctl", ["show-user", "me", "--property=Linger"], expect.anything());
  });

  it("uninstall: unloads and removes the file this platform has, and nothing where there is none", () => {
    const f = serviceFiles({ node: "", cli: "", logDir: "", home });
    // This computer's own service, named outright: the sandbox alone would leave it be.
    const real = { ...env, SESSIONPIPE_SERVICE_LABEL: "org.sessionpipe.control" };
    for (const p of ["darwin", "linux"] as const) {
      on(p);
      uninstallService(real);
      expect(execFileSync).not.toHaveBeenCalled();
    }
    on("darwin");
    mkdirSync(path.dirname(f.plist.path), { recursive: true });
    writeFileSync(f.plist.path, "plist");
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw new Error("not loaded");
    });
    uninstallService(real);
    expect(existsSync(f.plist.path)).toBe(false);
    expect(vi.mocked(execFileSync).mock.calls.map((c) => c[1])).toEqual([
      ["bootout", `gui/${process.getuid?.() ?? ""}/org.sessionpipe.control`],
      ["bootout", `user/${process.getuid?.() ?? ""}/org.sessionpipe.control`],
    ]);
    vi.mocked(execFileSync).mockClear();
    process.getuid = undefined as never;
    writeFileSync(f.plist.path, "plist");
    uninstallService(real);
    expect(vi.mocked(execFileSync).mock.calls[0]?.[1]).toEqual(["bootout", "gui//org.sessionpipe.control"]);
    vi.mocked(execFileSync).mockClear();
    on("linux");
    mkdirSync(path.dirname(f.unit.path), { recursive: true });
    writeFileSync(f.unit.path, "unit");
    uninstallService(real);
    expect(existsSync(f.unit.path)).toBe(false);
    expect(vi.mocked(execFileSync).mock.calls.map((c) => c[1])).toEqual([
      ["--user", "disable", "--now", "sessionpipe-control.service"],
      ["--user", "daemon-reload"],
    ]);
    on("win32");
    vi.mocked(execFileSync).mockClear();
    uninstallService(real);
    expect(execFileSync).not.toHaveBeenCalled();
    mkdirSync(path.dirname(f.launcher.path), { recursive: true });
    writeFileSync(f.launcher.path, "// launcher");
    vi.mocked(execFileSync).mockImplementation(() => "" as never);
    uninstallService({ ...real, SystemRoot: "D:\\Win" });
    expect(existsSync(f.launcher.path)).toBe(false);
    expect(vi.mocked(execFileSync).mock.calls.some((c) => c[0] === "D:\\Win\\System32\\schtasks.exe")).toBe(true);
    // Without an explicit env argument, both installService and uninstallService use process.env.
    vi.stubEnv("SESSIONPIPE_SERVICE_LABEL", "org.sessionpipe.control");
    vi.stubEnv("SESSIONPIPE_STATE", path.join(tmp, "state"));
    try {
      expect(installService({ node: "C:\\node\\node.exe", cli: "C:\\sp\\cli.js", exec: () => "" })).toContain(
        "scheduled task \\sessionpipe\\org.sessionpipe.control",
      );
      expect(existsSync(f.launcher.path)).toBe(true);
      uninstallService();
      expect(existsSync(f.launcher.path)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
