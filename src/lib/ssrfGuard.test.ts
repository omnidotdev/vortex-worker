/**
 * Outbound guard tests (hermetic: injected resolver and fetch, no network).
 *
 * Covers every blocked address class and cluster name, DNS rebinding (a
 * public name whose resolver answers internal), connection pinning to the
 * vetted IP, manual redirect handling with per-hop re-vetting, the scheme
 * whitelist, non-HTTP endpoints, WebSocket pinning, and the platform-only
 * internal host whitelist
 */

import { describe, expect, it, mock } from "bun:test";

import {
  OutboundRequestBlockedError,
  assertSafeEndpoint,
  connectVettedSocket,
  createVettingLookup,
  guardedFetch,
  pinEndpointUrl,
  vetHost,
  vetUrl,
  vetWebSocketUrl,
} from "./ssrf";

import type { GuardedFetchOptions, ResolvedAddress } from "./ssrf";

const PLATFORM_ORG = "platform-org";
const TENANT_ORG = "tenant-org";
const PUBLIC_V4 = "93.184.215.14";
const PUBLIC_V4_B = "93.184.215.15";

/** Resolver that answers from a fixed table */
const resolverFor = (table: Record<string, string[]>) =>
  mock(
    async (hostname: string): Promise<ResolvedAddress[]> =>
      (table[hostname] ?? []).map((address) => ({
        address,
        family: address.includes(":") ? 6 : 4,
      })),
  );

type Captured = { url: string; init: RequestInit & { tls?: unknown } };

/** Fetch stub that records each hop and answers from a queue */
const fetchStub = (responses: Response[]) => {
  const calls: Captured[] = [];
  const impl = mock(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  });
  return { impl: impl as unknown as typeof fetch, calls };
};

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

const baseOptions = (
  table: Record<string, string[]>,
  responses: Response[] = [new Response("ok")],
  extra: GuardedFetchOptions = {},
) => {
  const resolver = resolverFor(table);
  const stub = fetchStub(responses);
  return {
    resolver,
    stub,
    options: {
      resolver,
      fetchImpl: stub.impl,
      platformOrgId: PLATFORM_ORG,
      internalHostWhitelist: [],
      ...extra,
    } satisfies GuardedFetchOptions,
  };
};

describe("blocked address classes", () => {
  const literals: Array<[string, string]> = [
    ["IPv4 loopback", "127.0.0.1"],
    ["IPv4 loopback (other)", "127.8.9.10"],
    ["RFC1918 10/8", "10.0.1.10"],
    ["RFC1918 172.16/12", "172.31.255.255"],
    ["RFC1918 192.168/16", "192.168.1.1"],
    ["CGNAT 100.64/10", "100.127.255.254"],
    ["link-local", "169.254.1.1"],
    ["cloud metadata", "169.254.169.254"],
    ["this host 0.0.0.0", "0.0.0.0"],
    ["0.0.0.0/8", "0.1.2.3"],
    ["IPv4 multicast", "224.0.0.251"],
    ["IPv4 broadcast", "255.255.255.255"],
    ["IPv6 loopback", "::1"],
    ["IPv6 unspecified", "::"],
    ["IPv6 ULA fc00::/7", "fd12:3456::1"],
    ["IPv6 ULA fc00::/7 (fc)", "fc00::1"],
    ["IPv6 link-local", "fe80::1"],
    ["IPv6 link-local with zone", "fe80::1%eth0"],
    ["IPv6 multicast", "ff02::1"],
    ["IPv4-mapped loopback", "::ffff:127.0.0.1"],
    ["IPv4-mapped metadata (hex)", "::ffff:a9fe:a9fe"],
    ["IPv4-mapped RFC1918", "::ffff:10.0.0.1"],
    ["IPv4-compatible loopback", "::127.0.0.1"],
    ["NAT64 metadata", "64:ff9b::a9fe:a9fe"],
    ["6to4 metadata", "2002:a9fe:a9fe::1"],
  ];

  for (const [label, ip] of literals) {
    it(`refuses ${label} (${ip})`, async () => {
      await expect(vetHost(ip)).rejects.toThrow(/private\/internal/);
    });
  }

  const names = [
    "localhost",
    "LOCALHOST.",
    "app.localhost",
    "herald-api.fractal-herald.svc",
    "herald-api.fractal-herald.svc.cluster.local",
    "kubernetes.default.svc.cluster.local.",
    "node.cluster.local",
    "metadata.google.internal",
    "printer.local",
    "vortex-cache",
  ];
  for (const name of names) {
    it(`refuses the cluster/local name ${name} without a lookup`, async () => {
      const resolver = resolverFor({ [name]: [PUBLIC_V4] });
      await expect(vetHost(name, { resolver })).rejects.toThrow(
        /private\/internal/,
      );
      expect(resolver).not.toHaveBeenCalled();
    });
  }

  it("refuses literal URL forms that normalize to loopback", async () => {
    for (const url of [
      "http://2130706433/",
      "http://0x7f.1/",
      "http://127.1/",
      "http://[::ffff:127.0.0.1]/",
    ]) {
      await expect(vetUrl(url)).rejects.toThrow(/private\/internal/);
    }
  });

  it("marks internal refusals with the internal reason", async () => {
    const error = await vetHost("10.0.0.1").catch((e) => e);
    expect(error).toBeInstanceOf(OutboundRequestBlockedError);
    expect((error as OutboundRequestBlockedError).reason).toBe("internal");
  });
});

