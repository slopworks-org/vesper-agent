import { describe, expect, test } from "bun:test";
import {
  buildNavStackForRoute,
  buildRouteUrl,
  parseRouteFromSearch,
  routesEqual,
} from "./routing.ts";
import type { Route } from "./state.ts";

describe("parseRouteFromSearch", () => {
  test("returns home for empty search, home screen, or unknown screen", () => {
    expect(parseRouteFromSearch("")).toEqual({ name: "home" });
    expect(parseRouteFromSearch("?theme=dark")).toEqual({ name: "home" });
    expect(parseRouteFromSearch("?screen=home")).toEqual({ name: "home" });
    expect(parseRouteFromSearch("?screen=nonexistent")).toEqual({
      name: "home",
    });
  });

  test("parses every valid nested screen", () => {
    const screens: Array<
      Exclude<
        Route["name"],
        "home" | "thread-detail" | "provider" | "karma-user" | "mcp-server"
      >
    > = [
      "model",
      "prompt",
      "access",
      "context",
      "media",
      "threads",
      "karma",
      "tools",
      "proactive",
      "diagnostics",
    ];
    for (const screen of screens) {
      expect(parseRouteFromSearch(`?theme=dark&screen=${screen}`)).toEqual({
        name: screen,
      });
    }
  });

  test("parses provider screen for primary and compaction targets", () => {
    expect(parseRouteFromSearch("?screen=provider")).toEqual({
      name: "provider",
      target: "primary",
    });
    expect(parseRouteFromSearch("?screen=provider&target=primary")).toEqual({
      name: "provider",
      target: "primary",
    });
    expect(parseRouteFromSearch("?screen=provider&target=compaction")).toEqual({
      name: "provider",
      target: "compaction",
    });
    expect(parseRouteFromSearch("?screen=provider&target=unknown")).toEqual({
      name: "provider",
      target: "primary",
    });
  });

  test("parses thread-detail with explicit, encoded, and fallback thread keys", () => {
    expect(
      parseRouteFromSearch("?screen=thread-detail&thread=-1002145980112"),
    ).toEqual({
      name: "thread-detail",
      threadKey: "-1002145980112",
    });

    expect(
      parseRouteFromSearch(
        `?screen=thread-detail&thread=${encodeURIComponent("chat:-100123:topic:4")}`,
      ),
    ).toEqual({
      name: "thread-detail",
      threadKey: "chat:-100123:topic:4",
    });

    expect(parseRouteFromSearch("?screen=thread-detail", "fallback-1")).toEqual(
      {
        name: "thread-detail",
        threadKey: "fallback-1",
      },
    );

    expect(
      parseRouteFromSearch("?screen=thread-detail&thread=", "fallback-1"),
    ).toEqual({
      name: "thread-detail",
      threadKey: "fallback-1",
    });
  });

  test("falls back to home for thread-detail when neither query nor fallback exists", () => {
    expect(parseRouteFromSearch("?screen=thread-detail")).toEqual({
      name: "home",
    });
    expect(parseRouteFromSearch("?screen=thread-detail&thread=", "")).toEqual({
      name: "home",
    });
  });

  test("parses karma-user with positive integer userId and falls back to home when invalid", () => {
    expect(parseRouteFromSearch("?screen=karma-user&userId=123456")).toEqual({
      name: "karma-user",
      userId: 123456,
    });
    expect(parseRouteFromSearch("?screen=karma-user")).toEqual({
      name: "home",
    });
    expect(parseRouteFromSearch("?screen=karma-user&userId=0")).toEqual({
      name: "home",
    });
    expect(parseRouteFromSearch("?screen=karma-user&userId=-5")).toEqual({
      name: "home",
    });
    expect(parseRouteFromSearch("?screen=karma-user&userId=abc")).toEqual({
      name: "home",
    });
  });

  test("parses mcp-server with serverId or new and falls back to home when missing", () => {
    expect(parseRouteFromSearch("?screen=mcp-server&serverId=new")).toEqual({
      name: "mcp-server",
      serverId: "new",
    });
    expect(
      parseRouteFromSearch("?screen=mcp-server&serverId=github-docs-a1b2c3"),
    ).toEqual({
      name: "mcp-server",
      serverId: "github-docs-a1b2c3",
    });
    expect(parseRouteFromSearch("?screen=mcp-server")).toEqual({
      name: "home",
    });
    expect(parseRouteFromSearch("?screen=mcp-server&serverId=   ")).toEqual({
      name: "home",
    });
  });
});

