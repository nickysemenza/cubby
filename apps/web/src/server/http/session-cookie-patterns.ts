/** Cookie-name patterns for Better Auth session cookies (kept free of `better-auth` runtime imports for Worker entry closures). */
export const sessionDataCookie =
  /^(?:__Secure-)?better-auth\.session_data(?:\.\d+)?$/u;

export const sessionTokenCookie =
  /^(?:__Secure-)?better-auth\.session_token(?:\.\d+)?$/u;
