import type { R2Bucket } from "@cloudflare/workers-types";
import { MAX_IMAGE_UPLOAD_BYTES } from "@cubby/schemas/image";
import { z } from "zod";

import { env as processEnv } from "~/env";
import { decodeBase64Url, encodeBase64Url } from "~/lib/base64";
import {
  getAppOrigin,
  getExecutionCtx,
  getSigningSecret,
} from "~/server/cf-env";
import { readStreamWithLimit } from "~/server/http/oauth/cimd-fetch";

const GRANT_VERSION = 1;
const GRANT_DOMAIN_PREFIX = "cubby-r2-grant-v1:";
const R2_UPLOAD_GRANT_PATH = "/api/uploads";
const R2_DOWNLOAD_GRANT_PATH = "/api/media-grants";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const uploadGrantPayloadSchema = z.strictObject({
  v: z.literal(GRANT_VERSION),
  purpose: z.literal("upload"),
  key: z.string().min(1),
  contentType: z.string().min(1),
  maxBytes: z.number().int().positive().max(MAX_IMAGE_UPLOAD_BYTES),
  exp: z.number().int().positive(),
});

const downloadGrantPayloadSchema = z.strictObject({
  v: z.literal(GRANT_VERSION),
  purpose: z.literal("download"),
  key: z.string().min(1),
  exp: z.number().int().positive(),
});

const grantPayloadSchema = z.discriminatedUnion("purpose", [
  uploadGrantPayloadSchema,
  downloadGrantPayloadSchema,
]);

type R2GrantPayload = z.infer<typeof grantPayloadSchema>;

function fromBase64Url(encoded: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) return null;
  try {
    const decoded = decodeBase64Url(encoded);
    const bytes = new Uint8Array(new ArrayBuffer(decoded.length));
    bytes.set(decoded);
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function resolveSigningSecret(secret?: string): string {
  const resolved =
    secret ?? getSigningSecret() ?? processEnv.BETTER_AUTH_SECRET;
  if (!resolved) {
    throw new Error("BETTER_AUTH_SECRET is required to sign R2 grants");
  }
  return resolved;
}

function resolveGrantOrigin(explicitOrigin?: string): string {
  const origin =
    explicitOrigin ??
    getExecutionCtx()?.origin ??
    getAppOrigin() ??
    processEnv.APP_ORIGIN ??
    "http://localhost:3000";
  return new URL(origin).origin;
}

function isValidObjectKey(key: string, keyPrefix: string): boolean {
  if (!key || key.startsWith("/") || key.includes("\0")) return false;
  const segments = key.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    return false;
  }
  return key.startsWith(`${keyPrefix}/`);
}

/**
 * Immutable UUID-suffixed keys (images, analysis inputs/staging) are cached
 * immutably; filename-based document keys allow future replacement without
 * pinning stale CDN bytes forever.
 */
export function cacheControlForObjectKey(
  key: string,
  keyPrefix: string,
): string {
  if (key.startsWith(`${keyPrefix}/documents/`)) {
    return "public, max-age=3600";
  }
  return "public, max-age=31536000, immutable";
}

function normalizeMimeType(value: string | null): string | null {
  if (!value) return null;
  const base = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return base.length > 0 ? base : null;
}

async function signGrantPayload(
  payload: R2GrantPayload,
  secret?: string,
): Promise<string> {
  const payloadB64 = encodeBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(resolveSigningSecret(secret));
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(`${GRANT_DOMAIN_PREFIX}${payloadB64}`),
    ),
  );
  return `${payloadB64}.${encodeBase64Url(signature)}`;
}

type VerifyGrantResult<T extends R2GrantPayload> =
  | { ok: true; payload: T }
  | { ok: false; reason: "expired" | "invalid" };

export async function verifyR2Grant<P extends R2GrantPayload["purpose"]>(
  token: string,
  expectedPurpose: P,
  options?: {
    secret?: string;
    keyPrefix?: string;
    nowSeconds?: number;
  },
): Promise<VerifyGrantResult<Extract<R2GrantPayload, { purpose: P }>>> {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) {
    return { ok: false, reason: "invalid" };
  }
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const sigBytes = fromBase64Url(sigB64);
  const payloadBytes = fromBase64Url(payloadB64);
  if (!sigBytes || !payloadBytes) {
    return { ok: false, reason: "invalid" };
  }

  const cryptoKey = await importHmacKey(resolveSigningSecret(options?.secret));
  const valid = await crypto.subtle.verify(
    "HMAC",
    cryptoKey,
    sigBytes,
    encoder.encode(`${GRANT_DOMAIN_PREFIX}${payloadB64}`),
  );
  if (!valid) return { ok: false, reason: "invalid" };

  let decoded: unknown;
  try {
    decoded = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const parsed = grantPayloadSchema.safeParse(decoded);
  if (!parsed.success || parsed.data.purpose !== expectedPurpose) {
    return { ok: false, reason: "invalid" };
  }

  const keyPrefix = options?.keyPrefix ?? processEnv.R2_KEY_PREFIX;
  if (!isValidObjectKey(parsed.data.key, keyPrefix)) {
    return { ok: false, reason: "invalid" };
  }

  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (parsed.data.exp <= nowSeconds) {
    return { ok: false, reason: "expired" };
  }

  // SAFETY: `parsed.data.purpose === expectedPurpose` above narrows the discriminated union to `P`.
  return {
    ok: true,
    payload: parsed.data as Extract<R2GrantPayload, { purpose: P }>,
  };
}