describe("buildNavStackForRoute", () => {
  test("builds stack for home, nested screens, and thread-detail", () => {
    expect(buildNavStackForRoute({ name: "home" })).toEqual([{ name: "home" }]);

    expect(buildNavStackForRoute({ name: "context" })).toEqual([
      { name: "home" },
      { name: "context" },
    ]);

    expect(
      buildNavStackForRoute({
        name: "thread-detail",
        threadKey: "chat:-100123:topic:4",
      }),
    ).toEqual([
      { name: "home" },
      { name: "threads" },
      { name: "thread-detail", threadKey: "chat:-100123:topic:4" },
    ]);

    expect(
      buildNavStackForRoute({ name: "provider", target: "primary" }),
    ).toEqual([
      { name: "home" },
      { name: "model" },
      { name: "provider", target: "primary" },
    ]);

    expect(
      buildNavStackForRoute({ name: "provider", target: "compaction" }),
    ).toEqual([
      { name: "home" },
      { name: "model" },
      { name: "provider", target: "compaction" },
    ]);

    expect(buildNavStackForRoute({ name: "karma-user", userId: 42 })).toEqual([
      { name: "home" },
      { name: "karma" },
      { name: "karma-user", userId: 42 },
    ]);

    expect(
      buildNavStackForRoute({ name: "mcp-server", serverId: "github-a1b2c3" }),
    ).toEqual([
      { name: "home" },
      { name: "tools" },
      { name: "mcp-server", serverId: "github-a1b2c3" },
    ]);
  });
});

describe("buildRouteUrl", () => {
  const hash = "#tgWebAppData=user%3D123&tgWebAppPlatform=ios";

  test("preserves hash, unrelated query params, and non-root pathname", () => {
    expect(
      buildRouteUrl(
        {
          pathname: "/admin/",
          search: "?theme=dark&foo=bar",
          hash,
        },
        { name: "threads" },
      ),
    ).toBe(`/admin/?theme=dark&foo=bar&screen=threads${hash}`);
  });

  test("sets screen and thread on thread-detail", () => {
    expect(
      buildRouteUrl(
        {
          pathname: "/",
          search: "?theme=dark",
          hash,
        },
        { name: "thread-detail", threadKey: "chat:-100123:topic:4" },
      ),
    ).toBe(
      `/?theme=dark&screen=thread-detail&thread=chat%3A-100123%3Atopic%3A4${hash}`,
    );
  });

  test("removes thread when navigating to non-thread-detail screen", () => {
    expect(
      buildRouteUrl(
        {
          pathname: "/admin/",
          search: "?theme=dark&screen=thread-detail&thread=chat%3A-100123",
          hash,
        },
        { name: "threads" },
      ),
    ).toBe(`/admin/?theme=dark&screen=threads${hash}`);
  });

  test("removes screen and thread when navigating to home", () => {
    expect(
      buildRouteUrl(
        {
          pathname: "/admin/",
          search: "?theme=dark&foo=bar&screen=thread-detail&thread=-100123",
          hash,
        },
        { name: "home" },
      ),
    ).toBe(`/admin/?theme=dark&foo=bar${hash}`);

    expect(
      buildRouteUrl(
        {
          pathname: "/",
          search: "?screen=model",
          hash,
        },
        { name: "home" },
      ),
    ).toBe(`/${hash}`);
  });

  test("builds and cleans provider target query params", () => {
    expect(
      buildRouteUrl(
        { pathname: "/", search: "?theme=dark", hash },
        { name: "provider", target: "primary" },
      ),
    ).toBe(`/?theme=dark&screen=provider${hash}`);

    expect(
      buildRouteUrl(
        { pathname: "/", search: "?theme=dark", hash },
        { name: "provider", target: "compaction" },
      ),
    ).toBe(`/?theme=dark&screen=provider&target=compaction${hash}`);

    expect(
      buildRouteUrl(
        {
          pathname: "/",
          search: "?theme=dark&screen=provider&target=compaction",
          hash,
        },
        { name: "model" },
      ),
    ).toBe(`/?theme=dark&screen=model${hash}`);
  });

  test("builds and cleans karma and karma-user query params", () => {
    expect(
      buildRouteUrl(
        { pathname: "/", search: "?theme=dark", hash },
        { name: "karma" },
      ),
    ).toBe(`/?theme=dark&screen=karma${hash}`);

    expect(
      buildRouteUrl(
        { pathname: "/", search: "?theme=dark", hash },
        { name: "karma-user", userId: 98765 },
      ),
    ).toBe(`/?theme=dark&screen=karma-user&userId=98765${hash}`);

    expect(
      buildRouteUrl(
        {
          pathname: "/",
          search: "?theme=dark&screen=karma-user&userId=98765",
          hash,
        },
        { name: "karma" },
      ),
    ).toBe(`/?theme=dark&screen=karma${hash}`);

    expect(
      buildRouteUrl(
        {
          pathname: "/",
          search: "?theme=dark&screen=karma-user&userId=98765",
          hash,
        },
        { name: "home" },
      ),
    ).toBe(`/?theme=dark${hash}`);
  });

  test("builds and cleans tools and mcp-server query params", () => {
    expect(
      buildRouteUrl(
        { pathname: "/", search: "?theme=dark", hash },
        { name: "tools" },
      ),
    ).toBe(`/?theme=dark&screen=tools${hash}`);

    expect(
      buildRouteUrl(
        { pathname: "/", search: "?theme=dark", hash },
        { name: "mcp-server", serverId: "new" },
      ),
    ).toBe(`/?theme=dark&screen=mcp-server&serverId=new${hash}`);

    expect(
      buildRouteUrl(
        {
          pathname: "/",
          search: "?theme=dark&screen=mcp-server&serverId=github-123",
          hash,
        },
        { name: "tools" },
      ),
    ).toBe(`/?theme=dark&screen=tools${hash}`);

    expect(
      buildRouteUrl(
        {
          pathname: "/",
          search: "?theme=dark&screen=mcp-server&serverId=github-123",
          hash,
        },
        { name: "home" },
      ),
    ).toBe(`/?theme=dark${hash}`);
  });
});

