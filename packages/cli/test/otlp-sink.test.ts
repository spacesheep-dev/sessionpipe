// SPDX-License-Identifier: Apache-2.0
// End-to-end CLI + outbox/drain integration tests for the OTLP sink with a local mock collector.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  Cursors,
  type Event,
  type OtlpLogsRequest,
  type OtlpTracesRequest,
  Outbox,
  readConfig,
  ulid,
  writeConfig,
} from "@sessionpipe/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { redactUrl, sanitizeSinks } from "../src/doors/handlers.js";
import { drain, flush, readBackoff } from "../src/run.js";
import { refreshWellKnown } from "../src/wellknown.js";

interface Hit {
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

async function mockOtlp(
  answer: (hit: Hit, res: ServerResponse) => void = (_h, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end("{}"),
): Promise<{ url: string; host: string; hits: Hit[]; close: () => Promise<void> }> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => {
      raw += d.toString("utf8");
    });
    req.on("end", () => {
      const hit: Hit = { path: req.url ?? "/", headers: req.headers, body: raw ? JSON.parse(raw) : null };
      hits.push(hit);
      answer(hit, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

let tmp = "";
const prevEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "sp-otlp-cli-"));
  for (const k of ["SESSIONPIPE_STATE", "SESSIONPIPE_CONFIG", "SESSIONPIPE_NO_UPDATE_CHECK", "SESSIONPIPE_SECRETS"])
    prevEnv[k] = process.env[k];
  process.env.SESSIONPIPE_STATE = path.join(tmp, "state");
  process.env.SESSIONPIPE_CONFIG = path.join(tmp, "config.json");
  process.env.SESSIONPIPE_NO_UPDATE_CHECK = "1";
  process.env.SESSIONPIPE_SECRETS = "file";
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true });
});

async function runCli(...argv: string[]) {
  const lines: string[] = [];
  const err = vi.fn();
  const exit = vi.fn();
  await main(argv, { out: (s = "") => lines.push(s), err, exit });
  return { lines, text: lines.join("\n"), err, exit };
}

