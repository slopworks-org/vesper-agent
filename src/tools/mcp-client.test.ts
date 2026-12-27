import { describe, expect, test } from "bun:test";
import { isMcpTool, isRegularExecuteTool } from "@openrouter/agent";
import {
  buildMcpAgentTools,
  callMcpTool,
  discoverMcpTools,
  isMcpToolAllowed,
  type McpServerConnectionConfig,
  sanitizeMcpToolName,
} from "./mcp-client.ts";
import type { DnsLookupFn, FetchLike } from "./safe-fetch.ts";

const publicLookup: DnsLookupFn = async () => [
  { address: "93.184.216.34", family: 4 },
];

const BASE_SERVER: McpServerConnectionConfig = {
  id: "linear-a1b2c3",
  name: "Linear",
  url: "https://mcp.example.com/rpc",
  authHeaderName: "Authorization",
  authHeaderValue: "Bearer secret-key",
  timeoutMs: 10_000,
};

type RpcBody = {
  id?: number;
  method: string;
  params?: {
    cursor?: string;
    name?: string;
    arguments?: Record<string, unknown>;
  };
};

function rpcJson(
  payload: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", ...payload }), {
    status: 200,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function sseResp(events: Record<string, unknown>[]): Response {
  const sse = `${events
    .map(
      (e) =>
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...e })}\n`,
    )
    .join("\n")}\n`;
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function mockRpcFetch(
  handler: (body: RpcBody, headers: Headers) => Response | undefined | void,
  notifStatus = 202,
): FetchLike {
  return async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as RpcBody;
    const custom = handler(body, new Headers(init?.headers));
    if (custom) return custom;
    if (body.method === "initialize")
      return rpcJson({ id: body.id, result: {} });
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: notifStatus });
    }
    return new Response("Not found", { status: 404 });
  };
}

function createDelayedFetch(delayMs: number): FetchLike {
  const inner = mockRpcFetch((body) =>
    body.method === "tools/list"
      ? rpcJson({ id: body.id, result: { tools: [] } })
      : body.method === "tools/call"
        ? rpcJson({
            id: body.id,
            result: { content: [{ type: "text", text: "ok" }] },
          })
        : undefined,
  );
  return (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("Aborted"));
        return;
      }
      const timer = setTimeout(() => {
        void Promise.resolve(inner(input, init)).then(resolve, reject);
      }, delayMs);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason ?? new Error("Aborted"));
        },
        { once: true },
      );
    });
}

describe("sanitizeMcpToolName and isMcpToolAllowed", () => {
  test("sanitizes tool names, respects 64-char limit, and resolves collisions deterministically", () => {
    const used = new Set<string>();
    expect(sanitizeMcpToolName("my-server", "issues.list/v1", used)).toBe(
      "mcp__my-server__issues_list_v1",
    );
    expect(sanitizeMcpToolName("my-server", "issues.list/v1", used)).toBe(
      "mcp__my-server__issues_list_v1_2",
    );

    const longName = sanitizeMcpToolName(
      "very-long-server-identifier-name-here",
      "extremely_long_mcp_tool_name_that_exceeds_sixty_four_characters_total",
      used,
    );
    expect(longName.length).toBeLessThanOrEqual(64);
    expect(/^[a-zA-Z0-9_-]+$/.test(longName)).toBe(true);
  });

  test("filters tools by all, allowlist, and blocklist modes", () => {
    expect(isMcpToolAllowed("foo", "all", [])).toBe(true);
    expect(isMcpToolAllowed("foo", "allowlist", ["foo", "bar"])).toBe(true);
    expect(isMcpToolAllowed("baz", "allowlist", ["foo", "bar"])).toBe(false);
    expect(isMcpToolAllowed("foo", "blocklist", ["foo"])).toBe(false);
    expect(isMcpToolAllowed("bar", "blocklist", ["foo"])).toBe(true);
  });
});

describe("discoverMcpTools and callMcpTool", () => {
  test("performs Streamable HTTP handshake, forwards session & auth headers, paginates tools/list, and handles SSE responses", async () => {
    const requests: Array<{
      method: string;
      sessionId: string | null;
      auth: string | null;
      protocol: string | null;
    }> = [];

    const fetchFn = mockRpcFetch((body, headers) => {
      requests.push({
        method: body.method,
        sessionId: headers.get("mcp-session-id"),
        auth: headers.get("authorization"),
        protocol: headers.get("mcp-protocol-version"),
      });

      if (body.method === "initialize") {
        return rpcJson(
          {
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {} },
          },
          { "mcp-session-id": "sess-42" },
        );
      }
      if (body.method === "tools/list") {
        if (!body.params?.cursor) {
          return rpcJson({
            id: body.id,
            result: {
              tools: [
                {
                  name: "list_issues",
                  description: "List issues",
                  inputSchema: {
                    type: "object",
                    properties: { team: { type: "string" } },
                  },
                },
              ],
              nextCursor: "page-2",
            },
          });
        }
        return sseResp([
          { method: "notifications/progress" },
          {
            id: body.id,
            result: {
              tools: [{ name: "create_issue", description: "Create an issue" }],
            },
          },
        ]);
      }
      return undefined;
    });

    const tools = await discoverMcpTools(BASE_SERVER, {
      fetchFn,
      lookupFn: publicLookup,
    });

    expect(tools).toEqual([
      { name: "create_issue", description: "Create an issue" },
      {
        name: "list_issues",
        description: "List issues",
        inputSchema: {
          type: "object",
          properties: { team: { type: "string" } },
        },
      },
    ]);
    expect(requests.map((r) => r.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/list",
    ]);
    expect(requests[0]?.auth).toBe("Bearer secret-key");
    expect(requests[0]?.protocol).toBe("2025-03-26");
    expect(requests[1]?.sessionId).toBe("sess-42");
    expect(requests[2]?.sessionId).toBe("sess-42");
  });

  test("extracts text, resource, and error blocks from tools/call and caps output", async () => {
    const fetchFn = mockRpcFetch((body) => {
      if (body.method !== "tools/call") return undefined;
      return body.params?.name === "failing_tool"
        ? rpcJson({
            id: body.id,
            result: {
              isError: true,
              content: [{ type: "text", text: "Permission denied" }],
            },
          })
        : rpcJson({
            id: body.id,
            result: {
              content: [
                { type: "text", text: "Line one" },
                { type: "resource", resource: { text: "Resource body" } },
              ],
            },
          });
    }, 405);

    expect(
      await callMcpTool(
        BASE_SERVER,
        "read_doc",
        { id: "1" },
        { fetchFn, lookupFn: publicLookup },
      ),
    ).toBe("Line one\nResource body");

    expect(
      await callMcpTool(
        BASE_SERVER,
        "failing_tool",
        {},
        { fetchFn, lookupFn: publicLookup },
      ),
    ).toBe("MCP tool error: Permission denied");
  });

  test("ignores SSE server notifications before matching response and fails when only notifications are sent", async () => {
    const onlyNotifs = mockRpcFetch((body) =>
      body.method === "initialize"
        ? sseResp([
            { method: "notifications/progress", params: { progress: 1 } },
            { method: "notifications/message", params: { data: "working" } },
          ])
        : undefined,
    );
    await expect(
      discoverMcpTools(BASE_SERVER, {
        fetchFn: onlyNotifs,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("did not contain a JSON-RPC message matching id 1");

    const notifsThenResult = mockRpcFetch((body) => {
      if (body.method === "initialize") {
        return sseResp([
          { method: "notifications/progress", params: { progress: 1 } },
          { id: body.id, result: { capabilities: {} } },
        ]);
      }
      if (body.method === "tools/call") {
        return rpcJson({
          id: body.id,
          result: { content: [{ type: "text", text: "ok-after-notifs" }] },
        });
      }
      return undefined;
    });
    expect(
      await callMcpTool(
        BASE_SERVER,
        "ping",
        {},
        { fetchFn: notifsThenResult, lookupFn: publicLookup },
      ),
    ).toBe("ok-after-notifs");
  });

  test("handles JSON-RPC error response with id: null", async () => {
    await expect(
      discoverMcpTools(BASE_SERVER, {
        fetchFn: async () =>
          rpcJson({
            id: null,
            error: { code: -32700, message: "Parse error" },
          }),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("MCP error (-32700) on initialize: Parse error");

    await expect(
      discoverMcpTools(BASE_SERVER, {
        fetchFn: async () =>
          sseResp([
            { method: "notifications/progress" },
            { id: null, error: { code: -32600, message: "Invalid Request" } },
          ]),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("MCP error (-32600) on initialize: Invalid Request");
  });

  test("rejects cross-origin and protocol-downgrade redirects and reserved auth headers", async () => {
    await expect(
      discoverMcpTools(BASE_SERVER, {
        fetchFn: async () =>
          new Response(null, {
            status: 307,
            headers: { location: "https://evil.example.net/steal" },
          }),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("Cross-origin redirect");

    await expect(
      discoverMcpTools(BASE_SERVER, {
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://mcp.example.com/rpc" },
          }),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("Redirect protocol downgrade");

    await expect(
      discoverMcpTools(
        {
          ...BASE_SERVER,
          authHeaderName: "Content-Type",
          authHeaderValue: "text/plain",
        },
        { fetchFn: mockRpcFetch(() => undefined), lookupFn: publicLookup },
      ),
    ).rejects.toThrow("reserved");
  });

  test("enforces one shared operation deadline across multi-step discoverMcpTools and callMcpTool", async () => {
    await expect(
      discoverMcpTools(BASE_SERVER, {
        timeoutMs: 90,
        fetchFn: createDelayedFetch(45),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow();

    await expect(
      callMcpTool(
        BASE_SERVER,
        "slow_tool",
        {},
        {
          timeoutMs: 90,
          fetchFn: createDelayedFetch(45),
          lookupFn: publicLookup,
        },
      ),
    ).rejects.toThrow();
  });
});

describe("buildMcpAgentTools", () => {
  test("brands MCP tools with wireInputSchema, enforces allowlist, and triggers onSideEffect", async () => {
    let sideEffects = 0;
    const fetchFn = mockRpcFetch(
      (body) =>
        body.method === "tools/call"
          ? rpcJson({
              id: body.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: `Called ${body.params?.name} with ${JSON.stringify(body.params?.arguments)}`,
                  },
                ],
              },
            })
          : undefined,
      204,
    );

    const agentTools = buildMcpAgentTools(
      {
        ...BASE_SERVER,
        toolAccessMode: "allowlist",
        toolList: ["list_issues"],
      },
      [
        {
          name: "list_issues",
          description: "List issues",
          inputSchema: {
            type: "object",
            properties: { state: { type: "string" } },
            required: ["state"],
          },
        },
        { name: "delete_issue", description: "Delete issue" },
      ],
      {
        fetchFn,
        lookupFn: publicLookup,
        onSideEffect: () => {
          sideEffects++;
        },
      },
    );

    expect(agentTools).toHaveLength(1);
    const wrapped = agentTools[0]!;
    expect(isMcpTool(wrapped)).toBe(true);
    expect(isRegularExecuteTool(wrapped)).toBe(true);
    if (!isRegularExecuteTool(wrapped)) {
      throw new Error("Expected regular execute tool");
    }

    expect(wrapped.function.name).toBe("mcp__linear-a1b2c3__list_issues");
    expect(wrapped.function.wireInputSchema).toEqual({
      type: "object",
      properties: { state: { type: "string" } },
      required: ["state"],
    });
    expect(await wrapped.function.execute({ state: "open" })).toBe(
      'Called list_issues with {"state":"open"}',
    );
    expect(sideEffects).toBe(1);
  });
});
