/**
 * Outbound request guard (SSRF protection).
 *
 * Every outbound request whose target a workflow, trigger, subscription,
 * plugin, or MCP server definition can choose goes through this module:
 *
 * - only `http:` / `https:` for HTTP clients
 * - the host is resolved via DNS and refused if ANY address is internal:
 *   loopback, RFC1918, CGNAT 100.64/10, link-local 169.254/16 (cloud
 *   metadata), 0.0.0.0/8, multicast, reserved, IPv6 loopback / ULA fc00::/7 /
 *   link-local fe80::/10 / multicast, and IPv4 embedded in IPv6 (mapped,
 *   compatible, NAT64, 6to4) of any of those
 * - cluster and local DNS names are refused before any lookup (`localhost`,
 *   `*.svc`, `*.cluster.local`, `*.local`, `*.internal`, single-label names)
 * - `guardedFetch` pins the connection to the vetted IP (the URL host becomes
 *   the IP, `Host` and TLS SNI keep the original name), so a DNS answer that
 *   changes between the check and the connect (DNS rebinding) cannot redirect
 *   the request, and it follows redirects manually (max 5), re-vetting every
 *   hop
 *
 * Platform bypass: hostnames in `VORTEX_INTERNAL_HOST_WHITELIST` are allowed
 * ONLY when the request runs for the platform org (`VORTEX_PLATFORM_ORG_ID`),
 * for first-party system workflows and subscriptions that call in-cluster
 * services. Tenant orgs can never reach an internal address
 */

import { lookup as dnsLookup } from "node:dns";
import { lookup } from "node:dns/promises";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { Socket, connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";

import {
  VORTEX_INTERNAL_HOST_WHITELIST,
  VORTEX_PLATFORM_ORG_ID,
} from "lib/config/env.config";
import logger from "lib/logger";

import type { LookupAddress, LookupOptions } from "node:dns";
import type { ConnectionOptions as TlsConnectionOptions } from "node:tls";

/** Maximum redirect hops `guardedFetch` follows, each re-vetted */
export const MAX_REDIRECTS = 5;

/** A resolved address for a hostname */
export type ResolvedAddress = { address: string; family: number };

/** DNS resolver, injectable for tests */
export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

/** Options shared by every guard entry point */
export type OutboundOptions = {
  /**
   * Organization the request runs for. Only the platform org may use the
   * internal host whitelist; omit it for requests with no trusted org
   */
  organizationId?: string;
  /** Override the DNS resolver (tests) */
  resolver?: HostResolver;
  /** Override the internal host whitelist (tests) */
  internalHostWhitelist?: readonly string[];
  /** Override the platform org id (tests) */
  platformOrgId?: string;
};

/** Options for `guardedFetch` */
export type GuardedFetchOptions = OutboundOptions & {
  /** Maximum redirect hops to follow (default and cap: 5) */
  maxRedirects?: number;
  /** Underlying fetch implementation (tests) */
  fetchImpl?: typeof fetch;
};

/**
 * Why the guard refused a target: `internal` (names or resolves to an
 * internal address), `unresolvable` (no DNS answer), or `invalid` (malformed
 * target, disallowed scheme, or redirect policy)
 */
export type OutboundBlockReason = "internal" | "unresolvable" | "invalid";

/** Thrown when an outbound target is refused by the guard */
export class OutboundRequestBlockedError extends Error {
  readonly reason: OutboundBlockReason;

  constructor(message: string, reason: OutboundBlockReason = "invalid") {
    super(message);
    this.name = "OutboundRequestBlockedError";
    this.reason = reason;
  }
}

const blocked = (hostname: string): OutboundRequestBlockedError =>
  new OutboundRequestBlockedError(
    `Blocked request to private/internal address: ${hostname}`,
    "internal",
  );

/**
 * Blocked IPv4 ranges as unsigned 32-bit base/mask pairs
 */
const BLOCKED_IPV4_CIDRS: ReadonlyArray<{ base: number; mask: number }> = [
  // 0.0.0.0/8 (this network, includes 0.0.0.0)
  { base: 0x00000000, mask: 0xff000000 },
  // 10.0.0.0/8
  { base: 0x0a000000, mask: 0xff000000 },
  // 100.64.0.0/10 (carrier-grade NAT)
  { base: 0x64400000, mask: 0xffc00000 },
  // 127.0.0.0/8 (loopback)
  { base: 0x7f000000, mask: 0xff000000 },
  // 169.254.0.0/16 (link-local, includes cloud metadata 169.254.169.254)
  { base: 0xa9fe0000, mask: 0xffff0000 },
  // 172.16.0.0/12
  { base: 0xac100000, mask: 0xfff00000 },
  // 192.0.0.0/24 (IETF protocol assignments)
  { base: 0xc0000000, mask: 0xffffff00 },
  // 192.0.2.0/24 (TEST-NET-1)
  { base: 0xc0000200, mask: 0xffffff00 },
  // 192.168.0.0/16
  { base: 0xc0a80000, mask: 0xffff0000 },
  // 198.18.0.0/15 (benchmarking)
  { base: 0xc6120000, mask: 0xfffe0000 },
  // 198.51.100.0/24 (TEST-NET-2)
  { base: 0xc6336400, mask: 0xffffff00 },
  // 203.0.113.0/24 (TEST-NET-3)
  { base: 0xcb007100, mask: 0xffffff00 },
  // 224.0.0.0/4 (multicast)
  { base: 0xe0000000, mask: 0xf0000000 },
  // 240.0.0.0/4 (reserved, includes 255.255.255.255 broadcast)
  { base: 0xf0000000, mask: 0xf0000000 },
];

/** Exact hostnames and suffixes that name local or cluster-internal hosts */
const BLOCKED_HOSTNAMES = new Set(["localhost"]);
const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".svc",
  ".cluster.local",
  ".local",
  ".internal",
];

