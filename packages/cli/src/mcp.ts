// SPDX-License-Identifier: Apache-2.0
// Native stdio MCP door (`sessionpipe mcp`, RFC 0001 §4 step 5): newline-delimited
// JSON-RPC 2.0 server exposing every proto-defined tool where `doors` includes `mcp`.
// Zero external dependencies; tool names, descriptions, input schemas, and safety
// annotations come directly from `shared/doors.json` (`packages/core/gen/doors.ts`).
import { createInterface } from "node:readline";
import { CallError, type DoorContext, invokeDoor } from "./doors/handlers.js";
import { mcpDoors } from "./doors/table.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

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
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
  };
}[] {
  return mcpDoors().map((d) => ({
    name: d.mcp!.name,
    description: d.description,
    inputSchema: d.input_schema as Record<string, unknown>,
    annotations: {
      readOnlyHint: d.mcp!.read_only,
      destructiveHint: d.mcp!.destructive,
      idempotentHint: d.mcp!.idempotent,
    },
  }));
}

/** Handle one JSON-RPC 2.0 message. Returns null for notifications (no response expected). */
export async function handleMcpMessage(raw: string, ctx: DoorContext): Promise<JsonRpcResponse | null> {
  let msg: JsonRpcRequest;
  try {
    msg = JSON.parse(raw) as JsonRpcRequest;
  } catch {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string")
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };

  const id = typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null;
  const isNotification = msg.id === undefined;

  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") return null;

  if (msg.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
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
    const params = msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : null;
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
      const message = (e as Error).message;
      const errPayload = { code, message };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(errPayload, null, 2) }],
          structuredContent: errPayload,
          isError: true,
        },
      };
    }
  }

  if (isNotification) return null;
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
}

/** Run the newline-delimited JSON-RPC 2.0 loop over `input` and `write`. */
export async function serveMcp(
  input: NodeJS.ReadableStream,
  write: (line: string) => void,
  ctx: DoorContext,
): Promise<void> {
  const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const response = await handleMcpMessage(trimmed, ctx);
    if (response) write(`${JSON.stringify(response)}\n`);
  }
}

export interface McpMainIo {
  input: NodeJS.ReadableStream;
  write: (line: string) => void;
  runCliJson: DoorContext["runCliJson"];
}

/** Entry point for `sessionpipe mcp`. */
export async function mcpMain(
  version: string,
  stateDir: string,
  io: McpMainIo,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<void> {
  await serveMcp(io.input, io.write, {
    version,
    stateDir,
    cwd,
    env,
    runCliJson: io.runCliJson,
  });
}