describe("DNS resolution (rebinding-style)", () => {
  it("refuses a public name whose resolver answers loopback", async () => {
    const resolver = resolverFor({ "evil.example.com": ["127.0.0.1"] });
    await expect(vetHost("evil.example.com", { resolver })).rejects.toThrow(
      /private\/internal/,
    );
  });

  it("refuses when ANY answer is internal", async () => {
    const resolver = resolverFor({
      "mixed.example.com": [PUBLIC_V4, "169.254.169.254"],
    });
    await expect(vetHost("mixed.example.com", { resolver })).rejects.toThrow(
      /private\/internal/,
    );
  });

  it("does not echo the internal resolved address to the caller", async () => {
    const resolver = resolverFor({ "evil.example.com": ["10.43.0.10"] });
    const error = await vetHost("evil.example.com", { resolver }).catch(
      (e) => e,
    );
    expect(String(error.message)).not.toContain("10.43.0.10");
  });

  it("refuses an unresolvable host", async () => {
    const resolver = resolverFor({});
    const error = await vetHost("nope.example.com", { resolver }).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(OutboundRequestBlockedError);
    expect((error as OutboundRequestBlockedError).reason).toBe("unresolvable");
  });

  it("allows a public host and prefers its IPv4 answer", async () => {
    const resolver = resolverFor({
      "api.example.com": ["2606:4700::1111", PUBLIC_V4],
    });
    const vetted = await vetHost("api.example.com", { resolver });
    expect(vetted).toMatchObject({ address: PUBLIC_V4, whitelisted: false });
  });

  it("allows public IPv6 literals", async () => {
    await expect(vetHost("2606:4700:4700::1111")).resolves.toMatchObject({
      address: "2606:4700:4700::1111",
    });
  });
});

