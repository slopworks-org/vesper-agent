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

const mockCallFetch: FetchLike = async (_input, init) => {
  const body = JSON.parse(String(init?.body)) as {
    id?: number;
    method: string;
    params?: { name?: string };
  };
  if (body.method === "initialize") {
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (body.method === "notifications/initialized") {
    return new Response(null, { status: 405 });
  }
  if (body.method === "tools/call") {
    if (body.params?.name === "failing_tool") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            isError: true,
            content: [{ type: "text", text: "Permission denied" }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          content: [
            { type: "text", text: "Line one" },
            { type: "resource", resource: { text: "Resource body" } },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  return new Response("Not found", { status: 404 });
};

const mockAgentCallFetch: FetchLike = async (_input, init) => {
  const body = JSON.parse(String(init?.body)) as {
    id?: number;
    method: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  };
  if (body.method === "initialize") {
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (body.method === "notifications/initialized") {
    return new Response(null, { status: 204 });
  }
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: body.id,
      result: {
        content: [
          {
            type: "text",
            text: `Called ${body.params?.name} with ${JSON.stringify(body.params?.arguments)}`,
          },
        ],
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

const fetchWithOnlyNotifications: FetchLike = async (_input, init) => {
  const body = JSON.parse(String(init?.body)) as {
    id?: number;
    method: string;
  };
  if (body.method === "initialize") {
    const sse = [
      "event: message",
      `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}`,
      "",
      "event: message",
      `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { data: "working" } })}`,
      "",
    ].join("\n");
    return new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }
  return new Response("Not found", { status: 404 });
};

const fetchWithNotifsThenResult: FetchLike = async (_input, init) => {
  const body = JSON.parse(String(init?.body)) as {
    id?: number;
    method: string;
  };
  if (body.method === "initialize") {
    const sse = [
      "event: message",
      `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}`,
      "",
      "event: message",
      `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { capabilities: {} } })}`,
      "",
    ].join("\n");
    return new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }
  if (body.method === "notifications/initialized") {
    return new Response(null, { status: 202 });
  }
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: "ok-after-notifs" }] },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

const fetchNullIdError: FetchLike = async () =>
  new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const fetchSseNullIdError: FetchLike = async () => {
  const sse = [
    "event: message",
    `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" })}`,
    "",
    "event: message",
    `data: ${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } })}`,
    "",
  ].join("\n");
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};

function createDelayedFetch(delayMs: number): FetchLike {
  return (_input, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("Aborted"));
        return;
      }
      const timer = setTimeout(() => {
        const body = JSON.parse(String(init?.body)) as {
          id?: number;
          method: string;
        };
        if (body.method === "initialize") {
          resolve(
            new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          );
          return;
        }
        if (body.method === "notifications/initialized") {
          resolve(new Response(null, { status: 202 }));
          return;
        }
        resolve(
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result:
                body.method === "tools/list"
                  ? { tools: [] }
                  : { content: [{ type: "text", text: "ok" }] },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
        );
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
    const n1 = sanitizeMcpToolName("my-server", "issues.list/v1", used);
    expect(n1).toBe("mcp__my-server__issues_list_v1");

    const n2 = sanitizeMcpToolName("my-server", "issues.list/v1", used);
    expect(n2).toBe("mcp__my-server__issues_list_v1_2");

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

    const fetchFn: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as {
        id?: number;
        method: string;
        params?: { cursor?: string; name?: string; arguments?: unknown };
      };
      requests.push({
        method: body.method,
        sessionId: headers.get("mcp-session-id"),
        auth: headers.get("authorization"),
        protocol: headers.get("mcp-protocol-version"),
      });

      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {} },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "sess-42",
            },
          },
        );
      }

      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }

      if (body.method === "tools/list") {
        if (!body.params?.cursor) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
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
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        // Second page delivered via SSE stream
        const sse = [
          "event: message",
          `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" })}`,
          "",
          "event: message",
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "create_issue",
                  description: "Create an issue",
                },
              ],
            },
          })}`,
          "",
        ].join("\n");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }

      return new Response("Not found", { status: 404 });
    };

    const tools = await discoverMcpTools(BASE_SERVER, {
      fetchFn,
      lookupFn: publicLookup,
    });

    expect(tools).toEqual([
      {
        name: "create_issue",
        description: "Create an issue",
      },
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
    const ok = await callMcpTool(
      BASE_SERVER,
      "read_doc",
      { id: "1" },
      { fetchFn: mockCallFetch, lookupFn: publicLookup },
    );
    expect(ok).toBe("Line one\nResource body");

    const err = await callMcpTool(
      BASE_SERVER,
      "failing_tool",
      {},
      { fetchFn: mockCallFetch, lookupFn: publicLookup },
    );
    expect(err).toBe("MCP tool error: Permission denied");
  });

  test("ignores SSE server notifications before matching response and fails when only notifications are sent", async () => {
    await expect(
      discoverMcpTools(BASE_SERVER, {
        fetchFn: fetchWithOnlyNotifications,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("did not contain a JSON-RPC message matching id 1");

    const output = await callMcpTool(
      BASE_SERVER,
      "ping",
      {},
      { fetchFn: fetchWithNotifsThenResult, lookupFn: publicLookup },
    );
    expect(output).toBe("ok-after-notifs");
  });

  test("handles JSON-RPC error response with id: null", async () => {
    await expect(
      discoverMcpTools(BASE_SERVER, {
        fetchFn: fetchNullIdError,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("MCP error (-32700) on initialize: Parse error");

    await expect(
      discoverMcpTools(BASE_SERVER, {
        fetchFn: fetchSseNullIdError,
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
        {
          fetchFn: mockCallFetch,
          lookupFn: publicLookup,
        },
      ),
    ).rejects.toThrow("reserved");
  });

  test("enforces one shared operation deadline across multi-step discoverMcpTools and callMcpTool", async () => {
    // Each step takes 45ms -> 3 steps = 135ms total > 90ms overall timeout
    // (Would succeed if each step got a fresh 90ms budget!)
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

    const server: McpServerConnectionConfig = {
      ...BASE_SERVER,
      toolAccessMode: "allowlist",
      toolList: ["list_issues"],
    };

    const agentTools = buildMcpAgentTools(
      server,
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
        {
          name: "delete_issue",
          description: "Delete issue",
        },
      ],
      {
        fetchFn: mockAgentCallFetch,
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

    const out = (await wrapped.function.execute({ state: "open" })) as string;
    expect(out).toBe('Called list_issues with {"state":"open"}');
    expect(sideEffects).toBe(1);
  });
});
