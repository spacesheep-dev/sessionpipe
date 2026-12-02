// SPDX-License-Identifier: Apache-2.0
// Native stdio MCP door (`sessionpipe mcp`, RFC 0001 §4 step 5): newline-delimited
// JSON-RPC 2.0 server exposing every proto-defined tool where `doors` includes `mcp`.
// Zero external dependencies; tool names, descriptions, input/output schemas, and safety
// annotations come directly from `shared/doors.json` (`packages/core/gen/doors.ts`).
import { CallError, type DoorContext, invokeDoor } from "./doors/handlers.js";
import { mcpDoors } from "./doors/table.js";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_SUPPORTED_VERSIONS: readonly string[] = ["2025-06-18", "2025-03-26"];
/** Maximum bytes buffered for a single newline-delimited JSON-RPC frame (1 MiB). */
export const MCP_MAX_LINE_BYTES = 1024 * 1024;
/** Maximum number of concurrent in-flight MCP requests dispatched at once. */
const MCP_MAX_CONCURRENT = 16;

export interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Every MCP tool descriptor derived from the proto doors table. */
export function listMcpTools(): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
  };
}[] {
  return mcpDoors().map((d) => ({
    name: d.mcp!.name,
    description: d.description,
    inputSchema: d.mcp!.input_schema as Record<string, unknown>,
    outputSchema: d.output_schema as Record<string, unknown>,
    annotations: {
      readOnlyHint: d.mcp!.read_only,
      destructiveHint: d.mcp!.destructive,
      idempotentHint: d.mcp!.idempotent,
    },
  }));
}

function validId(v: unknown): v is string | number | null {
  return v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
}

/** Handle one JSON-RPC 2.0 message. Returns null for notifications (no response expected). */
export async function handleMcpMessage(raw: string, ctx: DoorContext): Promise<JsonRpcResponse | null> {
  let msg: JsonRpcRequest;
  try {
    msg = JSON.parse(raw) as JsonRpcRequest;
  } catch {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }

  const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
  if (hasId && !validId(msg.id)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: invalid id" } };
  }
  const id = hasId ? (msg.id as string | number | null) : null;

  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
  }

  // JSON-RPC 2.0 §4.1: a notification (no `id` member) must never receive a response.
  if (!hasId) return null;

  if (msg.method === "initialize") {
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
    const negotiated = MCP_SUPPORTED_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSION;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo: { name: "sessionpipe", version: ctx.version },
      },
    };
  }

  if (msg.method === "ping") return { jsonrpc: "2.0", id, result: {} };

  if (msg.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: listMcpTools() } };
  }

  if (msg.method === "tools/call") {
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null;
    const name = typeof params?.name === "string" ? params.name : "";
    const args =
      params?.arguments === undefined
        ? {}
        : params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : null;
    if (!name || args === null) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: expected { name, arguments? }" } };
    }
    const door = mcpDoors().find((d) => d.mcp?.name === name);
    if (!door) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } };
    }
    try {
      const result = await invokeDoor(door.id, args, ctx);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: false,
        },
      };
    } catch (e) {
      const code = e instanceof CallError ? e.code : "internal";
      const message = e instanceof Error ? e.message : String(e);
      const errPayload = { code, message };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(errPayload, null, 2) }],
          isError: true,
        },
      };
    }
  }

  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
}

/** Run the bounded, concurrent newline-delimited JSON-RPC 2.0 loop over `input` and `write`. */
export async function serveMcp(
  input: NodeJS.ReadableStream,
  write: (line: string) => void,
  ctx: DoorContext,
  maxLineBytes = MCP_MAX_LINE_BYTES,
): Promise<void> {
  const inFlight = new Set<Promise<void>>();
  const dispatch = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    while (inFlight.size >= MCP_MAX_CONCURRENT) {
      await Promise.race(inFlight);
    }
    const task = handleMcpMessage(trimmed, ctx)
      .then((response) => {
        if (response) write(`${JSON.stringify(response)}\n`);
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  let chunks: Buffer[] = [];
  let bytes = 0;
  let oversized = false;
  const emitOversized = () => {
    write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: `Invalid Request: line exceeds ${maxLineBytes} bytes` },
      })}\n`,
    );
  };

  for await (const raw of input) {
    let buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
    while (buf.length > 0) {
      const nl = buf.indexOf(0x0a);
      const part = nl >= 0 ? buf.subarray(0, nl) : buf;
      if (!oversized) {
        if (bytes + part.length > maxLineBytes) {
          oversized = true;
          chunks = [];
          bytes = 0;
        } else if (part.length > 0) {
          chunks.push(part);
          bytes += part.length;
        }
      }
      if (nl < 0) break;
      buf = buf.subarray(nl + 1);
      if (oversized) {
        oversized = false;
        emitOversized();
      } else {
        const line = chunks.length ? Buffer.concat(chunks, bytes).toString("utf8") : "";
        chunks = [];
        bytes = 0;
        await dispatch(line);
      }
    }
  }
  if (oversized) emitOversized();
  else if (bytes > 0) await dispatch(Buffer.concat(chunks, bytes).toString("utf8"));
  await Promise.all(inFlight);
}

export interface McpMainIo {
  input: NodeJS.ReadableStream;
  write: (line: string) => void;
  /** Optional stderr writer used to print a startup hint when run interactively on a TTY. */
  err?: (line: string) => void;
  /** True when stdin is an interactive terminal rather than an MCP client pipe. */
  stdinTty?: boolean;
  statusReport: DoorContext["statusReport"];
  doctorReport: DoorContext["doctorReport"];
  poolReport: DoorContext["poolReport"];
}

export const MCP_TTY_HINT =
  "sessionpipe mcp: listening for JSON-RPC 2.0 on stdio (add to your MCP client config; Ctrl-C to exit)\n";

/** Entry point for `sessionpipe mcp`. */
export async function mcpMain(
  version: string,
  stateDir: string,
  io: McpMainIo,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<void> {
  if (io.stdinTty && io.err) io.err(MCP_TTY_HINT);
  await serveMcp(io.input, io.write, {
    version,
    stateDir,
    cwd,
    env,
    statusReport: io.statusReport,
    doctorReport: io.doctorReport,
    poolReport: io.poolReport,
  });
}
