import { createHmac, timingSafeEqual } from "node:crypto";

const BEARER = /^bearer\s+/iu;
const AUTH_COOKIE = /^(?:__Secure-)?better-auth\./u;

const sign = (secret: string, value: string) =>
  createHmac("sha256", secret).update(value).digest();

/** Re-signs `value.signature` when the retired secret signed it; null otherwise. */
function resign(signed: string, legacy: string, current: string) {
  let decoded: string;
  try {
    decoded = decodeURIComponent(signed);
  } catch {
    return null;
  }
  const dot = decoded.lastIndexOf(".");
  if (dot < 1) return null;
  const value = decoded.slice(0, dot);
  // Buffer reads both the standard and URL-safe alphabets.
  const signature = Buffer.from(decoded.slice(dot + 1), "base64");
  const expected = sign(legacy, value);
  if (
    signature.length !== expected.length ||
    !timingSafeEqual(signature, expected)
  )
    return null;
  return encodeURIComponent(
    `${value}.${sign(current, value).toString("base64")}`,
  );
}

/**
 * Better Auth can decrypt with a retired secret but verifies session
 * signatures only with the current one, so rotating it would sign everyone
 * out. This accepts a session the retired secret signed. Better Auth issues a
 * freshly signed one at its daily refresh, and sessions last seven days, so
 * this and `BETTER_AUTH_LEGACY_SECRET` can go once those have passed.
 */
export function adoptLegacySession(request: Request, env: Env): Request {
  const legacy = env.BETTER_AUTH_LEGACY_SECRET;
  const current = env.BETTER_AUTH_SECRET;
  if (!legacy || legacy === current) return request;

  const changes = new Map<string, string>();
  const authorization = request.headers.get("authorization");
  if (authorization && BEARER.test(authorization)) {
    const token = resign(
      authorization.replace(BEARER, "").trim(),
      legacy,
      current,
    );
    if (token) changes.set("authorization", `Bearer ${token}`);
  }
  const cookie = request.headers.get("cookie");
  if (cookie) {
    const next = cookie
      .split(";")
      .map((part) => {
        const pair = part.trim();
        const equals = pair.indexOf("=");
        const name = pair.slice(0, equals);
        if (equals < 1 || !AUTH_COOKIE.test(name)) return pair;
        const value = resign(pair.slice(equals + 1), legacy, current);
        return value ? `${name}=${value}` : pair;
      })
      .join("; ");
    if (next !== cookie) changes.set("cookie", next);
  }
  if (changes.size === 0) return request;
  const headers = new Headers(request.headers);
  for (const [name, value] of changes) headers.set(name, value);
  return new Request(request, { headers });
}