export async function signR2UploadGrant(params: {
  key: string;
  contentType: string;
  expiresIn: number;
  maxBytes?: number;
  origin?: string;
  secret?: string;
  nowSeconds?: number;
}): Promise<string> {
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = nowSeconds + Math.max(1, Math.floor(params.expiresIn));
  const normalizedType = normalizeMimeType(params.contentType);
  if (!normalizedType) {
    throw new Error("A valid contentType is required to sign an upload grant");
  }
  const maxBytes = Math.min(
    params.maxBytes ?? MAX_IMAGE_UPLOAD_BYTES,
    MAX_IMAGE_UPLOAD_BYTES,
  );
  const token = await signGrantPayload(
    {
      v: GRANT_VERSION,
      purpose: "upload",
      key: params.key,
      contentType: normalizedType,
      maxBytes,
      exp,
    },
    params.secret,
  );
  // Carry the capability token in the query string so Worker observability
  // (`redactQueryString: true`) never logs bearer upload tokens. `exp` lets
  // native clients detect expiry locally before renewing; the server always
  // enforces the signed `exp` inside `token`.
  const url = new URL(R2_UPLOAD_GRANT_PATH, resolveGrantOrigin(params.origin));
  url.searchParams.set("token", token);
  url.searchParams.set("exp", String(exp));
  return url.toString();
}

export async function signR2DownloadGrant(params: {
  key: string;
  expiresIn: number;
  origin?: string;
  secret?: string;
  nowSeconds?: number;
}): Promise<string> {
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = nowSeconds + Math.max(1, Math.floor(params.expiresIn));
  const token = await signGrantPayload(
    {
      v: GRANT_VERSION,
      purpose: "download",
      key: params.key,
      exp,
    },
    params.secret,
  );
  const url = new URL(
    R2_DOWNLOAD_GRANT_PATH,
    resolveGrantOrigin(params.origin),
  );
  url.searchParams.set("token", token);
  url.searchParams.set("exp", String(exp));
  return url.toString();
}

function noStoreJson(
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    ...extraHeaders,
  });
  return new Response(JSON.stringify(body), { status, headers });
}

class PayloadTooLargeError extends Error {}

function parseContentLength(header: string | null): number | null | "invalid" {
  if (header === null) return null;
  const digits = header.trim();
  if (!/^\d+$/u.test(digits)) return "invalid";
  const value = Number(digits);
  if (!Number.isSafeInteger(value)) return "invalid";
  return value;
}

type FixedLengthStreamInstance = {
  readonly readable: Parameters<R2Bucket["put"]>[1];
  readonly writable: WritableStream<Uint8Array>;
};
type FixedLengthStreamConstructor = new (
  expectedLength: number,
) => FixedLengthStreamInstance;

function getFixedLengthStreamConstructor():
  | FixedLengthStreamConstructor
  | undefined {
  const candidate: unknown = Reflect.get(globalThis, "FixedLengthStream");
  // SAFETY: workerd exposes `FixedLengthStream` as a global constructor returning `{ readable, writable }`.
  return typeof candidate === "function"
    ? (candidate as FixedLengthStreamConstructor)
    : undefined;
}

type R2GrantEnv = {
  MEDIA_BUCKET: R2Bucket;
  BETTER_AUTH_SECRET: string;
  R2_KEY_PREFIX: string;
};

