import type { DurableObjectStorage } from "@cloudflare/workers-types";

import { getDatabaseFreshnessNamespace } from "~/server/cf-env";
import type {
  CachedDoorbellSession,
  DoorbellSessionEntry,
} from "~/server/db/freshness/rpc";
import { createLogger } from "~/server/observability/log";

/**
 * Doorbell subscribers reconnect every few minutes, and a socket upgrade
 * carries no Better Auth session-data cookie, so each reconnect would read the
 * session from PostgreSQL. A signed session token Better Auth verified from
 * storage admits doorbell upgrades for this long, capped at the session's
 * expiry. It stays under Better Auth's one-day `updateAge`, so a later miss
 * still slides the session. Deleting the session or its user forgets it at
 * once through Better Auth's database hooks.
 *
 * Doorbell upgrades and dedicated quiet-hours household pulse reads use this
 * cache. Other operations keep Better Auth's own cookie cache.
 */
const DOORBELL_SESSION_CACHE_MS = 12 * 60 * 60_000;
export const CAPTURE_DOORBELL_TICKET_TTL_MS = 30_000;
const CAPTURE_TICKET_HASH_PREFIX = "capture-ticket:";

const log = createLogger("doorbell-session-cache");

const sessionDataCookie =
  /^(?:__Secure-)?better-auth\.session_data(?:\.\d+)?$/u;
const sessionTokenCookie =
  /^(?:__Secure-)?better-auth\.session_token(?:\.\d+)?$/u;
const tokenHashPattern = /^(?:capture-ticket:)?[0-9a-f]{64}$/u;

export const isCaptureDoorbellTicketHash = (tokenHash: string): boolean =>
  tokenHash.startsWith(CAPTURE_TICKET_HASH_PREFIX);

/**
 * The signed session token a doorbell upgrade presents, by the same
 * precedence `authenticate` reads credentials: an API key is never cached, a
 * bearer token wins over cookies, and a session-data cookie leaves the
 * request to Better Auth's cookie cache. The pulse may ignore session-data
 * cookies because it primes entries only after verifying the stored session.
 */
export function presentedSessionToken(
  headers: Headers,
  options?: { ignoreSessionData: true },
): { credential: "bearer" | "cookie"; token: string } | null {
  if (headers.has("x-api-key")) return null;
  const cookies = (headers.get("cookie") ?? "")
    .split(";")
    .map((cookie) => cookie.trim())
    .filter(Boolean)
    .map((cookie) => {
      const separator = cookie.indexOf("=");
      return separator < 0
        ? { name: cookie, value: "" }
        : {
            name: cookie.slice(0, separator).trim(),
            value: cookie.slice(separator + 1).trim(),
          };
    });
  if (
    !options?.ignoreSessionData &&
    cookies.some(({ name }) => sessionDataCookie.test(name))
  )
    return null;
  const authorization = headers.get("authorization");
  let credential: "bearer" | "cookie";
  let value: string | undefined;
  if (authorization !== null && /^bearer(?:\s|$)/iu.test(authorization)) {
    credential = "bearer";
    value = /^bearer\s+(\S+)\s*$/iu.exec(authorization)?.[1];
  } else {
    credential = "cookie";
    const tokens = cookies.filter(({ name }) => sessionTokenCookie.test(name));
    // Better Auth chooses among several; leave that choice to it.
    value = tokens.length === 1 ? tokens[0]?.value : undefined;
  }
  if (!value) return null;
  try {
    return { credential, token: decodeURIComponent(value) };
  } catch {
    return null;
  }
}

export async function sessionTokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Distinct hash namespace so Capture tickets never collide with cached session tokens. */
export async function captureDoorbellTicketHash(
  ticket: string,
): Promise<string> {
  return (
    CAPTURE_TICKET_HASH_PREFIX +
    (await sessionTokenHash(`${CAPTURE_TICKET_HASH_PREFIX}${ticket}`))
  );
}

const freshness = () =>
  getDatabaseFreshnessNamespace()?.getByName("household", {
    locationHint: "wnam",
  });

/** A failed lookup is a miss: the upgrade authenticates through Better Auth. */
export async function readDoorbellSession(
  tokenHash: string,
): Promise<CachedDoorbellSession | null> {
  try {
    return (await freshness()?.getCachedDoorbellSession(tokenHash)) ?? null;
  } catch (error) {
    log.warn("doorbell session lookup failed", { error });
    return null;
  }
}

export async function rememberDoorbellSession(
  entry: Omit<DoorbellSessionEntry, "cachedUntilMs">,
): Promise<void> {
  try {
    await freshness()?.putCachedDoorbellSession({
      ...entry,
      cachedUntilMs: Date.now() + DOORBELL_SESSION_CACHE_MS,
    });
  } catch (error) {
    log.warn("doorbell session cache write failed", { error });
  }
}

export async function rememberCaptureDoorbellTicket(entry: {
  ticket: string;
  userId: string;
  sessionId: string;
  expiresAtMs: number | null;
}): Promise<boolean> {
  try {
    const target = freshness();
    if (!target) return false;
    await target.putCachedDoorbellSession({
      tokenHash: await captureDoorbellTicketHash(entry.ticket),
      userId: entry.userId,
      sessionId: entry.sessionId,
      expiresAtMs: entry.expiresAtMs,
      cachedUntilMs: Date.now() + CAPTURE_DOORBELL_TICKET_TTL_MS,
    });
    return true;
  } catch (error) {
    log.warn("capture doorbell ticket write failed", { error });
    return false;
  }
}

