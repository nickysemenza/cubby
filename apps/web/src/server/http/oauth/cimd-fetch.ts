import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import ipaddr from "ipaddr.js";

/**
 * Cap metadata & JWKS fetches at 64 KiB: `@better-auth/cimd` applies its own
 * 5 KiB cap to client metadata documents, while `jwks_uri` endpoints need up
 * to 64 KiB.
 */
export const MAX_CIMD_RESOURCE_BYTES = 64 * 1024;
const CIMD_FETCH_TIMEOUT_MS = 5_000;

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
];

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
  if (ipaddr.isValid(bareHost)) {
    throw new TypeError("CIMD resource URL cannot use an IP literal");
  }
  if (
    bareHost === "metadata.goog" ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => bareHost.endsWith(suffix))
  ) {
    throw new TypeError("CIMD resource URL points to a blocked local host");
  }
  return url;
}

const BODY_FORBIDDEN_STATUSES = new Set([204, 205, 304]);

/** Read a ReadableStream into a contiguous buffer, failing once `maxBytes` is crossed. */
export async function readStreamWithLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onLimitExceeded: () => Error,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!body) {
    return new Uint8Array(new ArrayBuffer(0));
  }
  const reader = body.getReader();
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
        throw onLimitExceeded();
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
export function createCimdResourceFetcher({
  fetcher = fetch,
}: { fetcher?: typeof fetch } = {}): ClientMetadataResourceFetch {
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
    const timer = setTimeout(() => controller.abort(), CIMD_FETCH_TIMEOUT_MS);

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

      const bytes = await readStreamWithLimit(
        response.body,
        MAX_CIMD_RESOURCE_BYTES,
        () =>
          new TypeError(
            `CIMD resource response exceeded ${MAX_CIMD_RESOURCE_BYTES} byte limit`,
          ),
      );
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
