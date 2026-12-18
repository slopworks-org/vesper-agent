import { describe, expect, test } from "bun:test";
import {
  type DnsLookupFn,
  type FetchLike,
  isBlockedIpAddress,
  matchesDomainList,
  normalizeDomain,
  safeFetch,
  validateHttpUrl,
} from "./safe-fetch.ts";

const publicLookup: DnsLookupFn = async () => [
  { address: "93.184.216.34", family: 4 },
];

describe("isBlockedIpAddress", () => {
  test("blocks private, loopback, link-local, CGNAT, multicast, and reserved IPv4", () => {
    const blocked = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.1.2.3",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip)).toBe(true);
    }
  });

  test("allows public IPv4 addresses", () => {
    const allowed = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.1.1",
      "198.20.0.1",
    ];
    for (const ip of allowed) {
      expect(isBlockedIpAddress(ip)).toBe(false);
    }
  });

  test("blocks loopback, ULA, link-local, multicast, and IPv4-mapped private IPv6", () => {
    const blocked = [
      "::",
      "::1",
      "[::1]",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%en0",
      "ff02::1",
      "2001:db8::1",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
      "2001::1",
      "2002:7f00:0001::1",
      "2002:c0a8:0101::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.5",
      "::ffff:169.254.169.254",
      "::ffff:192.168.1.10",
    ];
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip)).toBe(true);
    }
  });

  test("allows public IPv6 and IPv4-mapped public IPv6", () => {
    const allowed = [
      "2606:2800:220:1:248:1893:25c8:1946",
      "2001:4860:4860::8888",
      "::ffff:93.184.216.34",
    ];
    for (const ip of allowed) {
      expect(isBlockedIpAddress(ip)).toBe(false);
    }
  });

  test("fails closed on empty or unparseable IP strings", () => {
    const invalid = [
      "",
      "   ",
      "not-an-ip",
      "999.999.999.999",
      "127.0.0.1.5",
      "2001:db8:::1",
      "gggg::1",
    ];
    for (const value of invalid) {
      expect(isBlockedIpAddress(value)).toBe(true);
    }
  });
});

describe("normalizeDomain and matchesDomainList", () => {
  test("normalizes domains and rejects invalid values", () => {
    expect(normalizeDomain("Example.COM.")).toBe("example.com");
    expect(normalizeDomain("*.docs.example.com")).toBe("docs.example.com");
    expect(normalizeDomain(".example.org")).toBe("example.org");
    expect(normalizeDomain("")).toBeNull();
    expect(normalizeDomain("   ")).toBeNull();
    expect(normalizeDomain("-bad.com")).toBeNull();
    expect(normalizeDomain("bad..com")).toBeNull();
    expect(normalizeDomain("https://example.com")).toBeNull();
  });

  test("matches exact domain and subdomains without partial suffix confusion", () => {
    expect(matchesDomainList("example.com", ["example.com"])).toBe(true);
    expect(matchesDomainList("sub.example.com", ["example.com"])).toBe(true);
    expect(matchesDomainList("a.b.example.com", ["EXAMPLE.COM."])).toBe(true);
    expect(matchesDomainList("notexample.com", ["example.com"])).toBe(false);
    expect(matchesDomainList("example.com.evil.net", ["example.com"])).toBe(
      false,
    );
  });
});

