import ipaddr from "ipaddr.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export { MAX_EXTERNAL_HTML_BYTES } from "@cubby/schemas/values/constants";
export const MAX_EXTERNAL_IMAGE_BYTES = 50 * 1024 * 1024;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
]);

export class ExternalFetchError extends Error {
  /** The external site's HTTP status, for `upstream-refused`. */
  readonly status?: number;

  constructor(
    message: string,
    readonly code:
      | "invalid-url"
      | "blocked-url"
      | "redirect-limit"
      | "missing-location"
      | "unexpected-content-type"
      | "body-too-large"
      // The external site refused, rate-limited or failed the request.
      | "upstream-refused",
    options: { status?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "ExternalFetchError";
    this.status = options.status;
  }
}

const BLOCKED_IPV4_RANGES = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
].map((range) => ipaddr.IPv4.parseCIDR(range));

const BLOCKED_IPV6_RANGES = ["::/128", "::1/128", "fe80::/10", "fc00::/7"].map(
  (range) => ipaddr.IPv6.parseCIDR(range),
);

function isPrivateIp(host: string): boolean {
  const normalized = host.replace(/^\[/, "").replace(/\]$/, "");
  if (!ipaddr.isValid(normalized)) return false;
  const address = ipaddr.process(normalized);
  return address.kind() === "ipv4"
    ? BLOCKED_IPV4_RANGES.some((range) => address.match(range))
    : BLOCKED_IPV6_RANGES.some((range) => address.match(range));
}

/** Validate a user/upstream-controlled URL before a server-side fetch. */
export function validateExternalHttpUrl(value: string | URL, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new ExternalFetchError(
      "External URL must be a valid URL",
      "invalid-url",
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ExternalFetchError(
      "External fetches only support HTTP(S) URLs",
      "blocked-url",
    );
  }
  if (url.username || url.password) {
    throw new ExternalFetchError(
      "External URLs cannot include credentials",
      "blocked-url",
    );
  }

  const host = url.hostname.toLowerCase();
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    isPrivateIp(host)
  ) {
    throw new ExternalFetchError(
      "External URL points to a private or local host",
      "blocked-url",
    );
  }
  return url;
}

/** Safe log representation: never includes credentials, query, or fragment. */
export function sanitizeExternalUrl(value: string | URL): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}

export type ExternalFetchOptions = Omit<RequestInit, "fetcher"> & {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  maxRedirects?: number;
  /**
   * Called with each redirect target before it is fetched; throw to refuse
   * it. The returned Response has no `url`, so a caller that needs the final
   * URL records the last target here.
   */
  onRedirect?: (url: URL) => void;
};

function responseWithDeadline(
  response: Response,
  signal: AbortSignal,
  cleanup: () => void,
): Response {
  if (!response.body) {
    cleanup();
    return response;
  }

  const reader = response.body.getReader();
  let closed = false;
  let reading = false;
  let released = false;
  let streamController: ReadableStreamDefaultController<Uint8Array>;

  const release = () => {
    if (released || reading) return;
    released = true;
    reader.releaseLock();
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", abortBody);
    cleanup();
  };
  const abortBody = () => {
    if (closed) return;
    const reason = signal.reason;
    finish();
    void reader
      .cancel(reason)
      .finally(release)
      .catch(() => {
        // SILENT: the stream reports the original abort reason below.
      });
    streamController.error(reason);
  };
  signal.addEventListener("abort", abortBody, { once: true });

  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
        if (signal.aborted) abortBody();
      },
      async pull(controller) {
        reading = true;
        try {
          const { done, value } = await reader.read();
          if (closed) return;
          if (done) {
            finish();
            controller.close();
          } else if (value) {
            controller.enqueue(value);
          }
        } catch (error) {
          if (closed) return;
          finish();
          controller.error(error);
        } finally {
          reading = false;
          if (closed) release();
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          finish();
          release();
        }
      },
    },
    { highWaterMark: 0 },
  );

  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/** Fetch with a bounded redirect chain, validating every redirect target. */
