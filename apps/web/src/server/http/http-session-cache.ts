import { AsyncLocalStorage } from "node:async_hooks";

import { z } from "zod";

import { memoizeInRequest } from "~/server/http/request-memo";

/** Better Auth owns cookie signatures, expiry, and authoritative session lookup. */
interface HttpSessionResult {
  response: {
    user: { id: string };
    session: { id: string; token: string; expiresAt?: Date };
  } | null;
  headers: Headers;
}

type SessionReadOptions = {
  headers: Headers;
  query?: { disableCookieCache: true; disableRefresh?: true };
  returnHeaders: true;
};

export type HttpSessionReader = (
  options: SessionReadOptions,
) => Promise<HttpSessionResult>;

/**
 * Better Auth names every API failure `APIError`. Its own `isAPIError` lives in
 * the module that builds every auth endpoint, which an MCP request never needs.
 */
const apiFailure = z.object({
  name: z.literal("APIError"),
  status: z.unknown(),
  body: z.object({ code: z.string() }),
});

const FAILED_TO_GET_SESSION = "FAILED_TO_GET_SESSION";
const lookupCauses = new AsyncLocalStorage<{ cause?: unknown }>();

/**
 * Better Auth's `getSession` replaces any adapter failure with an opaque
 * `INTERNAL_SERVER_ERROR` "Failed to get session" and hands the original error
 * only to its logger, which calls this inside the lookup's async scope.
 */
export function recordSessionLookupCause(message: string, args: unknown[]) {
  const slot = lookupCauses.getStore();
  if (slot && message === "INTERNAL_SERVER_ERROR" && slot.cause === undefined)
    slot.cause = args[0];
}

/** A session lookup that could not reach the store; its cause is the store error. */
export class SessionLookupError extends Error {
  override name = "SessionLookupError";
}

/**
 * The session row vanished while Better Auth refreshed it (a concurrent sign-out
 * or revocation): an invalid credential, answered as unauthenticated. Any other
 * failure rethrows with the store error as `cause`, so transient database
 * failures classify like every other read instead of an opaque 500.
 */
async function readSession<Result>(
  read: () => Promise<Result>,
): Promise<Result | { response: null; headers: Headers }> {
  const slot: { cause?: unknown } = {};
  try {
    return await lookupCauses.run(slot, read);
  } catch (error) {
    const failure = apiFailure.safeParse(error).data;
    if (failure?.body.code !== FAILED_TO_GET_SESSION) throw error;
    if (failure.status === "UNAUTHORIZED")
      return { response: null, headers: new Headers() };
    throw new SessionLookupError("Session lookup failed", {
      cause: slot.cause ?? error,
    });
  }
}

/**
 * One session lookup per credential and read mode within an inbound request:
 * the SSR route guard and each in-process operation present the same cookie,
 * and an expired cookie cache would otherwise read the session and user rows
 * once per caller.
 */
export const requestScopedSession =
  <Result>(getSession: (options: SessionReadOptions) => Promise<Result>) =>
  (options: SessionReadOptions) =>
    memoizeInRequest(
      JSON.stringify([
        options.headers.get("authorization"),
        options.headers.get("cookie"),
        options.query ?? null,
      ]),
      () => readSession(() => getSession(options)),
    );

const sessionTokenCookie =
  /^(?:__Secure-)?better-auth\.session_token(?:\.\d+)?$/u;
const sessionCookie =
  /^(?:__Secure-)?better-auth\.session_(?:token|data)(?:\.\d+)?$/u;

/**
 * Whether the request presents any credential Better Auth could resolve to a
 * session: a session token or cookie-cache cookie (secure-prefixed or chunked),
 * or an `Authorization: Bearer` header. Without one, a session read is always
 * `null`, so callers answer it without constructing Better Auth — which seeds
 * its OAuth resource rows on a cold isolate and would wake the database.
 */
export function presentsSessionCredential(headers: Headers): boolean {
  const authorization = headers.get("authorization");
  if (authorization !== null && /^bearer(?:\s|$)/iu.test(authorization))
    return true;
  const cookie = headers.get("cookie");
  if (!cookie) return false;
  return cookie
    .split(";")
    .some((part) => sessionCookie.test(part.split("=", 1)[0]?.trim() ?? ""));
}

/** Explicit bearer credentials must never inherit an ambient browser identity. */
export async function authenticateHttpSession(options: {
  headers: Headers;
  getSession: HttpSessionReader;
  /** Read the stored session, never the cookie cache, and leave its expiry alone. */
  fresh?: boolean;
}): Promise<HttpSessionResult> {
  const getSession = requestScopedSession(options.getSession);
  const fresh = options.fresh
    ? { disableCookieCache: true as const, disableRefresh: true as const }
    : undefined;
  const headers = new Headers(options.headers);
  const authorization = headers.get("authorization");
  let bearerToken: string | undefined;
  if (authorization !== null && /^bearer(?:\s|$)/iu.test(authorization)) {
    const match = /^bearer\s+(\S+)\s*$/iu.exec(authorization);
    if (!match?.[1]) return { response: null, headers: new Headers() };
    let signedToken: string;
    try {
      signedToken = decodeURIComponent(match[1]);
    } catch {
      return { response: null, headers: new Headers() };
    }
    const separator = signedToken.indexOf(".");
    if (separator <= 0 || separator === signedToken.length - 1) {
      return { response: null, headers: new Headers() };
    }
    // This extracts identity only. The Better Auth bearer plugin verifies the signature.
    bearerToken = signedToken.slice(0, separator);
    headers.set("authorization", `Bearer ${signedToken}`);
    const cookies = (headers.get("cookie") ?? "")
      .split(";")
      .filter(
        (cookie) =>
          !sessionTokenCookie.test(cookie.split("=", 1)[0]?.trim() ?? ""),
      )
      .map((cookie) => cookie.trim())
      .filter(Boolean);
    if (cookies.length) headers.set("cookie", cookies.join("; "));
    else headers.delete("cookie");
  }

  let result = await getSession(
    fresh
      ? { headers, query: fresh, returnHeaders: true }
      : { headers, returnHeaders: true },
  );
  if (
    bearerToken &&
    result.response &&
    result.response.session.token !== bearerToken
  ) {
    // The installed Better Auth version validates the cache signature but does
    // not bind its cached session to the bearer token injected by the plugin.
    result = await getSession({
      headers,
      query: fresh ?? { disableCookieCache: true },
      returnHeaders: true,
    });
    if (result.response && result.response.session.token !== bearerToken) {
      return { response: null, headers: new Headers() };
    }
  }
  return result;
}
