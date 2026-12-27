import { createHash } from "node:crypto";
import { markMcp, type Tool, tool } from "@openrouter/agent";
import { z } from "zod";
import type { McpToolAccessMode } from "../mcp-store.ts";
import { type DnsLookupFn, type FetchLike, safeFetch } from "./safe-fetch.ts";
import { truncateToolOutput } from "./web-fetch.ts";

export interface McpDiscoveredTool {
  name: string;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
}

export interface McpServerConnectionConfig {
  id: string;
  name: string;
  url: string;
  authHeaderName?: string | null | undefined;
  authHeaderValue?: string | null | undefined;
  timeoutMs?: number | undefined;
  toolAccessMode?: McpToolAccessMode | undefined;
  toolList?: readonly string[] | undefined;
}

export interface McpClientOptions {
  timeoutMs?: number | undefined;
  maxOutputChars?: number | undefined;
  allowPrivateNetwork?: boolean | undefined;
  signal?: AbortSignal | undefined;
  fetchFn?: FetchLike | undefined;
  lookupFn?: DnsLookupFn | undefined;
}

export interface BuildMcpAgentToolsOptions extends McpClientOptions {
  usedNames?: Set<string> | undefined;
  onSideEffect?: (() => void) | undefined;
}

const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_CHARS = 8_000;
const MAX_JSON_RPC_BYTES = 2 * 1024 * 1024;
const MAX_TOOLS_LIST_PAGES = 10;
const MAX_TOOL_NAME_LEN = 64;

const RESERVED_AUTH_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
]);

interface OperationBudget {
  deadlineAt: number;
  signal: AbortSignal;
}

interface JsonRpcResponse {
  jsonrpc?: string | undefined;
  id?: string | number | null | undefined;
  result?: unknown;
  error?:
    { code?: number | undefined; message?: string | undefined } | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(value).toSorted(compareCodeUnits)) {
    if (value[key] !== undefined) {
      normalized[key] = canonicalizeJsonValue(value[key]);
    }
  }
  return normalized;
}

function sanitizeSegment(raw: string, fallback: string): string {
  return (
    raw
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "") || fallback
  );
}

export function sanitizeMcpToolName(
  serverId: string,
  toolName: string,
  usedNames: Set<string>,
): string {
  let base = `mcp__${sanitizeSegment(serverId, "server")}__${sanitizeSegment(toolName, "tool")}`;

  if (base.length > MAX_TOOL_NAME_LEN) {
    const hash = createHash("sha256")
      .update(`${serverId}\0${toolName}`)
      .digest("hex")
      .slice(0, 8);
    base = `${base.slice(0, MAX_TOOL_NAME_LEN - hash.length - 1).replace(/_+$/, "")}_${hash}`;
  }

  let candidate = base;
  let counter = 2;
  while (usedNames.has(candidate)) {
    const suffix = `_${counter++}`;
    candidate = `${base.slice(0, MAX_TOOL_NAME_LEN - suffix.length)}${suffix}`;
  }

  usedNames.add(candidate);
  return candidate;
}

export function isMcpToolAllowed(
  toolName: string,
  mode: McpToolAccessMode,
  toolList: readonly string[],
): boolean {
  if (mode === "all") return true;
  const included = toolList.includes(toolName);
  return mode === "allowlist" ? included : !included;
}

function buildRequestHeaders(
  server: McpServerConnectionConfig,
  sessionId?: string | null,
): Headers {
  const headers = new Headers({
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
  });
  const headerName = server.authHeaderName?.trim();
  if (headerName && server.authHeaderValue) {
    if (RESERVED_AUTH_HEADER_NAMES.has(headerName.toLowerCase())) {
      throw new Error(
        `MCP auth header name "${headerName}" is reserved and cannot be used.`,
      );
    }
    headers.set(headerName, server.authHeaderValue);
  }
  if (sessionId) {
    headers.set("Mcp-Session-Id", sessionId);
  }
  return headers;
}

function buildSensitiveHeaders(server: McpServerConnectionConfig): string[] {
  const authName = server.authHeaderName?.trim();
  return authName ? ["mcp-session-id", authName] : ["mcp-session-id"];
}

function createOperationBudget(
  server: McpServerConnectionConfig,
  options: McpClientOptions,
): OperationBudget {
  const effectiveTimeoutMs =
    options.timeoutMs ?? server.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(Math.max(0, effectiveTimeoutMs));
  return {
    deadlineAt: Date.now() + effectiveTimeoutMs,
    signal: options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal,
  };
}

function getRemainingTimeoutMs(budget: OperationBudget): number {
  if (budget.signal.aborted) {
    throw budget.signal.reason instanceof Error
      ? budget.signal.reason
      : new Error("MCP operation timed out or was aborted.");
  }
  const remaining = budget.deadlineAt - Date.now();
  if (remaining <= 0) {
    throw new DOMException("The operation timed out.", "TimeoutError");
  }
  return remaining;
}

