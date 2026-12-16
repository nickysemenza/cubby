import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";

import type { UserId } from "@cubby/schemas/identifiers";

import { HYPERDRIVE_CACHE_POLICY } from "~/lib/hyperdrive-cache-policy";
import { MEMBER_WRITE_COOKIE } from "~/lib/read-consistency";
import type { MemberReadMarker } from "~/server/db/read-consistency";
import {
  getAuthConfiguration,
  getAuthSecret,
} from "~/server/lib/auth-configuration";
import { createLogger } from "~/server/observability/log";

export type FreshnessMember = { userId: UserId; sessionId: string | null };
type MarkerPayload = {
  purpose: "cubby-last-write";
  userId: string;
  sessionId: string | null;
  lastWriteAt: number;
};

const BASE64URL_PART = /^[A-Za-z0-9_-]+$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isMarkerPayload(value: unknown): value is MarkerPayload {
  if (!isRecord(value)) return false;
  return (
    value.purpose === "cubby-last-write" &&
    typeof value.userId === "string" &&
    (value.sessionId === null || typeof value.sessionId === "string") &&
    typeof value.lastWriteAt === "number" &&
    Number.isInteger(value.lastWriteAt) &&
    value.lastWriteAt >= 0
  );
}

function readCookieValues(header: string, name: string): string[] {
  const values: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    let raw = part.slice(eq + 1).trim();
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      raw = raw.slice(1, -1);
    }
    if (!raw.includes("%")) {
      values.push(raw);
      continue;
    }
    try {
      values.push(decodeURIComponent(raw));
    } catch {
      // SILENT: malformed percent-encoding falls back to raw cookie value.
      values.push(raw);
    }
  }
  return values;
}

function signHs256Jwt(
  payload: MarkerPayload,
  secret: string,
  expiresInSeconds: number,
): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString(
    "base64url",
  );
  const body = Buffer.from(
    JSON.stringify({
      ...payload,
      iat: nowSeconds,
      exp: nowSeconds + expiresInSeconds,
    }),
  ).toString("base64url");
  const signingInput = `${header}.${body}`;
  const signature = createHmac("sha256", secret)
    .update(signingInput)
    .digest("base64url");
  return `${signingInput}.${signature}`;
}

function verifyHs256Jwt(token: string, secret: string): unknown {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (
    !encodedHeader ||
    !encodedPayload ||
    !encodedSignature ||
    !BASE64URL_PART.test(encodedHeader) ||
    !BASE64URL_PART.test(encodedPayload) ||
    !BASE64URL_PART.test(encodedSignature)
  )
    return null;

  const header: unknown = JSON.parse(
    Buffer.from(encodedHeader, "base64url").toString("utf8"),
  );
  if (!isRecord(header) || header.alg !== "HS256") return null;

  const expected = createHmac("sha256", secret)
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest();
  const actual = Buffer.from(encodedSignature, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    return null;

  const payload: unknown = JSON.parse(
    Buffer.from(encodedPayload, "base64url").toString("utf8"),
  );
  if (!isRecord(payload)) return null;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || nowSeconds >= payload.exp) return null;
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== "number" || nowSeconds < payload.nbf)
  )
    return null;
  return payload;
}

const log = createLogger("member-freshness");
const scope = new AsyncLocalStorage<{
  member?: FreshnessMember;
  origin?: string;
  lastWriteAt?: number;
}>();

const markerCookie = () => {
  const configuration = getAuthConfiguration();
  return {
    name: MEMBER_WRITE_COOKIE,
    attributes: {
      secure:
        configuration.NODE_ENV === "production" &&
        configuration.INSECURE_AUTH_COOKIES !== "true",
      maxAge: HYPERDRIVE_CACHE_POLICY.freshReadSeconds,
    },
  };
};

/** No invocation-wide state escapes into queue/cron/DO notifications. */
export const withMemberFreshness = <T>(run: () => Promise<T>): Promise<T> =>
  scope.run({}, run);

/** Queue, cron and Durable Object invocations run outside any HTTP request. */
export const inHttpRequest = (): boolean => scope.getStore() !== undefined;

export const requestMutationOrigin = () => scope.getStore()?.origin;

export function registerFreshnessMember(
  member: FreshnessMember,
  origin?: string,
): void {
  const current = scope.getStore();
  if (current) {
    current.member = member;
    current.origin = origin;
  }
}

/** Conservative after attempted writes too: a failed response can follow a commit. */
export async function recordDatabaseWrite(_source: string): Promise<void> {
  const current = scope.getStore();
  if (current?.member) current.lastWriteAt = Date.now();
}

export async function readMemberMarker(
  headers: Headers,
  member: FreshnessMember,
): Promise<MemberReadMarker> {
  const current = scope.getStore();
  if (
    current?.lastWriteAt !== undefined &&
    current.member?.userId === member.userId &&
    current.member.sessionId === member.sessionId
  )
    return { kind: "valid", lastWriteAt: current.lastWriteAt };
  const headerToken = headers.get("x-cubby-read-marker");
  const candidates =
    headerToken !== null
      ? [headerToken]
      : readCookieValues(headers.get("cookie") ?? "", MEMBER_WRITE_COOKIE);
  if (candidates.length === 0) return { kind: "absent" };
  // Check duplicates from last to first to match Better Auth's last-valid-cookie semantics.
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const token = candidates[index]!;
    try {
      if (token.length > 2048) continue;
      const payload = verifyHs256Jwt(token, getAuthSecret());
      if (
        !isMarkerPayload(payload) ||
        payload.userId !== member.userId ||
        payload.sessionId !== member.sessionId ||
        payload.lastWriteAt > Date.now()
      )
        continue;
      return { kind: "valid", lastWriteAt: payload.lastWriteAt };
    } catch {
      // SILENT: An invalid or expired marker never grants cache eligibility to an API caller.
    }
  }
  return { kind: "invalid" };
}

/** Also carried in stream envelopes, whose headers precede later commits. */
export async function memberWriteCookie(): Promise<string | undefined> {
  const current = scope.getStore();
  if (!current?.member || current.lastWriteAt === undefined) return undefined;
  try {
    const token = signHs256Jwt(
      {
        purpose: "cubby-last-write",
        ...current.member,
        lastWriteAt: current.lastWriteAt,
      },
      getAuthSecret(),
      HYPERDRIVE_CACHE_POLICY.markerValiditySeconds,
    );
    const cookie = markerCookie();
    return `${cookie.name}=${token}; Path=/; Max-Age=${cookie.attributes.maxAge}; SameSite=Lax${cookie.attributes.secure ? "; Secure" : ""}`;
  } catch (error) {
    // Marker delivery cannot turn an accepted write into a failed save.
    log.warn("Could not sign member write marker", { error });
    return undefined;
  }
}
