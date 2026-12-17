import type { ProviderTarget, Route } from "./state.ts";

const NESTED_SCREENS = new Set<
  Exclude<Route["name"], "home" | "thread-detail" | "provider">
>(["model", "prompt", "access", "context", "media", "threads", "diagnostics"]);

function isNestedScreen(
  screen: string,
): screen is Exclude<Route["name"], "home" | "thread-detail" | "provider"> {
  return NESTED_SCREENS.has(
    screen as Exclude<Route["name"], "home" | "thread-detail" | "provider">,
  );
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
  if (route.name === "home") {
    params.delete("screen");
    params.delete("thread");
    params.delete("target");
  } else if (route.name === "thread-detail") {
    params.set("screen", "thread-detail");
    params.set("thread", route.threadKey);
    params.delete("target");
  } else if (route.name === "provider") {
    params.set("screen", "provider");
    params.delete("thread");
    if (route.target === "compaction") {
      params.set("target", "compaction");
    } else {
      params.delete("target");
    }
  } else {
    params.set("screen", route.name);
    params.delete("thread");
    params.delete("target");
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
  return true;
}
