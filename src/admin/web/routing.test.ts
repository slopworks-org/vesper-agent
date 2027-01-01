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
    for (const search of [
      "",
      "?theme=dark",
      "?screen=home",
      "?screen=nonexistent",
    ]) {
      expect(parseRouteFromSearch(search)).toEqual({ name: "home" });
    }
  });

  test("parses every valid nested screen", () => {
    const screens: Array<
      Exclude<
        Route["name"],
        | "home"
        | "thread-detail"
        | "provider"
        | "karma-user"
        | "mcp-server"
        | "access-chat"
      >
    > = [
      "model",
      "prompt",
      "aliases",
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
    const cases: ReadonlyArray<[string, Route]> = [
      ["?screen=provider", { name: "provider", target: "primary" }],
      [
        "?screen=provider&target=primary",
        { name: "provider", target: "primary" },
      ],
      [
        "?screen=provider&target=compaction",
        { name: "provider", target: "compaction" },
      ],
      [
        "?screen=provider&target=unknown",
        { name: "provider", target: "primary" },
      ],
    ];
    for (const [search, expected] of cases) {
      expect(parseRouteFromSearch(search)).toEqual(expected);
    }
  });

  test("parses thread-detail with explicit, encoded, and fallback thread keys", () => {
    expect(
      parseRouteFromSearch("?screen=thread-detail&thread=-1002145980112"),
    ).toEqual({ name: "thread-detail", threadKey: "-1002145980112" });
    expect(
      parseRouteFromSearch(
        `?screen=thread-detail&thread=${encodeURIComponent("chat:-100123:topic:4")}`,
      ),
    ).toEqual({ name: "thread-detail", threadKey: "chat:-100123:topic:4" });
    expect(parseRouteFromSearch("?screen=thread-detail", "fallback-1")).toEqual(
      {
        name: "thread-detail",
        threadKey: "fallback-1",
      },
    );
    expect(
      parseRouteFromSearch("?screen=thread-detail&thread=", "fallback-1"),
    ).toEqual({ name: "thread-detail", threadKey: "fallback-1" });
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
    for (const search of [
      "?screen=karma-user",
      "?screen=karma-user&userId=0",
      "?screen=karma-user&userId=-5",
      "?screen=karma-user&userId=abc",
    ]) {
      expect(parseRouteFromSearch(search)).toEqual({ name: "home" });
    }
  });

  test("parses mcp-server with serverId or new and falls back to home when missing", () => {
    expect(parseRouteFromSearch("?screen=mcp-server&serverId=new")).toEqual({
      name: "mcp-server",
      serverId: "new",
    });
    expect(
      parseRouteFromSearch("?screen=mcp-server&serverId=github-docs-a1b2c3"),
    ).toEqual({ name: "mcp-server", serverId: "github-docs-a1b2c3" });
    expect(parseRouteFromSearch("?screen=mcp-server")).toEqual({
      name: "home",
    });
    expect(parseRouteFromSearch("?screen=mcp-server&serverId=   ")).toEqual({
      name: "home",
    });
  });

  test("parses access-chat with negative integer chatId and falls back to home when invalid", () => {
    expect(
      parseRouteFromSearch("?screen=access-chat&chatId=-1002145980205"),
    ).toEqual({
      name: "access-chat",
      chatId: -1002145980205,
    });
    for (const search of [
      "?screen=access-chat",
      "?screen=access-chat&chatId=0",
      "?screen=access-chat&chatId=-0",
      "?screen=access-chat&chatId=1001",
      "?screen=access-chat&chatId=abc",
      "?screen=access-chat&chatId=-9007199254740992",
    ]) {
      expect(parseRouteFromSearch(search)).toEqual({ name: "home" });
    }
  });
});