describe("validateHttpUrl", () => {
  test("rejects non-HTTP protocols and embedded credentials", async () => {
    await expect(
      validateHttpUrl("file:///etc/passwd", { lookupFn: publicLookup }),
    ).rejects.toThrow("Unsupported URL protocol");
    await expect(
      validateHttpUrl("ftp://example.com/file", { lookupFn: publicLookup }),
    ).rejects.toThrow("Unsupported URL protocol");
    await expect(
      validateHttpUrl("https://user:pass@example.com/", {
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("embedded credentials");
    await expect(
      validateHttpUrl("https://token@example.com/", { lookupFn: publicLookup }),
    ).rejects.toThrow("embedded credentials");
  });

  test("rejects localhost, internal hostnames, and DNS resolving to private IPs", async () => {
    await expect(
      validateHttpUrl("http://localhost:8080/admin"),
    ).rejects.toThrow("local or internal host");
    await expect(
      validateHttpUrl("http://app.localhost/secret"),
    ).rejects.toThrow("local or internal host");
    await expect(validateHttpUrl("http://printer.local/")).rejects.toThrow(
      "local or internal host",
    );
    await expect(
      validateHttpUrl("http://metadata.google.internal/"),
    ).rejects.toThrow("local or internal host");
    await expect(validateHttpUrl("http://router.home.arpa/")).rejects.toThrow(
      "local or internal host",
    );
    await expect(
      validateHttpUrl("http://169.254.169.254/latest/meta-data/"),
    ).rejects.toThrow("private or reserved IP");
    await expect(
      validateHttpUrl("http://rebind.example.com/", {
        lookupFn: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      }),
    ).rejects.toThrow("resolved to blocked IP");
  });

  test("enforces allowedDomains and blockedDomains policies", async () => {
    const policy = {
      allowedDomains: ["example.com", "docs.org"],
      blockedDomains: ["secret.example.com"],
    };

    const ok = await validateHttpUrl("https://api.example.com/v1", {
      domainPolicy: policy,
      lookupFn: publicLookup,
    });
    expect(ok.hostname).toBe("api.example.com");

    await expect(
      validateHttpUrl("https://other.net/", {
        domainPolicy: policy,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("not in the allowed domains");

    await expect(
      validateHttpUrl("https://secret.example.com/data", {
        domainPolicy: policy,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("blocked by policy");
  });

  test("fails closed when allowedDomains contains only invalid entries", async () => {
    await expect(
      validateHttpUrl("https://example.com/", {
        domainPolicy: {
          allowedDomains: ["https://example.com", "bad..domain", "   "],
        },
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("not in the allowed domains");
  });

  test("permits private network targets when allowPrivateNetwork is true", async () => {
    const url = await validateHttpUrl("http://127.0.0.1:8080/mcp", {
      allowPrivateNetwork: true,
    });
    expect(url.hostname).toBe("127.0.0.1");
  });
});

describe("safeFetch", () => {
  test("follows safe redirects and re-validates every hop", async () => {
    const calls: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      const target = String(input);
      calls.push(target);
      if (target === "https://example.com/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "/final" },
        });
      }
      return new Response("hello world", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    };

    const result = await safeFetch("https://example.com/start", {
      fetchFn,
      lookupFn: publicLookup,
    });

    expect(calls).toEqual([
      "https://example.com/start",
      "https://example.com/final",
    ]);
    expect(result.url).toBe("https://example.com/final");
    expect(result.status).toBe(200);
    expect(result.body).toBe("hello world");
    expect(result.truncated).toBe(false);
  });

  test("blocks redirect to private IP or disallowed domain", async () => {
    await expect(
      safeFetch("https://example.com/redirect", {
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:9000/internal" },
          }),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("private or reserved IP");
  });

  test("strips default and custom sensitive headers on cross-origin redirect and downgrade, while preserving on same-origin redirect", async () => {
    const captured: Array<{ url: string; headers: Headers }> = [];
    const fetchFn: FetchLike = async (input, init) => {
      const target = String(input);
      captured.push({ url: target, headers: new Headers(init?.headers) });
      if (target === "https://a.example.com/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://a.example.com/same-origin" },
        });
      }
      if (target === "https://a.example.com/same-origin") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://b.example.com/cross-origin" },
        });
      }
      return new Response("done", { status: 200 });
    };

    const result = await safeFetch("https://a.example.com/start", {
      headers: {
        Authorization: "Bearer top-secret",
        "Proxy-Authorization": "Basic abc",
        Cookie: "sid=123",
        "X-Api-Key": "custom-secret",
        "X-Safe-Header": "keep-me",
      },
      sensitiveHeaders: ["x-api-key"],
      fetchFn,
      lookupFn: publicLookup,
    });

    expect(result.body).toBe("done");
    expect(captured).toHaveLength(3);

    // Same-origin hop keeps all headers
    expect(captured[1]?.headers.get("authorization")).toBe("Bearer top-secret");
    expect(captured[1]?.headers.get("x-api-key")).toBe("custom-secret");
    expect(captured[1]?.headers.get("x-safe-header")).toBe("keep-me");

    // Cross-origin hop strips default & custom sensitive headers but keeps non-sensitive ones
    expect(captured[2]?.headers.get("authorization")).toBeNull();
    expect(captured[2]?.headers.get("proxy-authorization")).toBeNull();
    expect(captured[2]?.headers.get("cookie")).toBeNull();
    expect(captured[2]?.headers.get("x-api-key")).toBeNull();
    expect(captured[2]?.headers.get("x-safe-header")).toBe("keep-me");
  });

  test("strips sensitive headers on HTTPS-to-HTTP downgrade redirect", async () => {
    const captured: Headers[] = [];
    const fetchFn: FetchLike = async (input, init) => {
      captured.push(new Headers(init?.headers));
      if (String(input).startsWith("https://")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://example.com/downgraded" },
        });
      }
      return new Response("ok", { status: 200 });
    };

    await safeFetch("https://example.com/start", {
      headers: {
        Authorization: "Bearer secret",
        "X-Custom-Token": "tok",
        "X-Trace": "1",
      },
      sensitiveHeaders: ["X-Custom-Token"],
      fetchFn,
      lookupFn: publicLookup,
    });

    expect(captured).toHaveLength(2);
    expect(captured[0]?.get("authorization")).toBe("Bearer secret");
    expect(captured[1]?.get("authorization")).toBeNull();
    expect(captured[1]?.get("x-custom-token")).toBeNull();
    expect(captured[1]?.get("x-trace")).toBe("1");
  });

  test("rejects cross-origin and protocol-downgrade redirects when allowCrossOriginRedirects is false", async () => {
    await expect(
      safeFetch("https://a.example.com/start", {
        allowCrossOriginRedirects: false,
        fetchFn: async () =>
          new Response(null, {
            status: 307,
            headers: { location: "https://b.example.com/other" },
          }),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("Cross-origin redirect");

    await expect(
      safeFetch("https://a.example.com/start", {
        allowCrossOriginRedirects: false,
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://a.example.com/plain" },
          }),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("Redirect protocol downgrade");
  });

  test("stops after exceeding maxRedirects", async () => {
    let hop = 0;
    const fetchFn: FetchLike = async () => {
      hop++;
      return new Response(null, {
        status: 302,
        headers: { location: `https://example.com/hop/${hop}` },
      });
    };

    await expect(
      safeFetch("https://example.com/hop/0", {
        maxRedirects: 2,
        fetchFn,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow("Too many redirects");
  });

  test("caps streamed body at maxBytes and marks truncated", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("abcdef"));
        controller.enqueue(new TextEncoder().encode("ghijkl"));
        controller.close();
      },
    });
    const fetchFn: FetchLike = async () => {
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    };

    const result = await safeFetch("https://example.com/large", {
      maxBytes: 8,
      fetchFn,
      lookupFn: publicLookup,
    });

    expect(result.body).toBe("abcdefgh");
    expect(result.byteLength).toBe(8);
    expect(result.truncated).toBe(true);
  });
});