/**
 * Parse a canonical dotted-quad IPv4 string into an unsigned 32-bit integer.
 * Only canonical decimal octets count: `012.0.0.1` is octal 10.0.0.1 to the
 * system resolver, so a non-canonical form (leading zero, hex, short form) is
 * not treated as a literal here and goes through the resolver, whose real
 * answer is then checked
 */
const ipv4ToInt = (ip: string): number | null => {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const octet = Number(p);
    if (octet > 255) return null;
    n = (n << 8) | octet;
  }
  return n >>> 0;
};

/** Returns true if an unsigned 32-bit IPv4 integer is in a blocked range */
const isBlockedIpv4Int = (ip: number): boolean =>
  BLOCKED_IPV4_CIDRS.some(({ base, mask }) => (ip & mask) >>> 0 === base);

/**
 * Parse an IPv6 literal (no brackets, no zone) into eight 16-bit groups,
 * including a trailing embedded dotted-quad. Returns null when malformed
 */
const parseIpv6 = (raw: string): number[] | null => {
  let host = raw;
  let tail: number[] = [];

  const lastColon = host.lastIndexOf(":");
  const maybeV4 = host.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = ipv4ToInt(maybeV4);
    if (v4 === null) return null;
    tail = [v4 >>> 16, v4 & 0xffff];
    // Stand in two zero groups for the dotted quad, overwritten below
    host = `${host.slice(0, lastColon + 1)}0:0`;
  }

  const halves = host.split("::");
  if (halves.length > 2) return null;

  const toGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };

  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  if (!head || !rest) return null;

  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;

  if (tail.length) {
    groups[6] = tail[0];
    groups[7] = tail[1];
  }
  return groups;
};

/** Combine two 16-bit groups into an unsigned 32-bit IPv4 integer */
const groupsToIpv4 = (hi: number, lo: number): number =>
  ((hi << 16) | lo) >>> 0;