export async function fetchExternalResponse(
  value: string | URL,
  options: ExternalFetchOptions = {},
): Promise<Response> {
  const {
    fetcher = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    onRedirect,
    ...init
  } = options;
  let current = validateExternalHttpUrl(value);
  const controller = new AbortController();
  const callerSignal = init.signal;
  const abortFromCaller = () => controller.abort(callerSignal?.reason);
  callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
  if (callerSignal?.aborted) abortFromCaller();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const cleanup = () => {
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", abortFromCaller);
  };
  let responseOwnsDeadline = false;

  try {
    for (let redirects = 0; ; redirects += 1) {
      if (controller.signal.aborted) throw controller.signal.reason;
      const response = await fetcher(current, {
        ...init,
        redirect: "manual",
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        void response.body?.cancel(controller.signal.reason).catch(() => {
          // SILENT: the stream reports the original abort reason below.
        });
        throw controller.signal.reason;
      }
      if (!REDIRECT_STATUSES.has(response.status)) {
        const boundedResponse = responseWithDeadline(
          response,
          controller.signal,
          cleanup,
        );
        responseOwnsDeadline = true;
        return boundedResponse;
      }

      await response.body?.cancel();
      if (redirects >= maxRedirects) {
        throw new ExternalFetchError(
          `External fetch exceeded ${maxRedirects} redirects`,
          "redirect-limit",
        );
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new ExternalFetchError(
          "External redirect omitted its Location header",
          "missing-location",
        );
      }
      current = validateExternalHttpUrl(location, current);
      onRedirect?.(current);
    }
  } finally {
    if (!responseOwnsDeadline) cleanup();
  }
}

export function assertResponseContentType(
  response: Response,
  allowedPrefixes: readonly string[],
): string {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!allowedPrefixes.some((prefix) => contentType.startsWith(prefix))) {
    throw new ExternalFetchError(
      `Unexpected response content type: ${contentType || "missing"}`,
      "unexpected-content-type",
    );
  }
  return contentType.split(";", 1)[0] ?? contentType;
}

function assertAdvertisedSize(response: Response, maxBytes: number): void {
  const advertised = Number(response.headers.get("content-length"));
  if (Number.isFinite(advertised) && advertised > maxBytes) {
    throw new ExternalFetchError(
      `External response exceeds ${maxBytes} bytes`,
      "body-too-large",
    );
  }
}

/** Read a ReadableStream into a contiguous buffer, failing once `maxBytes` is crossed. */
export async function readBoundedStream(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onLimitExceeded: () => Error,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!body) return new Uint8Array(new ArrayBuffer(0));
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
        const error = onLimitExceeded();
        await reader.cancel(error).catch(() => {
          // SILENT: a cleanup failure must not replace the size diagnostic.
        });
        throw error;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
}

export async function readResponseWithLimit(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  try {
    assertAdvertisedSize(response, maxBytes);
  } catch (error) {
    // SILENT: cancellation must release the deadline without replacing the original size diagnostic.
    await response.body?.cancel(error).catch(() => {});
    throw error;
  }
  return readBoundedStream(
    response.body,
    maxBytes,
    () =>
      new ExternalFetchError(
        `External response exceeds ${maxBytes} bytes`,
        "body-too-large",
      ),
  );
}

/** Join byte chunks into one contiguous buffer. */
export function concatBytes(
  chunks: readonly Uint8Array[],
): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const result = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

/** Preserve streaming while failing the consumer once the byte budget is crossed. */
export function responseBodyWithLimit(
  response: Response,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  try {
    assertAdvertisedSize(response, maxBytes);
  } catch (error) {
    // SILENT: cancellation releases the deadline timer and caller abort listener
    // without replacing the original size diagnostic.
    void response.body?.cancel(error).catch(() => {
      // SILENT: the caller receives the original size diagnostic below.
    });
    throw error;
  }
  if (!response.body) return new ReadableStream({ start: (c) => c.close() });
  let total = 0;
  return response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          controller.error(
            new ExternalFetchError(
              `External response exceeds ${maxBytes} bytes`,
              "body-too-large",
            ),
          );
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}