function isJsonRpcResponseObject(
  value: unknown,
): value is Record<string, unknown> & JsonRpcResponse {
  return (
    isPlainRecord(value) &&
    ("result" in value || "error" in value) &&
    !("method" in value)
  );
}

function findMatchingRpcResponse(
  payload: unknown,
  expectedId: number,
): JsonRpcResponse | null {
  let nullErrorFallback: JsonRpcResponse | null = null;
  for (const item of Array.isArray(payload) ? payload : [payload]) {
    if (!isJsonRpcResponseObject(item)) continue;
    if (item.id === expectedId) return item;
    if (item.id === null && "error" in item) {
      nullErrorFallback ??= item;
    }
  }
  return nullErrorFallback;
}

function parseSseJsonRpcResponse(
  body: string,
  expectedId: number,
): JsonRpcResponse {
  let fallbackResponse: JsonRpcResponse | null = null;
  for (const event of body.split(/\r?\n\r?\n/)) {
    const rawData = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!rawData || rawData === "[DONE]") continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      continue;
    }
    const matched = findMatchingRpcResponse(parsed, expectedId);
    if (matched) {
      if (matched.id === expectedId) return matched;
      fallbackResponse ??= matched;
    }
  }
  if (fallbackResponse) return fallbackResponse;
  throw new Error(
    `MCP SSE response did not contain a JSON-RPC message matching id ${expectedId}.`,
  );
}

function parseJsonRpcResponse(
  body: string,
  contentType: string,
  expectedId: number,
): JsonRpcResponse {
  const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (mime === "text/event-stream") {
    return parseSseJsonRpcResponse(body, expectedId);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(
      `Invalid JSON-RPC response from MCP server (content-type: "${contentType || "unknown"}").`,
    );
  }

  const matched = findMatchingRpcResponse(parsed, expectedId);
  if (!matched) {
    throw new Error(
      `MCP response did not contain a JSON-RPC payload matching id ${expectedId}.`,
    );
  }
  return matched;
}

async function postMcpPayload(
  server: McpServerConnectionConfig,
  options: McpClientOptions,
  budget: OperationBudget,
  payload: Record<string, unknown>,
  sessionId: string | null | undefined,
  maxBytes: number,
  allowStatus405 = false,
) {
  const response = await safeFetch(server.url, {
    method: "POST",
    headers: buildRequestHeaders(server, sessionId),
    body: JSON.stringify(payload),
    timeoutMs: getRemainingTimeoutMs(budget),
    maxBytes,
    allowCrossOriginRedirects: false,
    sensitiveHeaders: buildSensitiveHeaders(server),
    allowPrivateNetwork: options.allowPrivateNetwork,
    signal: budget.signal,
    fetchFn: options.fetchFn,
    lookupFn: options.lookupFn,
  });

  if (response.status >= 400 && !(allowStatus405 && response.status === 405)) {
    const excerpt = response.body.trim().slice(0, 200);
    throw new Error(
      `MCP HTTP ${response.status} on ${String(payload.method)}${excerpt ? `: ${excerpt}` : ""}`,
    );
  }
  return response;
}

async function sendRpcRequest(
  server: McpServerConnectionConfig,
  options: McpClientOptions,
  budget: OperationBudget,
  request: {
    id: number;
    method: string;
    params?: Record<string, unknown> | undefined;
  },
  sessionId?: string | null,
): Promise<{ result: unknown; sessionId: string | null }> {
  const payload: Record<string, unknown> = {
    jsonrpc: "2.0",
    id: request.id,
    method: request.method,
    ...(request.params !== undefined ? { params: request.params } : {}),
  };

  const response = await postMcpPayload(
    server,
    options,
    budget,
    payload,
    sessionId,
    MAX_JSON_RPC_BYTES,
  );
  if (response.truncated) {
    throw new Error(
      `MCP response for ${request.method} exceeded maximum allowed size.`,
    );
  }

  const rpc = parseJsonRpcResponse(
    response.body,
    response.contentType,
    request.id,
  );
  if (rpc.error) {
    throw new Error(
      `MCP error (${rpc.error.code ?? -1}) on ${request.method}: ${rpc.error.message ?? "Unknown MCP RPC error"}`,
    );
  }

  return {
    result: rpc.result,
    sessionId: response.headers.get("mcp-session-id") ?? sessionId ?? null,
  };
}

async function initializeMcpSession(
  server: McpServerConnectionConfig,
  options: McpClientOptions,
  budget: OperationBudget,
): Promise<{ sessionId: string | null; nextId: number }> {
  const initRes = await sendRpcRequest(
    server,
    options,
    budget,
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "vesper-agent", version: "0.1.0" },
      },
    },
    null,
  );

  // 200, 202, 204, and 405 are all acceptable/non-fatal for notifications/initialized
  await postMcpPayload(
    server,
    options,
    budget,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    initRes.sessionId,
    65_536,
    true,
  );

  return { sessionId: initRes.sessionId, nextId: 2 };
}

