import { MCP_RESOURCE, OAUTH_ISSUER, OAUTH_SCOPES } from "~/lib/auth-constants";

/**
 * OAuth discovery documents are public, and MCP clients such as the Inspector
 * fetch them from the browser, so they need permissive CORS.
 */
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
} as const satisfies Readonly<Record<string, string>>;

export function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, { status: response.status, headers });
}

export function preflightHandler() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

/**
 * RFC 9728 protected resource metadata for /api/mcp.
 *
 * Hand-rolled rather than using the plugin's `oauthProviderResourceClient`,
 * which derives everything from `auth.options.baseURL` — deliberately unset
 * here so the rest of better-auth can infer the origin per request. Advertising
 * the same constants the server persists and validates (rather than the request
 * origin) means the `resource` a client asks for is always the configured
 * protected resource.
 */
export function protectedResourceHandler() {
  return withCors(
    Response.json({
      resource: MCP_RESOURCE,
      authorization_servers: [OAUTH_ISSUER],
      scopes_supported: OAUTH_SCOPES,
      bearer_methods_supported: ["header"],
    }),
  );
}