async function validateR2UploadRequest(
  request: Request,
  env: R2GrantEnv,
  nowSeconds?: number,
) {
  if (request.method === "OPTIONS") {
    return {
      ok: false as const,
      error: new Response(null, {
        status: 204,
        headers: {
          Allow: "PUT, OPTIONS",
          "Cache-Control": "private, no-store",
        },
      }),
    };
  }
  if (request.method !== "PUT") {
    return {
      ok: false as const,
      error: noStoreJson(
        405,
        {
          ok: false,
          error: { code: "METHOD_NOT_ALLOWED", message: "Use PUT to upload" },
        },
        { Allow: "PUT, OPTIONS" },
      ),
    };
  }
  const token = new URL(request.url).searchParams.get("token");
  if (!token) {
    return {
      ok: false as const,
      error: noStoreJson(403, {
        ok: false,
        error: {
          code: "FORBIDDEN",
          reason: "UPLOAD_GRANT_INVALID",
          message: "Missing upload grant token",
        },
      }),
    };
  }
  const verified = await verifyR2Grant(token, "upload", {
    secret: env.BETTER_AUTH_SECRET,
    keyPrefix: env.R2_KEY_PREFIX,
    nowSeconds,
  });
  if (!verified.ok) {
    const expired = verified.reason === "expired";
    return {
      ok: false as const,
      error: noStoreJson(403, {
        ok: false,
        error: {
          code: "FORBIDDEN",
          reason: expired ? "UPLOAD_GRANT_EXPIRED" : "UPLOAD_GRANT_INVALID",
          message: expired ? "Upload grant expired" : "Invalid upload grant",
        },
      }),
    };
  }
  const { payload } = verified;
  const actualType = normalizeMimeType(request.headers.get("content-type"));
  if (!actualType || actualType !== payload.contentType) {
    return {
      ok: false as const,
      error: noStoreJson(400, {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          reason: "CONTENT_TYPE_MISMATCH",
          message: `Expected Content-Type ${payload.contentType}`,
        },
      }),
    };
  }
  const contentLength = parseContentLength(
    request.headers.get("content-length"),
  );
  if (contentLength === "invalid") {
    return {
      ok: false as const,
      error: noStoreJson(400, {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: "Invalid Content-Length header",
        },
      }),
    };
  }
  if (contentLength !== null && contentLength > payload.maxBytes) {
    return {
      ok: false as const,
      error: noStoreJson(413, {
        ok: false,
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: `Upload exceeds ${payload.maxBytes} bytes`,
        },
      }),
    };
  }
  return {
    ok: true as const,
    payload,
    contentLength,
    httpMetadata: {
      contentType: payload.contentType,
      cacheControl: cacheControlForObjectKey(payload.key, env.R2_KEY_PREFIX),
    },
  };
}

async function streamFixedLengthUploadToR2(input: {
  env: R2GrantEnv;
  body: ReadableStream<Uint8Array>;
  key: string;
  maxBytes: number;
  contentLength: number;
  httpMetadata: { contentType: string; cacheControl: string };
  fixedLengthStreamCtor: NonNullable<
    ReturnType<typeof getFixedLengthStreamConstructor>
  >;
}): Promise<{ stored: { httpEtag: string } | null } | { error: Response }> {
  // True streaming into R2 with zero isolate buffering; FixedLengthStream
  // enforces exact byte count against the validated Content-Length header.
  let observedBytes = 0;
  let bodyCompleted = false;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      observedBytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush() {
      bodyCompleted = true;
    },
  });
  const fixed = new input.fixedLengthStreamCtor(input.contentLength);
  const pipePromise = input.body.pipeThrough(counter).pipeTo(fixed.writable);
  const putWithCancel = async () => {
    try {
      return await input.env.MEDIA_BUCKET.put(input.key, fixed.readable, {
        httpMetadata: input.httpMetadata,
      });
    } catch (error) {
      if (fixed.readable instanceof ReadableStream) {
        try {
          await fixed.readable.cancel(error);
        } catch {
          // SILENT: fixed.readable may already be locked or errored by pipeTo.
        }
      }
      throw error;
    }
  };
  const [putResult, pipeResult] = await Promise.allSettled([
    putWithCancel(),
    pipePromise,
  ]);
  if (putResult.status === "fulfilled" && pipeResult.status === "fulfilled") {
    return { stored: putResult.value };
  }
  if (observedBytes > input.maxBytes) {
    return {
      error: noStoreJson(413, {
        ok: false,
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: `Upload exceeds ${input.maxBytes} bytes`,
        },
      }),
    };
  }
  if (
    observedBytes > input.contentLength ||
    (bodyCompleted && observedBytes < input.contentLength)
  ) {
    return {
      error: noStoreJson(400, {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: "Body length did not match Content-Length",
        },
      }),
    };
  }
  if (putResult.status === "rejected") throw putResult.reason;
  throw (pipeResult as PromiseRejectedResult).reason;
}

