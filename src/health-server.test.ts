import { afterEach, describe, expect, test } from "bun:test";
import {
  createHealthServer,
  type HealthServerHandle,
} from "./health-server.ts";

let activeServer: HealthServerHandle | undefined;

afterEach(async () => {
  await activeServer?.stop();
  activeServer = undefined;
});

describe("createHealthServer", () => {
  test("returns 200 when healthy, 503 when unhealthy, and 404 for unknown routes", async () => {
    let healthy = true;
    activeServer = createHealthServer({
      host: "127.0.0.1",
      port: 0,
      checkHealth: () => healthy,
    });

    const okRes = await fetch(`${activeServer.url}/health`);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });

    healthy = false;
    const unhealthyRes = await fetch(`${activeServer.url}/health`);
    expect(unhealthyRes.status).toBe(503);
    expect(await unhealthyRes.json()).toEqual({ ok: false });

    const notFoundRes = await fetch(`${activeServer.url}/`);
    expect(notFoundRes.status).toBe(404);
  });
});