describe("buildNavStackForRoute", () => {
  test("builds stack for home, nested screens, and thread-detail", () => {
    const cases: ReadonlyArray<[Route, Route[]]> = [
      [{ name: "home" }, [{ name: "home" }]],
      [{ name: "context" }, [{ name: "home" }, { name: "context" }]],
      [
        { name: "thread-detail", threadKey: "chat:-100123:topic:4" },
        [
          { name: "home" },
          { name: "threads" },
          { name: "thread-detail", threadKey: "chat:-100123:topic:4" },
        ],
      ],
      [
        { name: "provider", target: "primary" },
        [
          { name: "home" },
          { name: "model" },
          { name: "provider", target: "primary" },
        ],
      ],
      [
        { name: "provider", target: "compaction" },
        [
          { name: "home" },
          { name: "model" },
          { name: "provider", target: "compaction" },
        ],
      ],
      [
        { name: "karma-user", userId: 42 },
        [
          { name: "home" },
          { name: "karma" },
          { name: "karma-user", userId: 42 },
        ],
      ],
      [
        { name: "mcp-server", serverId: "github-a1b2c3" },
        [
          { name: "home" },
          { name: "tools" },
          { name: "mcp-server", serverId: "github-a1b2c3" },
        ],
      ],
      [
        { name: "access-chat", chatId: -1002145980205 },
        [
          { name: "home" },
          { name: "access" },
          { name: "access-chat", chatId: -1002145980205 },
        ],
      ],
    ];
    for (const [route, expected] of cases) {
      expect(buildNavStackForRoute(route)).toEqual(expected);
    }
  });
});

describe("buildRouteUrl", () => {
  const hash = "#tgWebAppData=user%3D123&tgWebAppPlatform=ios";
  const url = (pathname: string, search: string, route: Route) =>
    buildRouteUrl({ pathname, search, hash }, route);

  test("preserves hash, unrelated query params, and non-root pathname", () => {
    expect(url("/admin/", "?theme=dark&foo=bar", { name: "threads" })).toBe(
      `/admin/?theme=dark&foo=bar&screen=threads${hash}`,
    );
  });

  test("sets screen and thread on thread-detail", () => {
    expect(
      url("/", "?theme=dark", {
        name: "thread-detail",
        threadKey: "chat:-100123:topic:4",
      }),
    ).toBe(
      `/?theme=dark&screen=thread-detail&thread=chat%3A-100123%3Atopic%3A4${hash}`,
    );
  });

  test("removes thread when navigating to non-thread-detail screen", () => {
    expect(
      url("/admin/", "?theme=dark&screen=thread-detail&thread=chat%3A-100123", {
        name: "threads",
      }),
    ).toBe(`/admin/?theme=dark&screen=threads${hash}`);
  });

  test("removes screen and thread when navigating to home", () => {
    expect(
      url(
        "/admin/",
        "?theme=dark&foo=bar&screen=thread-detail&thread=-100123",
        {
          name: "home",
        },
      ),
    ).toBe(`/admin/?theme=dark&foo=bar${hash}`);
    expect(url("/", "?screen=model", { name: "home" })).toBe(`/${hash}`);
  });

  test("builds and cleans provider target query params", () => {
    expect(
      url("/", "?theme=dark", { name: "provider", target: "primary" }),
    ).toBe(`/?theme=dark&screen=provider${hash}`);
    expect(
      url("/", "?theme=dark", { name: "provider", target: "compaction" }),
    ).toBe(`/?theme=dark&screen=provider&target=compaction${hash}`);
    expect(
      url("/", "?theme=dark&screen=provider&target=compaction", {
        name: "model",
      }),
    ).toBe(`/?theme=dark&screen=model${hash}`);
  });

  test("builds and cleans karma and karma-user query params", () => {
    expect(url("/", "?theme=dark", { name: "karma" })).toBe(
      `/?theme=dark&screen=karma${hash}`,
    );
    expect(url("/", "?theme=dark", { name: "karma-user", userId: 98765 })).toBe(
      `/?theme=dark&screen=karma-user&userId=98765${hash}`,
    );
    expect(
      url("/", "?theme=dark&screen=karma-user&userId=98765", { name: "karma" }),
    ).toBe(`/?theme=dark&screen=karma${hash}`);
    expect(
      url("/", "?theme=dark&screen=karma-user&userId=98765", { name: "home" }),
    ).toBe(`/?theme=dark${hash}`);
  });

  test("builds and cleans tools and mcp-server query params", () => {
    expect(url("/", "?theme=dark", { name: "tools" })).toBe(
      `/?theme=dark&screen=tools${hash}`,
    );
    expect(
      url("/", "?theme=dark", { name: "mcp-server", serverId: "new" }),
    ).toBe(`/?theme=dark&screen=mcp-server&serverId=new${hash}`);
    expect(
      url("/", "?theme=dark&screen=mcp-server&serverId=github-123", {
        name: "tools",
      }),
    ).toBe(`/?theme=dark&screen=tools${hash}`);
    expect(
      url("/", "?theme=dark&screen=mcp-server&serverId=github-123", {
        name: "home",
      }),
    ).toBe(`/?theme=dark${hash}`);
  });

  test("builds and cleans access and access-chat query params", () => {
    expect(url("/", "?theme=dark", { name: "access" })).toBe(
      `/?theme=dark&screen=access${hash}`,
    );
    expect(
      url("/", "?theme=dark", {
        name: "access-chat",
        chatId: -1002145980205,
      }),
    ).toBe(`/?theme=dark&screen=access-chat&chatId=-1002145980205${hash}`);
    expect(
      url("/", "?theme=dark&screen=access-chat&chatId=-1002145980205", {
        name: "access",
      }),
    ).toBe(`/?theme=dark&screen=access${hash}`);
    expect(
      url("/", "?theme=dark&screen=access-chat&chatId=-1002145980205", {
        name: "home",
      }),
    ).toBe(`/?theme=dark${hash}`);
  });
});