/** Returns true if eight IPv6 groups name a blocked address */
const isBlockedIpv6Groups = (g: number[]): boolean => {
  const allZeroUntil = (n: number) => g.slice(0, n).every((x) => x === 0);

  // :: (unspecified) and ::1 (loopback)
  if (allZeroUntil(7) && (g[7] === 0 || g[7] === 1)) return true;

  // ::ffff:0:0/96 (IPv4-mapped): never a real remote peer, so the whole
  // range is refused rather than trusting the embedded IPv4
  if (allZeroUntil(5) && g[5] === 0xffff) return true;
  // ::a.b.c.d (IPv4-compatible, deprecated)
  if (allZeroUntil(6)) return isBlockedIpv4Int(groupsToIpv4(g[6], g[7]));
  // 64:ff9b::a.b.c.d and 64:ff9b:1::/48 (NAT64)
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    return isBlockedIpv4Int(groupsToIpv4(g[6], g[7]));
  }
  // 2001::/32 (Teredo tunnels to an arbitrary IPv4 peer)
  if (g[0] === 0x2001 && g[1] === 0) return true;
  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true;
  // 2002:AABB:CCDD::/48 (6to4 embeds the IPv4 in groups 1-2)
  if (g[0] === 0x2002) return isBlockedIpv4Int(groupsToIpv4(g[1], g[2]));

  // fc00::/7 (unique local)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local) and fec0::/10 (deprecated site-local)
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;
  // 100::/64 (discard-only)
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  return false;
};

/** Strip brackets, an IPv6 zone id, trailing dots, and lowercase a host */
const normalizeHost = (host: string): string => {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  const zone = h.indexOf("%");
  if (zone !== -1 && h.includes(":")) h = h.slice(0, zone);
  return h.replace(/\.+$/, "");
};

/**
 * Returns true if an IP literal (IPv4 or IPv6, optionally bracketed) is an
 * internal address. Non-IP strings return false
 */
export const isBlockedIp = (ip: string): boolean => {
  const host = normalizeHost(ip);
  const v4 = ipv4ToInt(host);
  if (v4 !== null) return isBlockedIpv4Int(v4);
  if (!host.includes(":")) return false;
  const groups = parseIpv6(host);
  // A malformed IPv6-looking literal is refused rather than guessed at
  return groups === null ? true : isBlockedIpv6Groups(groups);
};

/** Returns true if a hostname is a reserved local or cluster-internal name */
export const isBlockedHostname = (hostname: string): boolean => {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_HOSTNAME_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (BLOCKED_HOSTNAME_SUFFIXES.some((s) => host === s.slice(1))) return true;
  // A single-label name resolves through the cluster search domains to an
  // in-cluster service, never to a public host
  if (!isIpLiteral(host) && !host.includes(".")) return true;
  return false;
};

const isIpLiteral = (host: string): boolean =>
  ipv4ToInt(host) !== null || host.includes(":");

/**
 * Returns true if the hostname is whitelisted for this request: the request
 * must run for the platform org and the host must be listed exactly
 */
export const isInternalHostWhitelisted = (
  hostname: string,
  options: OutboundOptions = {},
): boolean => {
  const platformOrgId = options.platformOrgId ?? VORTEX_PLATFORM_ORG_ID;
  const whitelist =
    options.internalHostWhitelist ?? VORTEX_INTERNAL_HOST_WHITELIST;
  if (!options.organizationId || !platformOrgId) return false;
  if (options.organizationId !== platformOrgId) return false;
  return whitelist.includes(normalizeHost(hostname));
};

/** Default resolver: the system resolver, every A and AAAA answer */
const systemResolver: HostResolver = async (hostname) => {
  try {
    return await lookup(hostname, { all: true, verbatim: true });
  } catch {
    return [];
  }
};