async function bufferUploadToR2(input: {
  env: R2GrantEnv;
  body: ReadableStream<Uint8Array> | null;
  key: string;
  maxBytes: number;
  contentLength: number | null;
  httpMetadata: { contentType: string; cacheControl: string };
}): Promise<{ stored: { httpEtag: string } | null } | { error: Response }> {
  let bytes: Uint8Array;
  try {
    bytes = await readStreamWithLimit(
      input.body,
      input.maxBytes,
      () =>
        new PayloadTooLargeError(
          `Upload exceeds ${input.maxBytes} byte grant limit`,
        ),
    );
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return {
        error: noStoreJson(413, {
          ok: false,
          error: { code: "PAYLOAD_TOO_LARGE", message: error.message },
        }),
      };
    }
    throw error;
  }
  if (
    input.contentLength !== null &&
    bytes.byteLength !== input.contentLength
  ) {
    return {
      error: noStoreJson(400, {
        ok: false,
        error: {
          code: "BAD_REQUEST",
          message: "Body length did not match Content-Length",
        },
      }),
    };
  }
  const stored = await input.env.MEDIA_BUCKET.put(input.key, bytes, {
    httpMetadata: input.httpMetadata,
  });
  return { stored };
}

/**
 * Handle `PUT /api/uploads?token=...` by streaming bytes directly into R2
 * without waking Neon Postgres.
 */
export async function handleR2UploadRequest(
  request: Request,
  env: R2GrantEnv,
  nowSeconds?: number,
): Promise<Response> {
  const validated = await validateR2UploadRequest(request, env, nowSeconds);
  if (!validated.ok) return validated.error;
  const { payload, contentLength, httpMetadata } = validated;

  const fixedLengthStreamCtor = getFixedLengthStreamConstructor();
  const outcome =
    contentLength && request.body && fixedLengthStreamCtor
      ? await streamFixedLengthUploadToR2({
          env,
          body: request.body,
          key: payload.key,
          maxBytes: payload.maxBytes,
          contentLength,
          httpMetadata,
          fixedLengthStreamCtor,
        })
      : await bufferUploadToR2({
          env,
          body: request.body,
          key: payload.key,
          maxBytes: payload.maxBytes,
          contentLength,
          httpMetadata,
        });
  if ("error" in outcome) return outcome.error;

  const headers = new Headers({
    "Cache-Control": "private, no-store",
  });
  if (outcome.stored?.httpEtag) {
    headers.set("ETag", outcome.stored.httpEtag);
  }
  return new Response(null, { status: 200, headers });
}

/**
 * Handle `GET`/`HEAD /api/media-grants?token=...` for short-lived companion
 * original downloads without waking Neon Postgres.
 */
export async function handleR2DownloadRequest(
  request: Request,
  env: R2GrantEnv,
  nowSeconds?: number,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        Allow: "GET, HEAD, OPTIONS",
        "Cache-Control": "private, no-store",
      },
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return noStoreJson(
      405,
      {
        ok: false,
        error: {
          code: "METHOD_NOT_ALLOWED",
          message: "Use GET or HEAD to download",
        },
      },
      { Allow: "GET, HEAD, OPTIONS" },
    );
  }

  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  if (!token) {
    return noStoreJson(403, {
      ok: false,
      error: {
        code: "FORBIDDEN",
        reason: "DOWNLOAD_GRANT_INVALID",
        message: "Missing download grant token",
      },
    });
  }

  const verified = await verifyR2Grant(token, "download", {
    secret: env.BETTER_AUTH_SECRET,
    keyPrefix: env.R2_KEY_PREFIX,
    nowSeconds,
  });
  if (!verified.ok) {
    return noStoreJson(403, {
      ok: false,
      error: {
        code: "FORBIDDEN",
        reason:
          verified.reason === "expired"
            ? "DOWNLOAD_GRANT_EXPIRED"
            : "DOWNLOAD_GRANT_INVALID",
        message:
          verified.reason === "expired"
            ? "Download grant expired"
            : "Invalid download grant",
      },
    });
  }

  const { key } = verified.payload;
  const object =
    request.method === "HEAD"
      ? await env.MEDIA_BUCKET.head(key)
      : await env.MEDIA_BUCKET.get(key);
  if (!object) {
    return noStoreJson(404, {
      ok: false,
      error: { code: "NOT_FOUND", message: "Object not found" },
    });
  }

  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "Content-Type":
      object.httpMetadata?.contentType ?? "application/octet-stream",
    "Content-Length": String(object.size),
    ETag: object.httpEtag,
  });
  // SAFETY: workerd R2ObjectBody.body is a standard runtime ReadableStream accepted by Response.
  const responseBody: BodyInit | null =
    request.method === "HEAD" || !("body" in object)
      ? null
      : (object.body as ReadableStream<Uint8Array>);
  return new Response(responseBody, { status: 200, headers });
}
