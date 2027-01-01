import type { ProviderTarget, Route } from "./state.ts";

type ParamScreenName =
  | "home"
  | "thread-detail"
  | "provider"
  | "karma-user"
  | "mcp-server"
  | "access-chat";

const NESTED_SCREENS = new Set<Exclude<Route["name"], ParamScreenName>>([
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
]);

function isNestedScreen(
  screen: string,
): screen is Exclude<Route["name"], ParamScreenName> {
  return NESTED_SCREENS.has(screen as Exclude<Route["name"], ParamScreenName>);
}

function parseProviderTarget(raw: string | null): ProviderTarget {
  return raw === "compaction" ? "compaction" : "primary";
}

/**
 * Parses the initial or updated route from `window.location.search`.
 */
export function parseRouteFromSearch(
  search: string,
  fallbackThreadKey?: string,
): Route {
  const params = new URLSearchParams(search);
  const screen = params.get("screen");
  if (!screen || screen === "home") {
    return { name: "home" };
  }
  if (isNestedScreen(screen)) {
    return { name: screen };
  }
  if (screen === "provider") {
    return {
      name: "provider",
      target: parseProviderTarget(params.get("target")),
    };
  }
  if (screen === "thread-detail") {
    const rawThread = params.get("thread");
    const threadKey =
      rawThread && rawThread.length > 0
        ? rawThread
        : fallbackThreadKey && fallbackThreadKey.length > 0
          ? fallbackThreadKey
          : undefined;
    if (threadKey) {
      return { name: "thread-detail", threadKey };
    }
  }
  if (screen === "karma-user") {
    const rawUserId = params.get("userId");
    if (rawUserId && /^\d+$/.test(rawUserId)) {
      const userId = Number(rawUserId);
      if (Number.isSafeInteger(userId) && userId > 0) {
        return { name: "karma-user", userId };
      }
    }
  }
  if (screen === "mcp-server") {
    const rawServerId = params.get("serverId")?.trim();
    if (rawServerId && rawServerId.length > 0) {
      return { name: "mcp-server", serverId: rawServerId };
    }
  }
  if (screen === "access-chat") {
    const rawChatId = params.get("chatId");
    if (rawChatId && /^-\d+$/.test(rawChatId)) {
      const chatId = Number(rawChatId);
      if (Number.isSafeInteger(chatId) && chatId < 0) {
        return { name: "access-chat", chatId };
      }
    }
  }
  return { name: "home" };
}

/**
 * Builds a valid navigation stack ending at `route` so Back navigation works after reloads or deep-links.
 */
export function buildNavStackForRoute(route: Route): Route[] {
  if (route.name === "home") {
    return [{ name: "home" }];
  }
  if (route.name === "thread-detail") {
    return [{ name: "home" }, { name: "threads" }, route];
  }
  if (route.name === "provider") {
    return [{ name: "home" }, { name: "model" }, route];
  }
  if (route.name === "karma-user") {
    return [{ name: "home" }, { name: "karma" }, route];
  }
  if (route.name === "mcp-server") {
    return [{ name: "home" }, { name: "tools" }, route];
  }
  if (route.name === "access-chat") {
    return [{ name: "home" }, { name: "access" }, route];
  }
  return [{ name: "home" }, route];
}

/**
 * Builds a URL for `route` while preserving unrelated query parameters and `locationLike.hash` verbatim.
 */
export function buildRouteUrl(
  locationLike: { pathname: string; search: string; hash: string },
  route: Route,
): string {
  const params = new URLSearchParams(locationLike.search);
  params.delete("thread");
  params.delete("target");
  params.delete("userId");
  params.delete("serverId");
  params.delete("chatId");

  if (route.name === "home") {
    params.delete("screen");
  } else if (route.name === "thread-detail") {
    params.set("screen", "thread-detail");
    params.set("thread", route.threadKey);
  } else if (route.name === "provider") {
    params.set("screen", "provider");
    if (route.target === "compaction") {
      params.set("target", "compaction");
    }
  } else if (route.name === "karma-user") {
    params.set("screen", "karma-user");
    params.set("userId", String(route.userId));
  } else if (route.name === "mcp-server") {
    params.set("screen", "mcp-server");
    params.set("serverId", route.serverId);
  } else if (route.name === "access-chat") {
    params.set("screen", "access-chat");
    params.set("chatId", String(route.chatId));
  } else {
    params.set("screen", route.name);
  }
  const query = params.toString();
  return `${locationLike.pathname}${query ? `?${query}` : ""}${locationLike.hash}`;
}

/**
 * Checks whether two routes refer to the same screen and parameters.
 */
export function routesEqual(a: Route, b: Route): boolean {
  if (a.name !== b.name) {
    return false;
  }
  if (a.name === "thread-detail" && b.name === "thread-detail") {
    return a.threadKey === b.threadKey;
  }
  if (a.name === "provider" && b.name === "provider") {
    return a.target === b.target;
  }
  if (a.name === "karma-user" && b.name === "karma-user") {
    return a.userId === b.userId;
  }
  if (a.name === "mcp-server" && b.name === "mcp-server") {
    return a.serverId === b.serverId;
  }
  if (a.name === "access-chat" && b.name === "access-chat") {
    return a.chatId === b.chatId;
  }
  return true;
}