/** Result of vetting a host */
export type VettedHost = {
  /** Normalized hostname (no brackets, lowercase) */
  hostname: string;
  /**
   * The vetted IP to connect to. Undefined only for a whitelisted platform
   * host, which connects through normal DNS
   */
  address?: string;
  family?: number;
  /** Every vetted answer, IPv4 first (connect fallbacks) */
  addresses: ResolvedAddress[];
  whitelisted: boolean;
};

/**
 * Vet a raw host for any outbound connection. Resolves it via DNS and
 * refuses it when the name or ANY resolved address is internal.
 * Throws `OutboundRequestBlockedError`
 */
export async function vetHost(
  host: string,
  options: OutboundOptions = {},
): Promise<VettedHost> {
  if (!host || typeof host !== "string" || !normalizeHost(host)) {
    throw new OutboundRequestBlockedError("Host is required");
  }
  const hostname = normalizeHost(host);

  if (isInternalHostWhitelisted(hostname, options)) {
    logger.debug?.("Outbound request to whitelisted platform host", {
      hostname,
    });
    return { hostname, addresses: [], whitelisted: true };
  }

  if (isIpLiteral(hostname)) {
    if (isBlockedIp(hostname)) throw blocked(hostname);
    const family = hostname.includes(":") ? 6 : 4;
    return {
      hostname,
      address: hostname,
      family,
      addresses: [{ address: hostname, family }],
      whitelisted: false,
    };
  }

  if (isBlockedHostname(hostname)) throw blocked(hostname);

  const resolver = options.resolver ?? systemResolver;
  const addresses = await resolver(hostname);
  if (addresses.length === 0) {
    throw new OutboundRequestBlockedError(
      `Could not resolve host: ${hostname}`,
      "unresolvable",
    );
  }
  const internal = addresses.find((a) => isBlockedIp(a.address));
  if (internal) {
    // The resolved address stays in the server log; echoing it to the
    // workflow would turn the guard into an internal DNS oracle
    logger.warn("Outbound request blocked: host resolves internally", {
      hostname,
      address: internal.address,
    });
    throw blocked(hostname);
  }

  // Prefer IPv4: the cluster network is not guaranteed IPv6 egress
  const ordered = [
    ...addresses.filter((a) => a.family === 4),
    ...addresses.filter((a) => a.family !== 4),
  ];
  const [chosen] = ordered;
  return {
    hostname,
    address: chosen.address,
    family: chosen.family,
    addresses: ordered,
    whitelisted: false,
  };
}

