import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import ipaddr from "ipaddr.js";

/**
 * Cap metadata & JWKS fetches at 64 KiB: `@better-auth/cimd` applies its own
 * 5 KiB cap to client metadata documents, while `jwks_uri` endpoints need up
 * to 64 KiB.
 */
export const MAX_CIMD_RESOURCE_BYTES = 64 * 1024;
const CIMD_FETCH_TIMEOUT_MS = 5_000;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
];

/** RFC 6890 non-globally-routable IPv4 ranges. */
const RFC6890_BLOCKED_IPV4 = [
  "0.0.0.0/8", // "This host on this network"
  "10.0.0.0/8", // Private-Use (RFC 1918)
  "100.64.0.0/10", // Shared Address Space / CGNAT (RFC 6598)
  "127.0.0.0/8", // Loopback (RFC 1122)
  "169.254.0.0/16", // Link Local / Cloud metadata (RFC 3927)
  "172.16.0.0/12", // Private-Use (RFC 1918)
  "192.0.0.0/24", // IETF Protocol Assignments (RFC 6890)
  "192.0.2.0/24", // Documentation TEST-NET-1
  "192.88.99.0/24", // 6to4 Relay Anycast
  "192.168.0.0/16", // Private-Use (RFC 1918)
  "198.18.0.0/15", // Benchmarking (RFC 2544)
  "198.51.100.0/24", // Documentation TEST-NET-2
  "203.0.113.0/24", // Documentation TEST-NET-3
  "224.0.0.0/4", // Multicast
  "240.0.0.0/4", // Reserved + Broadcast
].map((range) => ipaddr.IPv4.parseCIDR(range));

/** RFC 6890 non-globally-routable IPv6 ranges. */
const RFC6890_BLOCKED_IPV6 = [
  "::/128", // Unspecified
  "::1/128", // Loopback
  "::ffff:0:0/96", // IPv4-mapped
  "64:ff9b::/96", // NAT64
  "100::/64", // Discard-Only
  "2001::/23", // IETF Protocol Assignments (includes Teredo/Benchmarking)
  "2001:db8::/32", // Documentation
  "2002::/16", // 6to4
  "fc00::/7", // Unique-Local (ULA)
  "fe80::/10", // Link-Local Unicast
  "ff00::/8", // Multicast
].map((range) => ipaddr.IPv6.parseCIDR(range));

/** Returns `true` when `address` is an RFC 6890 non-public IP literal. */
export function isNonPublicRfc6890Ip(rawHost: string): boolean {
  const normalized = rawHost.replace(/^\[/u, "").replace(/\]$/u, "");
  if (!ipaddr.isValid(normalized)) return false;
  // Use `parse` (not `process`) so IPv4-mapped IPv6 literals like `::ffff:1.1.1.1`
  // stay IPv6 and match `::ffff:0:0/96` instead of being unwrapped to public IPv4.
  const parsed = ipaddr.parse(normalized);
  return parsed.kind() === "ipv4"
    ? RFC6890_BLOCKED_IPV4.some((range) => parsed.match(range))
    : RFC6890_BLOCKED_IPV6.some((range) => parsed.match(range));
}

/**
 * Validate a CIMD metadata document or `jwks_uri` URL per SEP-991 / CIMD draft.
 * Strictly requires HTTPS, no embedded credentials, no fragment, and a public
 * DNS hostname (rejects bare IP literals and special-use local hostnames).
 */
export function validateCimdResourceUrl(input: RequestInfo | URL): URL {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError("CIMD resource URL is not a valid URL");
  }
  if (url.protocol !== "https:") {
    throw new TypeError("CIMD resource URL must use HTTPS");
  }
  if (url.username || url.password) {
    throw new TypeError("CIMD resource URL cannot contain credentials");
  }
  if (url.hash) {
    throw new TypeError("CIMD resource URL cannot contain a fragment");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  const bareHost = host.replace(/^\[/u, "").replace(/\]$/u, "");
  if (!bareHost || !bareHost.includes(".")) {
    throw new TypeError("CIMD resource URL must use a public domain hostname");
  }
  if (ipaddr.isValid(bareHost) || isNonPublicRfc6890Ip(bareHost)) {
    throw new TypeError("CIMD resource URL cannot use an IP literal");
  }
  if (
    BLOCKED_HOSTNAMES.has(bareHost) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => bareHost.endsWith(suffix))
  ) {
    throw new TypeError("CIMD resource URL points to a blocked local host");
  }
  return url;
}

const BODY_FORBIDDEN_STATUSES = new Set([204, 205, 304]);

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body || BODY_FORBIDDEN_STATUSES.has(response.status)) {
    return new Uint8Array(new ArrayBuffer(0));
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new TypeError(
          `CIMD resource response exceeded ${maxBytes} byte limit`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/**
 * Create a Cloudflare Workers–safe `fetchClientMetadataResource` transport for
 * `@better-auth/cimd` and `@better-auth/oauth-provider` JWKS lookups.
 *
 * Enforces HTTPS-only public hostnames, refuses HTTP redirects (`3xx`), caps
 * response size at 64 KiB, and bounds total fetch latency.
 */
export function createCimdResourceFetcher(
  options: {
    fetcher?: typeof fetch;
    maxBytes?: number;
    timeoutMs?: number;
  } = {},
): ClientMetadataResourceFetch {
  const fetcher = options.fetcher ?? fetch;
  const maxBytes = options.maxBytes ?? MAX_CIMD_RESOURCE_BYTES;
  const timeoutMs = options.timeoutMs ?? CIMD_FETCH_TIMEOUT_MS;

  return async (input, init) => {
    const url = validateCimdResourceUrl(input);
    const controller = new AbortController();
    const callerSignal = init?.signal ?? undefined;
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetcher(url.href, {
        ...init,
        method: init?.method ?? "GET",
        redirect: "manual",
        signal: controller.signal,
      });

      if (
        response.redirected ||
        response.type === "opaqueredirect" ||
        (response.status >= 300 &&
          response.status < 400 &&
          response.status !== 304)
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new TypeError("CIMD resource fetches must not follow redirects");
      }

      if (BODY_FORBIDDEN_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        return new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }

      const bytes = await readBoundedBody(response, maxBytes);
      return new Response(bytes, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  };
}