describe("routesEqual", () => {
  test("compares standard, thread-detail, and provider routes accurately", () => {
    const cases: ReadonlyArray<[Route, Route, boolean]> = [
      [{ name: "home" }, { name: "home" }, true],
      [{ name: "home" }, { name: "threads" }, false],
      [
        { name: "thread-detail", threadKey: "abc" },
        { name: "thread-detail", threadKey: "abc" },
        true,
      ],
      [
        { name: "thread-detail", threadKey: "abc" },
        { name: "thread-detail", threadKey: "def" },
        false,
      ],
      [{ name: "thread-detail", threadKey: "abc" }, { name: "threads" }, false],
      [
        { name: "provider", target: "primary" },
        { name: "provider", target: "primary" },
        true,
      ],
      [
        { name: "provider", target: "primary" },
        { name: "provider", target: "compaction" },
        false,
      ],
      [
        { name: "karma-user", userId: 10 },
        { name: "karma-user", userId: 10 },
        true,
      ],
      [
        { name: "karma-user", userId: 10 },
        { name: "karma-user", userId: 20 },
        false,
      ],
      [{ name: "karma" }, { name: "karma" }, true],
      [{ name: "tools" }, { name: "tools" }, true],
      [{ name: "proactive" }, { name: "proactive" }, true],
      [
        { name: "mcp-server", serverId: "a" },
        { name: "mcp-server", serverId: "a" },
        true,
      ],
      [
        { name: "mcp-server", serverId: "a" },
        { name: "mcp-server", serverId: "b" },
        false,
      ],
      [
        { name: "access-chat", chatId: -1001 },
        { name: "access-chat", chatId: -1001 },
        true,
      ],
      [
        { name: "access-chat", chatId: -1001 },
        { name: "access-chat", chatId: -1002 },
        false,
      ],
      [{ name: "access-chat", chatId: -1001 }, { name: "access" }, false],
    ];
    for (const [a, b, expected] of cases) {
      expect(routesEqual(a, b)).toBe(expected);
    }
  });
});