/** Parse a URL and require an http(s) scheme */
const parseHttpUrl = (input: string | URL): URL => {
  let url: URL;
  try {
    url = new URL(String(input));
  } catch {
    throw new OutboundRequestBlockedError(`Invalid URL: ${String(input)}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new OutboundRequestBlockedError(
      `Blocked request to unsupported scheme: ${url.protocol}`,
    );
  }
  return url;
};

/**
 * Vet an http(s) URL: scheme, literal host, and every resolved address.
 * Throws `OutboundRequestBlockedError`
 */
export async function vetUrl(
  input: string | URL,
  options: OutboundOptions = {},
): Promise<{ url: URL } & VettedHost> {
  const url = parseHttpUrl(input);
  const vetted = await vetHost(url.hostname, options);
  return { url, ...vetted };
}

/**
 * Vet a non-HTTP endpoint before connecting: a URL with any scheme
 * (`redis://`, `amqp://`, `mqtt://`, `nats://`, `postgres://`, `ws://`, ...),
 * a `host:port`, a bracketed `[v6]:port`, or a bare host. A comma-separated
 * list (Kafka brokers, NATS servers) vets every entry. Throws
 * `OutboundRequestBlockedError`
 */
export async function assertSafeEndpoint(
  endpoint: string,
  options: OutboundOptions = {},
): Promise<void> {
  if (!endpoint || typeof endpoint !== "string" || !endpoint.trim()) {
    throw new OutboundRequestBlockedError("Endpoint is required");
  }

  const entries = endpoint
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new OutboundRequestBlockedError("Endpoint is required");
  }

  for (const entry of entries) {
    for (const host of endpointHosts(entry)) {
      await vetHost(host, options);
    }
  }
}

/** Connection-string keys that override the host (libpq, node-postgres) */
const HOST_OVERRIDE_KEYS = ["host", "hostaddr"];

/**
 * Extract every host an endpoint entry connects to: a URL (plus any `host`
 * / `hostaddr` query override), a libpq `key=value` string, `host:port`,
 * `[v6]:port`, or a bare host
 */
const endpointHosts = (entry: string): string[] => {
  if (entry.includes("://")) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new OutboundRequestBlockedError(`Invalid endpoint: ${entry}`);
    }
    const overrides = HOST_OVERRIDE_KEYS.flatMap((k) =>
      url.searchParams.getAll(k),
    );
    if (!url.hostname && overrides.length === 0) {
      throw new OutboundRequestBlockedError(`Invalid endpoint: ${entry}`);
    }
    return [...(url.hostname ? [url.hostname] : []), ...overrides];
  }

  if (/\b(host|hostaddr)\s*=/.test(entry)) {
    // libpq keyword/value form: `host=db.example.com port=5432 ...`
    return [...entry.matchAll(/\b(?:host|hostaddr)\s*=\s*'?([^\s']+)/g)].map(
      (m) => m[1],
    );
  }

  return [endpointHost(entry)];
};

/** Extract the host from `host:port`, `[v6]:port`, or a bare host */
const endpointHost = (entry: string): string => {
  if (entry.startsWith("[")) {
    const end = entry.indexOf("]");
    if (end === -1) {
      throw new OutboundRequestBlockedError(`Invalid endpoint: ${entry}`);
    }
    return entry.slice(1, end);
  }
  // A bare IPv6 literal has several colons; host:port has exactly one
  const colons = entry.split(":").length - 1;
  if (colons === 1) return entry.slice(0, entry.indexOf(":"));
  return entry.split("/")[0];
};

/** Headers dropped when a redirect crosses to another origin */
const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization"];

type BunRequestInit = RequestInit & {
  tls?: Record<string, unknown>;
  unix?: string;
  proxy?: unknown;
};

/**
 * Build the request for one hop: the URL host becomes the vetted IP and the
 * original name moves to `Host` and TLS SNI, so the socket connects to
 * exactly the address that was checked
 */
const pinRequest = (
  vetted: { url: URL } & VettedHost,
  address: ResolvedAddress | undefined,
  headers: Headers,
  init: BunRequestInit,
): { target: string; init: BunRequestInit } => {
  if (vetted.whitelisted || !address) {
    return { target: vetted.url.href, init: { ...init, headers } };
  }

  const pinned = new URL(vetted.url.href);
  pinned.hostname =
    address.family === 6 ? `[${address.address}]` : address.address;

  const pinnedHeaders = new Headers(headers);
  pinnedHeaders.set("host", vetted.url.host);

  const isNamedHost = !isIpLiteral(vetted.hostname);
  const tls =
    vetted.url.protocol === "https:" && isNamedHost
      ? { ...(init.tls ?? {}), serverName: vetted.hostname }
      : init.tls;

  return {
    target: pinned.href,
    init: { ...init, headers: pinnedHeaders, ...(tls && { tls }) },
  };
};

/** Most vetted addresses tried for one hop before giving up */
const MAX_CONNECT_ATTEMPTS = 3;

/**
 * Send one hop to the vetted address. A connection failure (no response at
 * all) falls back to the host's next vetted address, every one of which was
 * checked, so a dead first A record does not fail a multi-homed host
 */
