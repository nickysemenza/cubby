import { getAuth } from "~/server/http/auth";
import {
  authenticate,
  isChallenge,
  NATIVE_SESSION_EXCHANGE_AUTH,
} from "~/server/http/authenticate";

type NativeWorkspaceSessionPorts = {
  authenticate?: typeof authenticate;
  getAuth?: typeof getAuth;
};

/** Browser authority comes only from the supplied native credential, never an
 * ambient cookie from a different account. The signed token stays HttpOnly. */
export async function nativeWorkspaceSession(
  request: Request,
  ports: NativeWorkspaceSessionPorts = {},
) {
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  const authenticated = await (ports.authenticate ?? authenticate)(
    request,
    NATIVE_SESSION_EXCHANGE_AUTH,
  );
  // The exchange accepts only a bearer, so a verified principal proves this
  // header carried the token the cookie below stores. Match authenticateHttpSession's
  // case-insensitive bearer parsing and single-decode normalization.
  const rawBearer = /^bearer\s+(\S+)\s*$/iu.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  let bearer: string | undefined;
  if (rawBearer) {
    try {
      bearer = decodeURIComponent(rawBearer);
    } catch {
      // SILENT: malformed percent-encoding fails closed to the 401 response below.
      bearer = undefined;
    }
  }
  if (isChallenge(authenticated) || !bearer || !authenticated.session)
    return new Response("Native session is expired or invalid", {
      status: 401,
      headers,
    });
  const cookie = (await (ports.getAuth ?? getAuth)().$context).authCookies
    .sessionToken;
  const attributes = cookie.attributes;
  // Preserve the configured name/security mode (including local HTTP tests).
  // Clamp cookie lifetime to the verified session's own expiry.
  const expiresAt = authenticated.session.expiresAt?.getTime() ?? Date.now();
  const lifetime = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  headers.append(
    "Set-Cookie",
    [
      `${cookie.name}=${encodeURIComponent(bearer)}`,
      `Path=${attributes.path}`,
      `Max-Age=${lifetime}`,
      "HttpOnly",
      `SameSite=${attributes.sameSite}`,
      ...(attributes.secure ? ["Secure"] : []),
      ...(attributes.domain ? [`Domain=${attributes.domain}`] : []),
    ].join("; "),
  );
  return new Response(null, { status: 204, headers });
}