describe("guardedFetch", () => {
  it("allows only http and https", async () => {
    for (const url of [
      "file:///etc/passwd",
      "gopher://example.com/",
      "ftp://example.com/",
      "ws://example.com/",
    ]) {
      await expect(guardedFetch(url)).rejects.toThrow(/scheme/);
    }
  });

  it("pins the connection to the vetted IP with the original Host and SNI", async () => {
    const { options, stub } = baseOptions({ "api.example.com": [PUBLIC_V4] });

    const response = await guardedFetch(
      "https://api.example.com:8443/v1/x?q=1",
      { headers: { authorization: "Bearer t" } },
      options,
    );

    expect(stub.calls).toHaveLength(1);
    const [hop] = stub.calls;
    expect(hop.url).toBe(`https://${PUBLIC_V4}:8443/v1/x?q=1`);
    const headers = new Headers(hop.init.headers);
    expect(headers.get("host")).toBe("api.example.com:8443");
    expect(headers.get("authorization")).toBe("Bearer t");
    expect(hop.init.tls).toEqual({ serverName: "api.example.com" });
    expect(hop.init.redirect).toBe("manual");
    // The caller sees the logical URL, not the pinned form
    expect(response.url).toBe("https://api.example.com:8443/v1/x?q=1");
  });

  it("brackets a pinned IPv6 address", async () => {
    const { options, stub } = baseOptions({
      "v6.example.com": ["2606:4700::1"],
    });
    await guardedFetch("http://v6.example.com/", {}, options);
    expect(stub.calls[0].url).toBe("http://[2606:4700::1]/");
  });

  it("resolves once per hop, so a changed DNS answer cannot retarget the socket", async () => {
    // First lookup answers public, any later lookup answers metadata. The
    // first hop connects to the vetted public IP, never to a second lookup
    let lookups = 0;
    const resolver = mock(async () => {
      lookups += 1;
      return [
        {
          address: lookups === 1 ? PUBLIC_V4 : "169.254.169.254",
          family: 4,
        },
      ];
    });
    const stub = fetchStub([new Response("ok")]);

    await guardedFetch(
      "http://rebind.example.com/",
      {},
      { resolver, fetchImpl: stub.impl },
    );

    expect(lookups).toBe(1);
    expect(stub.calls[0].url).toBe(`http://${PUBLIC_V4}/`);
  });

  it("refuses a redirect to an internal address", async () => {
    const { options, stub } = baseOptions({ "api.example.com": [PUBLIC_V4] }, [
      redirect("http://169.254.169.254/latest/meta-data"),
    ]);

    await expect(
      guardedFetch("https://api.example.com/", {}, options),
    ).rejects.toThrow(/private\/internal/);
    expect(stub.calls).toHaveLength(1);
  });

  it("refuses a redirect to a public name that resolves internally", async () => {
    const { options } = baseOptions(
      {
        "api.example.com": [PUBLIC_V4],
        "sneaky.example.com": ["10.0.0.7"],
      },
      [redirect("https://sneaky.example.com/")],
    );

    await expect(
      guardedFetch("https://api.example.com/", {}, options),
    ).rejects.toThrow(/private\/internal/);
  });

  it("refuses a redirect to a cluster name", async () => {
    const { options } = baseOptions({ "api.example.com": [PUBLIC_V4] }, [
      redirect("http://vortex-db-rw.fractal-vortex.svc.cluster.local:5432/"),
    ]);

    await expect(
      guardedFetch("https://api.example.com/", {}, options),
    ).rejects.toThrow(/private\/internal/);
  });

  it("follows vetted redirects, re-pinning each hop", async () => {
    const { options, stub } = baseOptions(
      {
        "a.example.com": [PUBLIC_V4],
        "b.example.com": [PUBLIC_V4_B],
      },
      [redirect("https://b.example.com/next", 301), new Response("done")],
    );

    const response = await guardedFetch(
      "https://a.example.com/start",
      {},
      options,
    );

    expect(await response.text()).toBe("done");
    expect(stub.calls.map((c) => c.url)).toEqual([
      `https://${PUBLIC_V4}/start`,
      `https://${PUBLIC_V4_B}/next`,
    ]);
    expect(new Headers(stub.calls[1].init.headers).get("host")).toBe(
      "b.example.com",
    );
    expect(response.url).toBe("https://b.example.com/next");
  });

  it("stops after 5 redirects", async () => {
    const hops = Array.from({ length: 7 }, (_, i) =>
      redirect(`https://api.example.com/${i + 1}`),
    );
    const { options, stub } = baseOptions(
      { "api.example.com": [PUBLIC_V4] },
      hops,
    );

    await expect(
      guardedFetch("https://api.example.com/0", {}, options),
    ).rejects.toThrow(/Too many redirects/);
    // The original request plus 5 followed hops
    expect(stub.calls).toHaveLength(6);
  });

  it("turns a 303 POST into a body-less GET", async () => {
    const { options, stub } = baseOptions({ "api.example.com": [PUBLIC_V4] }, [
      redirect("https://api.example.com/result", 303),
      new Response("ok"),
    ]);

    await guardedFetch(
      "https://api.example.com/submit",
      {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
      },
      options,
    );

    expect(stub.calls[1].init.method).toBe("GET");
    expect(stub.calls[1].init.body).toBeUndefined();
    expect(
      new Headers(stub.calls[1].init.headers).get("content-type"),
    ).toBeNull();
  });

  it("drops credentials on a cross-origin redirect", async () => {
    const { options, stub } = baseOptions(
      { "a.example.com": [PUBLIC_V4], "b.example.com": [PUBLIC_V4_B] },
      [redirect("https://b.example.com/"), new Response("ok")],
    );

    await guardedFetch(
      "https://a.example.com/",
      { headers: { authorization: "Bearer secret", cookie: "s=1" } },
      options,
    );

    const second = new Headers(stub.calls[1].init.headers);
    expect(second.get("authorization")).toBeNull();
    expect(second.get("cookie")).toBeNull();
  });

  it("returns the 3xx unchanged in manual mode and throws in error mode", async () => {
    const manual = baseOptions({ "api.example.com": [PUBLIC_V4] }, [
      redirect("http://169.254.169.254/"),
    ]);
    const response = await guardedFetch(
      "https://api.example.com/",
      { redirect: "manual" },
      manual.options,
    );
    expect(response.status).toBe(302);
    expect(manual.stub.calls).toHaveLength(1);

    const strict = baseOptions({ "api.example.com": [PUBLIC_V4] }, [
      redirect("https://api.example.com/other"),
    ]);
    await expect(
      guardedFetch(
        "https://api.example.com/",
        { redirect: "error" },
        strict.options,
      ),
    ).rejects.toThrow(/Redirects are not allowed/);
  });

  it("strips Bun's unix and proxy options so the pinned socket is used", async () => {
    const { options, stub } = baseOptions({ "api.example.com": [PUBLIC_V4] });

    await guardedFetch(
      "https://api.example.com/",
      {
        unix: "/var/run/docker.sock",
        proxy: "http://10.0.0.1:3128",
      } as RequestInit,
      options,
    );

    const init = stub.calls[0].init as Record<string, unknown>;
    expect(init.unix).toBeUndefined();
    expect(init.proxy).toBeUndefined();
  });
});