const fetchPinned = async (
  fetchImpl: typeof fetch,
  vetted: { url: URL } & VettedHost,
  headers: Headers,
  init: BunRequestInit,
): Promise<Response> => {
  const candidates = vetted.addresses.slice(0, MAX_CONNECT_ATTEMPTS);
  const replayable = !(init.body instanceof ReadableStream);

  for (let i = 0; ; i += 1) {
    const { target, init: hopInit } = pinRequest(
      vetted,
      candidates[i],
      headers,
      init,
    );
    try {
      return await fetchImpl(target, hopInit as RequestInit);
    } catch (error) {
      const aborted =
        init.signal?.aborted ||
        (error instanceof Error && error.name === "AbortError");
      if (aborted || !replayable || i + 1 >= candidates.length) throw error;
    }
  }
};

/**
 * `fetch` with the outbound guard applied: http(s) only, DNS-resolved
 * address checks, connection pinned to the vetted IP, and redirects followed
 * manually (max 5) with every hop re-vetted.
 *
 * `init.redirect` keeps its usual meaning: `"follow"` (default) follows
 * vetted hops, `"manual"` returns the 3xx response, `"error"` throws on a
 * 3xx. Bun's `unix` and `proxy` options are stripped so a caller-supplied
 * init cannot route around the pinned socket
 */
export async function guardedFetch(
  input: string | URL,
  init: RequestInit = {},
  options: GuardedFetchOptions = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxRedirects = Math.min(
    Math.max(options.maxRedirects ?? MAX_REDIRECTS, 0),
    MAX_REDIRECTS,
  );
  const redirectMode = init.redirect ?? "follow";

  const {
    unix: _unix,
    proxy: _proxy,
    redirect: _redirect,
    ...baseInit
  } = init as BunRequestInit;

  let currentUrl = String(input);
  let method = (baseInit.method ?? "GET").toUpperCase();
  let body = baseInit.body;
  const headers = new Headers(baseInit.headers);

  for (let hop = 0; ; hop += 1) {
    const vetted = await vetUrl(currentUrl, options);
    const response = await fetchPinned(fetchImpl, vetted, headers, {
      ...baseInit,
      method,
      body,
      redirect: "manual",
    });
    // Report the logical URL, not the pinned IP form
    Object.defineProperty(response, "url", {
      value: vetted.url.href,
      configurable: true,
    });

    const location = response.headers.get("location");
    const isRedirect =
      response.status >= 300 && response.status < 400 && !!location;
    if (!isRedirect || redirectMode === "manual") return response;

    if (redirectMode === "error") {
      await response.body?.cancel();
      throw new OutboundRequestBlockedError(
        "Redirects are not allowed for this request",
      );
    }
    if (hop >= maxRedirects) {
      await response.body?.cancel();
      throw new OutboundRequestBlockedError(
        `Too many redirects (max ${maxRedirects})`,
      );
    }

    await response.body?.cancel();
    const nextUrl = new URL(location as string, vetted.url);

    // Standard redirect method rewriting: 303 always becomes GET (except
    // HEAD), and 301/302 turn a POST into a GET
    const toGet =
      (response.status === 303 && method !== "HEAD") ||
      ((response.status === 301 || response.status === 302) &&
        method === "POST");
    if (toGet) {
      method = "GET";
      body = undefined;
      headers.delete("content-type");
      headers.delete("content-length");
    } else if (body instanceof ReadableStream) {
      throw new OutboundRequestBlockedError(
        "Cannot replay a streamed request body across a redirect",
      );
    }

    if (nextUrl.origin !== vetted.url.origin) {
      for (const name of CREDENTIAL_HEADERS) headers.delete(name);
    }

    currentUrl = nextUrl.href;
  }
}

/** Node-style `dns.lookup` callback */
type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * A `dns.lookup`-compatible function that vets every answer before a socket
 * connects. Pass it as `lookup` to `net`/`tls` sockets, `http(s).Agent`s, or
 * any client that forwards socket options: every connect and reconnect is
 * re-vetted, so a DNS answer that later turns internal (rebinding) is refused
 * at connect time. A whitelisted platform host uses the system resolver
 */