export async function consumeCaptureDoorbellTicket(
  ticket: string,
): Promise<CachedDoorbellSession | null> {
  return readDoorbellSession(await captureDoorbellTicketHash(ticket));
}

/** Better Auth's delete hooks call this; an auth mutation never fails on it. */
export async function forgetDoorbellSessions(filter: {
  sessionId?: string;
  userId?: string;
}): Promise<void> {
  try {
    await freshness()?.invalidateDoorbellSessions(filter);
  } catch (error) {
    log.error("doorbell session revocation failed", { error });
  }
}

// Durable Object half: `DatabaseFreshnessDurableObject` delegates here.

const SESSION_PREFIX = "doorbell-session:";
const REVOKED_PREFIX = "doorbell-revoked:";
/**
 * A revoked session or user refuses new entries this long, which outlasts any
 * authentication that read the session before it was deleted.
 */
const REVOCATION_RETENTION_MS = 5 * 60_000;

type StoredSession = CachedDoorbellSession & { cachedUntilMs: number };
type Storage = Pick<DurableObjectStorage, "transaction">;

const sessionKey = (tokenHash: string) => SESSION_PREFIX + tokenHash;
const revokedKeys = (filter: { sessionId?: string; userId?: string }) => [
  ...(filter.sessionId ? [`${REVOKED_PREFIX}session:${filter.sessionId}`] : []),
  ...(filter.userId ? [`${REVOKED_PREFIX}user:${filter.userId}`] : []),
];

const live = (session: StoredSession, now: number) =>
  session.cachedUntilMs > now &&
  (session.expiresAtMs === null || session.expiresAtMs > now);

export async function getCachedDoorbellSessionIn(
  storage: Storage,
  tokenHash: string,
  now: number,
): Promise<CachedDoorbellSession | null> {
  if (!tokenHashPattern.test(tokenHash)) return null;
  return storage.transaction(async (txn) => {
    const stored = await txn.get<StoredSession>(sessionKey(tokenHash));
    if (!stored) return null;
    if (!live(stored, now)) {
      await txn.delete(sessionKey(tokenHash));
      return null;
    }
    if (isCaptureDoorbellTicketHash(tokenHash))
      await txn.delete(sessionKey(tokenHash));
    return {
      userId: stored.userId,
      sessionId: stored.sessionId,
      expiresAtMs: stored.expiresAtMs,
    };
  });
}

export async function putCachedDoorbellSessionIn(
  storage: Storage,
  entry: DoorbellSessionEntry,
  now: number,
): Promise<void> {
  if (!tokenHashPattern.test(entry.tokenHash)) return;
  const maxTtlMs = isCaptureDoorbellTicketHash(entry.tokenHash)
    ? CAPTURE_DOORBELL_TICKET_TTL_MS
    : DOORBELL_SESSION_CACHE_MS;
  const session: StoredSession = {
    userId: entry.userId,
    sessionId: entry.sessionId,
    expiresAtMs: entry.expiresAtMs,
    cachedUntilMs: Math.min(
      entry.cachedUntilMs,
      now + maxTtlMs,
      entry.expiresAtMs ?? Number.POSITIVE_INFINITY,
    ),
  };
  await storage.transaction(async (txn) => {
    const revoked = await txn.get<number>(revokedKeys(entry));
    const sessions = await txn.list<StoredSession>({ prefix: SESSION_PREFIX });
    const tombstones = await txn.list<number>({ prefix: REVOKED_PREFIX });
    const expired = [
      ...[...sessions].filter(([, stored]) => !live(stored, now)),
      ...[...tombstones].filter(
        ([, revokedAt]) => revokedAt + REVOCATION_RETENTION_MS <= now,
      ),
    ].map(([key]) => key);
    for (let offset = 0; offset < expired.length; offset += 128)
      await txn.delete(expired.slice(offset, offset + 128));
    if (
      [...revoked.values()].some(
        (revokedAt) => revokedAt + REVOCATION_RETENTION_MS > now,
      ) ||
      !live(session, now)
    )
      return;
    await txn.put(sessionKey(entry.tokenHash), session);
  });
}

export async function invalidateDoorbellSessionsIn(
  storage: Storage,
  filter: { sessionId?: string; userId?: string },
  now: number,
): Promise<void> {
  const keys = revokedKeys(filter);
  if (!keys.length) return;
  await storage.transaction(async (txn) => {
    const sessions = await txn.list<StoredSession>({ prefix: SESSION_PREFIX });
    const removed = [...sessions]
      .filter(
        ([, stored]) =>
          stored.sessionId === filter.sessionId ||
          stored.userId === filter.userId,
      )
      .map(([key]) => key);
    for (let offset = 0; offset < removed.length; offset += 128)
      await txn.delete(removed.slice(offset, offset + 128));
    await txn.put(Object.fromEntries(keys.map((key) => [key, now])));
  });
}