describe("routesEqual", () => {
  test("compares standard, thread-detail, and provider routes accurately", () => {
    expect(routesEqual({ name: "home" }, { name: "home" })).toBe(true);
    expect(routesEqual({ name: "home" }, { name: "threads" })).toBe(false);
    expect(
      routesEqual(
        { name: "thread-detail", threadKey: "abc" },
        { name: "thread-detail", threadKey: "abc" },
      ),
    ).toBe(true);
    expect(
      routesEqual(
        { name: "thread-detail", threadKey: "abc" },
        { name: "thread-detail", threadKey: "def" },
      ),
    ).toBe(false);
    expect(
      routesEqual(
        { name: "thread-detail", threadKey: "abc" },
        { name: "threads" },
      ),
    ).toBe(false);
    expect(
      routesEqual(
        { name: "provider", target: "primary" },
        { name: "provider", target: "primary" },
      ),
    ).toBe(true);
    expect(
      routesEqual(
        { name: "provider", target: "primary" },
        { name: "provider", target: "compaction" },
      ),
    ).toBe(false);
    expect(
      routesEqual(
        { name: "karma-user", userId: 10 },
        { name: "karma-user", userId: 10 },
      ),
    ).toBe(true);
    expect(
      routesEqual(
        { name: "karma-user", userId: 10 },
        { name: "karma-user", userId: 20 },
      ),
    ).toBe(false);
    expect(routesEqual({ name: "karma" }, { name: "karma" })).toBe(true);
    expect(routesEqual({ name: "tools" }, { name: "tools" })).toBe(true);
    expect(routesEqual({ name: "proactive" }, { name: "proactive" })).toBe(
      true,
    );
    expect(
      routesEqual(
        { name: "mcp-server", serverId: "a" },
        { name: "mcp-server", serverId: "a" },
      ),
    ).toBe(true);
    expect(
      routesEqual(
        { name: "mcp-server", serverId: "a" },
        { name: "mcp-server", serverId: "b" },
      ),
    ).toBe(false);
  });
});