export function createVettingLookup(options: OutboundOptions = {}) {
  return (
    hostname: string,
    lookupOptions: LookupOptions | number | LookupCallback,
    callback?: LookupCallback,
  ): void => {
    const cb = (
      typeof lookupOptions === "function" ? lookupOptions : callback
    ) as LookupCallback;
    const opts: LookupOptions =
      typeof lookupOptions === "number"
        ? { family: lookupOptions }
        : typeof lookupOptions === "object" && lookupOptions
          ? lookupOptions
          : {};

    vetHost(hostname, options).then(
      (vetted) => {
        if (vetted.whitelisted) {
          dnsLookup(hostname, { ...opts, all: true }, (error, answers) =>
            opts.all
              ? cb(error, answers ?? [])
              : cb(error, answers?.[0]?.address ?? "", answers?.[0]?.family),
          );
          return;
        }
        const wanted = vetted.addresses.filter(
          (a) => !opts.family || a.family === opts.family,
        );
        if (wanted.length === 0) {
          cb(
            new OutboundRequestBlockedError(
              `Could not resolve host: ${vetted.hostname}`,
              "unresolvable",
            ),
            "",
          );
          return;
        }
        if (opts.all) cb(null, wanted);
        else cb(null, wanted[0].address, wanted[0].family);
      },
      (error: Error) => cb(error, ""),
    );
  };
}

/**
 * Vet a non-HTTP endpoint URL (`redis://`, `mqtts://`, ...) and pin it: the
 * returned URL's host is the vetted IP, and `servername` carries the original
 * name for TLS. A client given the pinned URL connects and reconnects to that
 * exact address, so a later DNS change cannot retarget it. Throws
 * `OutboundRequestBlockedError`
 */
export async function pinEndpointUrl(
  endpoint: string,
  options: OutboundOptions = {},
): Promise<{ url: string; servername?: string }> {
  await assertSafeEndpoint(endpoint, options);

  const url = new URL(endpoint);
  const vetted = await vetHost(url.hostname, options);
  if (vetted.whitelisted || !vetted.address) return { url: url.href };

  const pinned = new URL(url.href);
  pinned.hostname =
    vetted.family === 6 ? `[${vetted.address}]` : vetted.address;
  return {
    url: pinned.href,
    ...(!isIpLiteral(vetted.hostname) && { servername: vetted.hostname }),
  };
}

/**
 * Open a TCP or TLS socket whose address lookup is vetted. A socket factory
 * for clients that accept one (Kafka): every connection, including to
 * brokers a cluster advertises later, is checked
 */
export const connectVettedSocket = (
  target: {
    host: string;
    port: number;
    tls?: TlsConnectionOptions | boolean;
    onConnect?: () => void;
  },
  options: OutboundOptions = {},
): Socket => {
  const lookup = createVettingLookup(options);
  const { host, port, onConnect } = target;

  // Sockets skip `lookup` for an IP literal, so a literal is vetted here (a
  // cluster can advertise brokers by IP)
  const literal = normalizeHost(host);
  if (
    isIpLiteral(literal) &&
    !isInternalHostWhitelisted(literal, options) &&
    isBlockedIp(literal)
  ) {
    const refused = new Socket();
    process.nextTick(() => refused.destroy(blocked(literal)));
    return refused;
  }

  if (target.tls) {
    return tlsConnect(
      {
        host,
        port,
        lookup,
        ...(!isIpLiteral(normalizeHost(host)) && { servername: host }),
        ...(typeof target.tls === "object" ? target.tls : {}),
      },
      onConnect,
    );
  }
  return netConnect({ host, port, lookup }, onConnect);
};

/**
 * HTTP(S) agents whose sockets connect only to vetted addresses. For SDKs
 * built on `node:http(s)` (AWS `requestHandler: { httpAgent, httpsAgent }`)
 */