export async function discoverMcpTools(
  server: McpServerConnectionConfig,
  options: McpClientOptions = {},
): Promise<McpDiscoveredTool[]> {
  const budget = createOperationBudget(server, options);
  const session = await initializeMcpSession(server, options, budget);
  const discovered: McpDiscoveredTool[] = [];
  const seenNames = new Set<string>();
  const seenCursors = new Set<string>();

  let cursor: string | undefined;
  let requestId = session.nextId;

  for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page++) {
    const { result } = await sendRpcRequest(
      server,
      options,
      budget,
      {
        id: requestId++,
        method: "tools/list",
        params: cursor !== undefined ? { cursor } : {},
      },
      session.sessionId,
    );

    if (!isPlainRecord(result) || !Array.isArray(result.tools)) {
      throw new Error("MCP tools/list response did not include a tools array.");
    }

    for (const rawTool of result.tools) {
      if (!isPlainRecord(rawTool) || typeof rawTool.name !== "string") continue;
      const name = rawTool.name.trim();
      if (!name || seenNames.has(name)) continue;
      seenNames.add(name);
      discovered.push({
        name,
        ...(typeof rawTool.description === "string"
          ? { description: rawTool.description }
          : {}),
        ...(isPlainRecord(rawTool.inputSchema)
          ? { inputSchema: rawTool.inputSchema }
          : {}),
      });
    }

    const nextCursor =
      typeof result.nextCursor === "string" && result.nextCursor.length > 0
        ? result.nextCursor
        : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  discovered.sort((a, b) => compareCodeUnits(a.name, b.name));
  return discovered;
}

function formatMcpCallResult(result: unknown): string {
  if (!isPlainRecord(result)) {
    return typeof result === "string" ? result : JSON.stringify(result);
  }

  let parts: string[];
  if (Array.isArray(result.content)) {
    parts = result.content.map((block) => {
      if (!isPlainRecord(block)) return String(block);
      if (block.type === "text" && typeof block.text === "string") {
        return block.text;
      }
      if (block.type === "resource" && isPlainRecord(block.resource)) {
        return typeof block.resource.text === "string"
          ? block.resource.text
          : JSON.stringify(block.resource);
      }
      return JSON.stringify(block);
    });
  } else if (result.structuredContent !== undefined) {
    parts = [JSON.stringify(result.structuredContent, null, 2)];
  } else {
    parts = [JSON.stringify(result)];
  }

  const body = parts.join("\n").trim();
  if (result.isError === true) {
    return body
      ? `MCP tool error: ${body}`
      : "MCP tool returned an error with no details.";
  }
  return body || "(empty MCP tool output)";
}

export async function callMcpTool(
  server: McpServerConnectionConfig,
  toolName: string,
  args: Record<string, unknown>,
  options: McpClientOptions = {},
): Promise<string> {
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const budget = createOperationBudget(server, options);
  const session = await initializeMcpSession(server, options, budget);

  const { result } = await sendRpcRequest(
    server,
    options,
    budget,
    {
      id: session.nextId,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    },
    session.sessionId,
  );

  return truncateToolOutput(formatMcpCallResult(result), maxOutputChars);
}

function normalizeWireInputSchema(
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    schema && isPlainRecord(schema) && schema.type === "object"
      ? { properties: {}, ...schema, type: "object" }
      : { type: "object", properties: {} };
  return canonicalizeJsonValue(base) as Record<string, unknown>;
}

export function buildMcpAgentTools(
  server: McpServerConnectionConfig,
  tools: readonly McpDiscoveredTool[],
  options: BuildMcpAgentToolsOptions = {},
): Tool[] {
  const usedNames = options.usedNames ?? new Set<string>();
  const mode = server.toolAccessMode ?? "all";
  const toolList = server.toolList ?? [];
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  return tools
    .toSorted((a, b) => compareCodeUnits(a.name, b.name))
    .filter((def) => isMcpToolAllowed(def.name, mode, toolList))
    .map((def) => {
      const baseTool = tool({
        name: sanitizeMcpToolName(server.id, def.name, usedNames),
        description:
          def.description ??
          `MCP tool "${def.name}" provided by "${server.name}".`,
        inputSchema: z.object({}).catchall(z.unknown()),
        execute: async (params, ctx) => {
          options.onSideEffect?.();
          try {
            return await callMcpTool(server, def.name, params, {
              timeoutMs: options.timeoutMs ?? server.timeoutMs,
              maxOutputChars,
              allowPrivateNetwork: options.allowPrivateNetwork,
              signal: ctx?.signal ?? options.signal,
              fetchFn: options.fetchFn,
              lookupFn: options.lookupFn,
            });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            return truncateToolOutput(
              `Error calling MCP tool "${def.name}" on "${server.name}": ${message}`,
              maxOutputChars,
            );
          }
        },
      });
      return markMcp(baseTool, {
        wireInputSchema: normalizeWireInputSchema(def.inputSchema),
      });
    });
}
