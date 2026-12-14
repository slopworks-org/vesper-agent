import type { Server } from "bun";
import { type Logger, serializeError } from "./log.ts";

export interface HealthServerOptions {
  host: string;
  port: number;
  checkHealth: () => boolean;
  logger?: Logger | undefined;
}

export interface HealthServerHandle {
  server: Server<undefined>;
  url: string;
  stop: () => Promise<void>;
}

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: SECURITY_HEADERS,
  });
}

export function createHealthServer(
  options: HealthServerOptions,
): HealthServerHandle {
  const server = Bun.serve({
    hostname: options.host,
    port: options.port,
    fetch(request) {
      try {
        const url = new URL(request.url);
        if (
          request.method.toUpperCase() === "GET" &&
          url.pathname === "/health"
        ) {
          const ok = options.checkHealth();
          return jsonResponse({ ok }, ok ? 200 : 503);
        }
        return jsonResponse({ error: "Not found." }, 404);
      } catch (error) {
        if (options.logger) {
          options.logger.error("health_server_error", serializeError(error));
        } else {
          console.error("Unhandled health server error:", error);
        }
        return jsonResponse({ error: "Internal server error." }, 500);
      }
    },
  });

  const boundHost =
    server.hostname === "0.0.0.0"
      ? "127.0.0.1"
      : (server.hostname ?? options.host);

  return {
    server,
    url: `http://${boundHost}:${server.port}`,
    async stop(): Promise<void> {
      await server.stop(true);
    },
  };
}