describe("platform internal host whitelist", () => {
  const internal = "fractal-operator-webhook.fractal-system.svc.cluster.local";
  const whitelist = { internalHostWhitelist: [internal] };

  it("lets the platform org reach a whitelisted internal host, unpinned", async () => {
    const { options, stub, resolver } = baseOptions({}, undefined, {
      ...whitelist,
      organizationId: PLATFORM_ORG,
    });

    await guardedFetch(`http://${internal}:8082/suspend`, {}, options);

    expect(resolver).not.toHaveBeenCalled();
    expect(stub.calls[0].url).toBe(`http://${internal}:8082/suspend`);
  });

  it("never lets a tenant org use the whitelist", async () => {
    const { options, stub } = baseOptions({}, undefined, {
      ...whitelist,
      organizationId: TENANT_ORG,
    });

    await expect(
      guardedFetch(`http://${internal}:8082/suspend`, {}, options),
    ).rejects.toThrow(/private\/internal/);
    expect(stub.calls).toHaveLength(0);
  });

  it("does not apply when no org is known", async () => {
    const { options } = baseOptions({}, undefined, whitelist);
    await expect(
      guardedFetch(`http://${internal}:8082/suspend`, {}, options),
    ).rejects.toThrow(/private\/internal/);
  });

  it("does not open other internal hosts to the platform org", async () => {
    const { options } = baseOptions({}, undefined, {
      ...whitelist,
      organizationId: PLATFORM_ORG,
    });
    for (const url of [
      "http://169.254.169.254/latest/meta-data",
      "http://vortex-db-rw.fractal-vortex.svc.cluster.local:5432/",
    ]) {
      await expect(guardedFetch(url, {}, options)).rejects.toThrow(
        /private\/internal/,
      );
    }
  });

  it("re-vets a redirect off the whitelisted host", async () => {
    const { options } = baseOptions({}, [redirect("http://169.254.169.254/")], {
      ...whitelist,
      organizationId: PLATFORM_ORG,
    });
    await expect(
      guardedFetch(`http://${internal}:8082/`, {}, options),
    ).rejects.toThrow(/private\/internal/);
  });
});

describe("assertSafeEndpoint (non-HTTP)", () => {
  const resolver = resolverFor({
    "broker.example.com": [PUBLIC_V4],
    "db.example.com": [PUBLIC_V4],
    "rebind.example.com": ["10.0.0.9"],
  });

  it("allows public broker and database endpoints", async () => {
    for (const endpoint of [
      "redis://broker.example.com:6379",
      "amqps://user:pass@broker.example.com/vhost",
      "broker.example.com:9092",
      "postgres://u:p@db.example.com:5432/app",
      "host=db.example.com port=5432 dbname=app",
      `${PUBLIC_V4}:4222`,
    ]) {
      await expect(
        assertSafeEndpoint(endpoint, { resolver }),
      ).resolves.toBeUndefined();
    }
  });

  it("refuses internal broker and database endpoints", async () => {
    for (const endpoint of [
      "redis://vortex-cache.fractal-vortex.svc:6379",
      "redis://localhost:6379",
      "nats://127.0.0.1:4222",
      "[::1]:6379",
      "mqtt://rebind.example.com:1883",
      `broker.example.com:9092,10.0.0.5:9092`,
      "postgres://u:p@db.example.com:5432/app?host=10.0.0.3",
      "host=vortex-db-rw.fractal-vortex.svc port=5432",
      "postgres://u:p@db.example.com/app?host=/var/run/postgresql",
    ]) {
      await expect(assertSafeEndpoint(endpoint, { resolver })).rejects.toThrow(
        OutboundRequestBlockedError,
      );
    }
  });
});