export const createVettedAgents = (options: OutboundOptions = {}) => {
  const lookup = createVettingLookup(options);
  return {
    httpAgent: new HttpAgent({ keepAlive: true, lookup }),
    httpsAgent: new HttpsAgent({ keepAlive: true, lookup }),
  };
};

/** A vetted WebSocket target, pinned to the checked IP */
export type PinnedWebSocketTarget = {
  /** URL to open: the host is the vetted IP (unless whitelisted) */
  url: string;
  /** Carries the original `Host` */
  headers: Record<string, string>;
  /** Carries the original name as TLS SNI for `wss:` */
  tls?: { serverName: string };
};

/**
 * Vet a `ws:` / `wss:` URL and pin it to the vetted IP. Pass the result's
 * `headers` and `tls` to Bun's `WebSocket` constructor so the TLS certificate
 * and `Host` still match the original name. Throws
 * `OutboundRequestBlockedError`
 */
export async function vetWebSocketUrl(
  input: string | URL,
  options: OutboundOptions = {},
): Promise<PinnedWebSocketTarget> {
  let url: URL;
  try {
    url = new URL(String(input));
  } catch {
    throw new OutboundRequestBlockedError(`Invalid URL: ${String(input)}`);
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new OutboundRequestBlockedError(
      `Blocked connection to unsupported scheme: ${url.protocol}`,
    );
  }

  const vetted = await vetHost(url.hostname, options);
  if (vetted.whitelisted || !vetted.address) {
    return { url: url.href, headers: {} };
  }

  const pinned = new URL(url.href);
  pinned.hostname =
    vetted.family === 6 ? `[${vetted.address}]` : vetted.address;

  return {
    url: pinned.href,
    headers: { Host: url.host },
    ...(url.protocol === "wss:" &&
      !isIpLiteral(vetted.hostname) && {
        tls: { serverName: vetted.hostname },
      }),
  };
}

/** A `fetch`-compatible function bound to one set of guard options */
export const createGuardedFetch =
  (options: GuardedFetchOptions = {}) =>
  (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (input instanceof Request) {
      return guardedFetch(
        input.url,
        {
          method: input.method,
          headers: input.headers,
          body: input.body,
          signal: input.signal,
          redirect: input.redirect,
          ...init,
        },
        options,
      );
    }
    return guardedFetch(input, init, options);
  };

/**
 * Returns true if the URL names an internal target by its LITERAL host (no
 * DNS). A cheap pre-check for config validation; use `vetUrl` or
 * `guardedFetch` before actually connecting
 */
export const isBlockedUrl = (url: URL): boolean => {
  const host = normalizeHost(url.hostname);
  if (isIpLiteral(host)) return isBlockedIp(host);
  return isBlockedHostname(host);
};

/**
 * Validate a URL by its literal host only (sync).
 * Throws if the URL targets a blocked address or uses a disallowed scheme
 */
export function assertSafeUrl(urlStr: string): URL {
  const url = parseHttpUrl(urlStr);
  if (isBlockedUrl(url)) throw blocked(url.hostname);
  return url;
}

/**
 * Validate a URL, resolving its host via DNS and refusing it when any
 * address is internal. Prefer `guardedFetch`, which also pins the connection
 * and re-vets redirects; use this for clients that cannot take a custom fetch
 */
export async function assertSafeResolvedUrl(
  urlStr: string,
  options: OutboundOptions = {},
): Promise<URL> {
  const { url } = await vetUrl(urlStr, options);
  return url;
}

/**
 * Validate a raw host before a non-HTTP connection (SSH, FTP, brokers).
 * Resolves the host via DNS and refuses any internal resolution
 */
export async function assertSafeHost(
  host: string,
  options: OutboundOptions = {},
): Promise<void> {
  await vetHost(host, options);
}