describe("OTLP sink CLI wiring (sink add | list | test | secrets | status | doctor | forget)", () => {
  it("adds otlp: and otlp+ sinks with headers and token, tests them, and preserves headers on update", async () => {
    const col = await mockOtlp();
    try {
      const added = await runCli(
        "sink",
        "add",
        `otlp:${col.url}`,
        "--tier",
        "2",
        "--token",
        "tok_123",
        "--header",
        "X-Honeycomb-Dataset: agents",
        "--header",
        "dd-api-key=dd_secret_999",
      );
      expect(added.text).toContain(`✓ sink ${col.host}: otlp:${col.url} at tier 2`);
      expect(added.text).toContain(`otlp: ${col.url}/v1/traces + ${col.url}/v1/logs`);
      expect(added.text).toContain("(headers: x-honeycomb-dataset, dd-api-key)");
      expect(added.text).not.toContain("dd_secret_999");
      // Loopback http:// does not warn
      expect(added.text).not.toContain("unencrypted http://");

      // Re-adding the same sink at a new tier preserves its headers & token
      await runCli("sink", "add", `otlp:${col.url}`, "--tier", "1");
      const cfg = readConfig();
      expect(cfg.sinks[0]).toMatchObject({
        name: col.host,
        url: `otlp:${col.url}`,
        tier: 1,
        token: "tok_123",
        headers: { "x-honeycomb-dataset": "agents", "dd-api-key": "dd_secret_999" },
      });

      // Uppercase OTLP+HTTP:// explicit signal URL works too
      const logsOnly = await runCli("sink", "add", `OTLP+HTTP://${col.host}/v1/logs`, "--name", "loki", "--tier", "0");
      expect(logsOnly.text).toContain(`otlp: ${col.url}/v1/logs`);
      expect(logsOnly.text).not.toContain("headers:");

      // sink list shows both without secrets
      const list = await runCli("sink", "list");
      expect(list.text).toContain(`otlp:${col.url}`);
      expect(list.text).toContain(`OTLP+HTTP://${col.host}/v1/logs`);
      expect(list.text).not.toContain("dd_secret_999");

      // `sessionpipe secrets` recognizes header-only OTLP sinks as having keys
      await runCli("sink", "add", `otlp:${col.url}`, "--name", "hdr-only", "--header", "dd-api-key: only_hdr_secret");
      const secOut = await runCli("secrets");
      expect(secOut.text).toContain("sink hdr-only");
      expect(secOut.text).not.toContain("only_hdr_secret");
      expect(secOut.text).not.toMatch(/hdr-only\s+no key/);

      // sink test exercises both /v1/logs and /v1/traces on the base OTLP sink
      const testRes = await runCli("sink", "test", col.host);
      expect(testRes.text).toContain(`✓ ${col.host}: 200 accepted 2 (a heartbeat and its forget)`);
      expect(col.hits.map((h) => h.path).sort()).toEqual(["/v1/logs", "/v1/traces"]);
      expect(col.hits[0]!.headers.authorization).toBe("Bearer tok_123");
      expect(col.hits[0]!.headers["x-honeycomb-dataset"]).toBe("agents");
      expect(col.hits[0]!.headers["dd-api-key"]).toBe("dd_secret_999");

      // status --json and doctor --json report header names only (never values) and include header-only sink in keys
      const st = await runCli("status", "--json");
      const stJson = JSON.parse(st.text) as { sinks: { name: string; url: string; headers?: string[] }[] };
      expect(stJson.sinks.find((s) => s.name === col.host)?.headers).toEqual(["x-honeycomb-dataset", "dd-api-key"]);
      expect(stJson.sinks.find((s) => s.name === "loki")?.headers).toBeUndefined();
      expect(st.text).not.toContain("dd_secret_999");
      expect(st.text).not.toContain("only_hdr_secret");

      const doc = await runCli("doctor", "--json");
      const docJson = JSON.parse(doc.text) as {
        sinks: { name: string; url: string; headers?: string[] }[];
        keys: { what: string; where: string; readable: boolean }[];
      };
      expect(docJson.sinks.find((s) => s.name === col.host)?.headers).toEqual(["x-honeycomb-dataset", "dd-api-key"]);
      expect(docJson.keys.some((k) => k.what === "sink hdr-only")).toBe(true);
      expect(doc.text).not.toContain("dd_secret_999");
      expect(doc.text).not.toContain("only_hdr_secret");

      // refreshWellKnown ignores OTLP sinks (no /.well-known/sessionpipe call)
      const fetchSpy = vi.fn();
      expect(await refreshWellKnown(readConfig(), { fetchFn: fetchSpy as unknown as typeof fetch })).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();

      // forget sends session.forgotten to OTLP sinks
      col.hits.length = 0;
      const fg = await runCli("forget", "claude-code", "sess-forget-1");
      expect(fg.text).toContain(`✓ ${col.host}: asked to delete claude-code:sess-forget-1`);
      expect(fg.text).toContain("✓ loki: asked to delete claude-code:sess-forget-1");
      expect(col.hits.some((h) => h.path === "/v1/logs")).toBe(true);
      expect(col.hits.some((h) => h.path === "/v1/traces")).toBe(true);
    } finally {
      await col.close();
    }
  });

  it("preserves token_in and header_names when re-adding an OTLP sink whose headers live in a keychain", async () => {
    writeConfig({
      sinks: [
        {
          name: "kc-otlp",
          url: "otlp:https://otlp.example",
          tier: 1,
          token_in: "keychain",
          header_names: ["x-honeycomb-team"],
        },
      ],
      harnesses: {},
    });
    const res = await runCli("sink", "add", "otlp:https://otlp.example", "--name", "kc-otlp", "--tier", "2");
    expect(res.text).toContain("(headers: x-honeycomb-team)");
    expect(readConfig().sinks[0]).toMatchObject({
      tier: 2,
      token_in: "keychain",
      header_names: ["x-honeycomb-team"],
    });
  });

  it("rejects embedded URL credentials, malformed OTLP URLs, invalid/forbidden headers, and --header on non-OTLP sinks", async () => {
    const creds = await runCli("sink", "add", "otlp:https://alice:super_secret_pw@otlp.example");
    expect(creds.exit).toHaveBeenCalledWith(1);
    expect(creds.err).toHaveBeenCalledWith(expect.stringContaining("must not contain embedded credentials"));
    expect(creds.err).not.toHaveBeenCalledWith(expect.stringContaining("super_secret_pw"));

    const badUrl = await runCli("sink", "add", "otlp:not-a-url");
    expect(badUrl.exit).toHaveBeenCalledWith(1);
    expect(badUrl.err).toHaveBeenCalledWith(expect.stringContaining("invalid OTLP URL"));

    const badPlus = await runCli("sink", "add", "OTLP+ftp://bad.example");
    expect(badPlus.exit).toHaveBeenCalledWith(1);

    const nonOtlpHdr = await runCli("sink", "add", "stdout", "--header", "x-api-key: s");
    expect(nonOtlpHdr.text).toContain("--header is only supported for OTLP sinks");
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;

    const badHdr = await runCli("sink", "add", "otlp:http://127.0.0.1:4318", "--header", "secret_without_colon");
    expect(badHdr.text).toContain("--header takes Name: Value");
    expect(badHdr.text).not.toContain("secret_without_colon");
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;

    const forbiddenHdr = await runCli(
      "sink",
      "add",
      "otlp:http://127.0.0.1:4318",
      "--header",
      "Content-Type: text/plain",
    );
    expect(forbiddenHdr.text).toContain("--header cannot override content-type");
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;

    expect(readConfig().sinks).toEqual([]);
  });

  it("warns on cleartext otlp:http:// to non-loopback hosts and redacts hand-edited URL credentials", async () => {
    const remote = await runCli("sink", "add", "otlp:http://collector.example:4318", "--name", "remote", "--tier", "1");
    expect(remote.text).toContain("warning: sending OTLP data over unencrypted http:// to collector.example:4318");

    const doc = JSON.parse((await runCli("doctor", "--json")).text) as { warnings: string[] };
    expect(doc.warnings.some((w) => w.includes("unencrypted http:// to collector.example:4318"))).toBe(true);

    // Hand-edited config with embedded URL credentials is redacted in sink list, status --json, and doctor --json
    writeConfig({
      sinks: [{ name: "hand", url: "otlp:https://bob:leaked_pw@otlp.example", tier: 0 }],
      harnesses: {},
    });
    const list = await runCli("sink", "list");
    expect(list.text).toContain("otlp:https://otlp.example");
    expect(list.text).not.toContain("leaked_pw");
    const st2 = await runCli("status", "--json");
    expect(st2.text).not.toContain("leaked_pw");
    const doc2 = await runCli("doctor", "--json");
    expect(doc2.text).not.toContain("leaked_pw");

    // Door handlers: redactUrl and sanitizeSinks handle OTLP URLs and never expose header values
    expect(redactUrl("otlp:https://bob:leaked_pw@otlp.example/otlp?api_key=secret123")).toBe(
      "otlp:https://otlp.example/otlp?api_key=REDACTED",
    );
    expect(redactUrl("otlp:https://otlp.example")).toBe("otlp:https://otlp.example");
    const sanitized = sanitizeSinks([
      {
        name: "inline",
        url: "otlp:https://bob:pw@otlp.example",
        tier: 1,
        headers: { "dd-api-key": "super_secret_dd" },
      },
      {
        name: "kc",
        url: "otlp:https://otlp.example",
        tier: 2,
        token_in: "keychain",
        header_names: ["x-honeycomb-team"],
      },
    ]);
    expect(JSON.stringify(sanitized)).not.toContain("super_secret_dd");
    expect(JSON.stringify(sanitized)).not.toContain("bob:pw");
    expect(sanitized[0]).toMatchObject({ url: "otlp:https://otlp.example", header_names: ["dd-api-key"] });
    expect(sanitized[1]).toMatchObject({ token_in: "keychain", header_names: ["x-honeycomb-team"] });
  });
});