describe("vetWebSocketUrl", () => {
  it("pins a wss URL to the vetted IP with Host and SNI", async () => {
    const resolver = resolverFor({ "stream.example.com": [PUBLIC_V4] });
    const target = await vetWebSocketUrl("wss://stream.example.com/feed", {
      resolver,
    });
    expect(target).toEqual({
      url: `wss://${PUBLIC_V4}/feed`,
      headers: { Host: "stream.example.com" },
      tls: { serverName: "stream.example.com" },
    });
  });

  it("refuses internal targets and non-WebSocket schemes", async () => {
    const resolver = resolverFor({ "rebind.example.com": ["127.0.0.1"] });
    await expect(
      vetWebSocketUrl("ws://rebind.example.com/", { resolver }),
    ).rejects.toThrow(/private\/internal/);
    await expect(vetWebSocketUrl("ws://[fd00::1]/")).rejects.toThrow(
      /private\/internal/,
    );
    await expect(vetWebSocketUrl("http://example.com/")).rejects.toThrow(
      /scheme/,
    );
  });
});

describe("non-canonical IPv4 forms", () => {
  // A libc resolver reads a leading zero as octal: 012.0.0.1 is 10.0.0.1 and
  // 0177.0.0.1 is 127.0.0.1. These must never be parsed as decimal literals;
  // they go to the resolver and its answer is checked. Resolvers differ (some
  // refuse these forms outright), so the tests answer as a libc resolver does
  const libcResolver = () =>
    resolverFor({
      "012.0.0.1": ["10.0.0.1"],
      "0177.0.0.1": ["127.0.0.1"],
      "0x7f.0.0.1": ["127.0.0.1"],
      "127.1": ["127.0.0.1"],
    });

  for (const host of ["012.0.0.1", "0177.0.0.1", "0x7f.0.0.1", "127.1"]) {
    it(`refuses ${host} by what it resolves to`, async () => {
      const resolver = libcResolver();
      await expect(vetHost(host, { resolver })).rejects.toThrow(
        /private\/internal/,
      );
      expect(resolver).toHaveBeenCalledWith(host);
    });
  }

  it("does not treat a leading-zero form as a public literal", async () => {
    // A resolver that answers nothing proves the form was not short-circuited
    // as the public 12.0.0.1
    const resolver = resolverFor({});
    await expect(vetHost("012.0.0.1", { resolver })).rejects.toThrow(
      /Could not resolve/,
    );
    expect(resolver).toHaveBeenCalledWith("012.0.0.1");
  });

  it("refuses octal hosts in broker URLs, host:port, and libpq strings", async () => {
    for (const endpoint of [
      "redis://012.0.0.1:6379",
      "amqp://guest:guest@0177.0.0.1:5672",
      "0177.0.0.1:4222",
      "host=0177.0.0.1 port=5432",
      "postgres://u:p@93.184.215.14/app?host=012.0.0.1",
    ]) {
      await expect(
        assertSafeEndpoint(endpoint, { resolver: libcResolver() }),
      ).rejects.toThrow(/private\/internal/);
    }
  });

  it("refuses an octal host in an http URL (normalized by the URL parser)", async () => {
    await expect(vetUrl("http://012.0.0.1/")).rejects.toThrow(
      /private\/internal/,
    );
  });
});

describe("additional blocked ranges", () => {
  for (const ip of [
    "::ffff:8.8.8.8",
    "::ffff:0808:0808",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001:db8::1",
    "192.0.2.10",
    "198.51.100.7",
    "203.0.113.200",
  ]) {
    it(`refuses ${ip}`, async () => {
      await expect(vetHost(ip)).rejects.toThrow(/private\/internal/);
    });
  }

  it("still allows ordinary public IPv6", async () => {
    await expect(vetHost("2001:4860:4860::8888")).resolves.toMatchObject({
      whitelisted: false,
    });
  });
});

