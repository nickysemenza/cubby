import type { SessionSeed } from "~/lib/session-seed";
import { getAuth } from "~/server/http/auth";
import {
  presentsSessionCredential,
  requestScopedSession,
} from "~/server/http/http-session-cache";

const guardSession = requestScopedSession((options) =>
  getAuth().api.getSession(options),
);

/**
 * SSR authentication: the identity the route guard checks, and the session
 * payload the client's `/get-session` would return, minus the bearer token.
 * A request without a session cookie or bearer header answers `null` before
 * Better Auth is built, so anonymous page loads never reach the database.
 */
export async function readGuardSession(
  headers: Headers,
): Promise<{ userId: string; seed: SessionSeed } | null> {
  if (!presentsSessionCredential(headers)) return null;
  const { response } = await guardSession({ headers, returnHeaders: true });
  if (!response?.user) return null;
  const { token: _token, ...session } = response.session;
  return {
    userId: response.user.id,
    seed: JSON.stringify({ session, user: response.user }),
  };
}