describe("OTLP sink outbox drain, privacy filtering, pacing, and error recovery", () => {
  const sampleEvent = (seq: number, type: string, data: Record<string, unknown>): Event => ({
    protocol: 1,
    id: ulid(),
    type,
    time: "2026-10-16T12:00:05.000Z",
    tier: 3,
    harness: { name: "claude-code", version: "2.1.0" },
    session: { id: "sess-e2e", seq, machine: "workstation", model: "claude-sonnet-4-6", account_id: "acct_secret" },
    privacy: { rulesets: [], pii: false },
    data,
  });

  it("drains outbox through filterEvent to mock collector, advances cursor, and paces requests", async () => {
    const col = await mockOtlp();
    const state = process.env.SESSIONPIPE_STATE!;
    try {
      const outbox = new Outbox(state);
      const ref = { harness: "claude-code", session: "sess-e2e" };
      outbox.append(ref, [
        sampleEvent(0, "session.started", { source: "startup" }),
        sampleEvent(1, "tool.ended", {
          tool: "Bash",
          call_id: "call_1",
          turn_id: "turn_1",
          ms: 120,
          ok: true,
          input: { cmd: "echo ghp_1234567890abcdef1234567890abcdef1234" },
          output: "ok",
        }),
        sampleEvent(2, "turn.ended", { turn_id: "turn_1", reason: "stop", ms: 500 }),
        sampleEvent(3, "turn.transcript", {
          turn: 0,
          user: "secret ghp_1234567890abcdef1234567890abcdef1234",
          assistant: "done",
          at: "2026-10-16T12:00:05.000Z",
        }),
      ]);

      const sinks = [{ name: "otel", url: `otlp:${col.url}`, tier: 2 as const, pii: true, token: "t" }];
      const delivered = await drain(state, sinks, outbox);
      expect(delivered).toEqual({ otel: 4 });
      expect(col.hits.map((h) => h.path).sort()).toEqual(["/v1/logs", "/v1/traces"]);

      expect(new Cursors(state, "otel").read()["claude-code/sess-e2e"]).toBe(statSync(outbox.file(ref)).size);
      expect(Number(readFileSync(path.join(state, "locks", "flush.sent"), "utf8"))).toBeGreaterThan(0);

      const wire = JSON.stringify(col.hits.map((h) => h.body));
      expect(wire).not.toContain("ghp_1234567890");
      expect(wire).not.toContain("acct_secret");
      expect(wire).not.toContain("workstation");
      expect(wire).not.toContain("gen_ai.tool.call.arguments");
      expect(wire).toContain("[redacted]");

      const logsBody = col.hits.find((h) => h.path === "/v1/logs")!.body as OtlpLogsRequest;
      const tracesBody = col.hits.find((h) => h.path === "/v1/traces")!.body as OtlpTracesRequest;
      expect(logsBody.resourceLogs[0]!.scopeLogs[0]!.logRecords).toHaveLength(4);
      expect(tracesBody.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(3);

      col.hits.length = 0;
      expect(await drain(state, sinks, outbox)).toEqual({ otel: 0 });
      expect(col.hits).toHaveLength(0);
    } finally {
      await col.close();
    }
  });

  it("backs off on 503 and recovers once collector is healthy", async () => {
    let down = true;
    const col = await mockOtlp((_h, res) => {
      if (down) return res.writeHead(503).end("overloaded");
      return res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const state = process.env.SESSIONPIPE_STATE!;
    try {
      const outbox = new Outbox(state);
      outbox.append({ harness: "claude-code", session: "s-retry" }, [sampleEvent(0, "session.heartbeat", {})]);
      const sinks = [{ name: "otel", url: `otlp:${col.url}`, tier: 0 as const }];

      expect(await flush(state, sinks, outbox)).toEqual({ otel: 0 });
      expect(readBackoff(state, "otel")?.failures).toBe(1);
      expect(new Cursors(state, "otel").read()["claude-code/s-retry"]).toBeUndefined();

      const clock = { now: () => Date.now(), sleep: vi.fn(async () => {}) };
      expect(await drain(state, sinks, outbox, undefined, { clock })).toEqual({ otel: 0 });
      expect(clock.sleep).not.toHaveBeenCalled();

      down = false;
      expect(await flush(state, sinks, outbox, undefined, { force: true })).toEqual({ otel: 1 });
      expect(readBackoff(state, "otel")).toBeNull();
    } finally {
      await col.close();
    }
  });
});