describe("connect fallback across vetted addresses", () => {
  it("tries the next vetted A record when the first refuses to connect", async () => {
    const resolver = resolverFor({
      "multi.example.com": [PUBLIC_V4, PUBLIC_V4_B],
    });
    const urls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      urls.push(String(url));
      if (urls.length === 1) throw new TypeError("ECONNREFUSED");
      return new Response("ok");
    }) as unknown as typeof fetch;

    const response = await guardedFetch(
      "https://multi.example.com/x",
      {},
      { resolver, fetchImpl },
    );

    expect(await response.text()).toBe("ok");
    expect(urls).toEqual([
      `https://${PUBLIC_V4}/x`,
      `https://${PUBLIC_V4_B}/x`,
    ]);
  });

  it("does not retry an aborted request", async () => {
    const resolver = resolverFor({
      "multi.example.com": [PUBLIC_V4, PUBLIC_V4_B],
    });
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      throw new DOMException("aborted", "AbortError");
    }) as unknown as typeof fetch;

    await expect(
      guardedFetch(
        "https://multi.example.com/",
        { signal: controller.signal },
        { resolver, fetchImpl },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe("createVettingLookup", () => {
  const lookupOnce = (
    hostname: string,
    opts: { all?: boolean; family?: number },
    options: GuardedFetchOptions,
  ) =>
    new Promise<{ error: Error | null; address: unknown; family?: number }>(
      (resolve) => {
        createVettingLookup(options)(hostname, opts, (error, address, family) =>
          resolve({ error, address, family }),
        );
      },
    );

  it("answers with vetted addresses only", async () => {
    const resolver = resolverFor({ "broker.example.com": [PUBLIC_V4] });
    const single = await lookupOnce("broker.example.com", {}, { resolver });
    expect(single).toMatchObject({
      error: null,
      address: PUBLIC_V4,
      family: 4,
    });

    const all = await lookupOnce(
      "broker.example.com",
      { all: true },
      { resolver },
    );
    expect(all.address).toEqual([{ address: PUBLIC_V4, family: 4 }]);
  });

  it("refuses a name that resolves internally at connect time (rebinding)", async () => {
    const resolver = resolverFor({ "broker.example.com": ["10.0.0.4"] });
    const result = await lookupOnce("broker.example.com", {}, { resolver });
    expect(result.error).toBeInstanceOf(OutboundRequestBlockedError);
  });

  it("refuses octal and cluster names", async () => {
    const resolver = resolverFor({ "0177.0.0.1": ["127.0.0.1"] });
    for (const host of ["0177.0.0.1", "vortex-cache.fractal-vortex.svc"]) {
      const result = await lookupOnce(host, {}, { resolver });
      expect(result.error?.message).toMatch(/private\/internal/);
    }
  });

  it("lets a socket connect only through a vetted lookup", async () => {
    // A real local listener: the guard refuses loopback, so the socket never
    // connects even though the port is open
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    });
    const outcomeOf = (socket: ReturnType<typeof connectVettedSocket>) =>
      new Promise<string>((resolve) => {
        socket.once("connect", () => resolve("connected"));
        socket.once("error", (error) => resolve(error.message));
      }).finally(() => socket.destroy());

    try {
      // A public-looking name whose resolver answers loopback
      const rebind = resolverFor({ "broker.example.com": ["127.0.0.1"] });
      expect(
        await outcomeOf(
          connectVettedSocket(
            { host: "broker.example.com", port: server.port },
            { resolver: rebind },
          ),
        ),
      ).toMatch(/private\/internal/);

      // An advertised broker given as a loopback IP literal
      expect(
        await outcomeOf(
          connectVettedSocket({ host: "127.0.0.1", port: server.port }),
        ),
      ).toMatch(/private\/internal/);
    } finally {
      server.stop(true);
    }
  });
});

describe("pinEndpointUrl", () => {
  it("pins a broker URL to the vetted IP and keeps the TLS name", async () => {
    const resolver = resolverFor({ "broker.example.com": [PUBLIC_V4] });
    expect(
      await pinEndpointUrl("mqtts://u:p@broker.example.com:8883", { resolver }),
    ).toEqual({
      url: `mqtts://u:p@${PUBLIC_V4}:8883`,
      servername: "broker.example.com",
    });
  });

  it("refuses internal broker URLs", async () => {
    const resolver = resolverFor({ "broker.example.com": ["192.168.0.9"] });
    await expect(
      pinEndpointUrl("redis://broker.example.com:6379", { resolver }),
    ).rejects.toThrow(/private\/internal/);
    const octal = resolverFor({ "012.0.0.1": ["10.0.0.1"] });
    await expect(
      pinEndpointUrl("redis://012.0.0.1:6379", { resolver: octal }),
    ).rejects.toThrow(/private\/internal/);
  });
});
