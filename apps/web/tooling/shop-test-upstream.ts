import { createHash } from "node:crypto";

// The workerd suite reaches only these synthetic Shop endpoints.
export function shopTestUpstream(
  url: string,
  body: string,
  headers: Headers,
): Response {
  const fields = new URLSearchParams(body);
  const tokens = (access: string, refresh: string, expires: number) =>
    Response.json({
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: expires,
    });
  if (url === "https://accounts.shop.app/oauth/revoke")
    return new Response(null, { status: 200 });
  if (url === "https://accounts.shop.app/oauth/device")
    return Response.json({
      device_code: "synthetic-device",
      user_code: "EXAMPLE",
      verification_uri: "https://shop.example/device",
      expires_in: 600,
      interval: 1,
    });
  if (url === "https://accounts.shop.app/oauth/token") {
    if (
      fields.get("grant_type") === "authorization_code" &&
      fields.get("code") ===
        createHash("sha256")
          .update(fields.get("code_verifier") ?? "")
          .digest("base64url")
    )
      return tokens("pkce-access", "synthetic-refresh", 1);
    if (fields.get("device_code") === "synthetic-device")
      return tokens("device-access", "synthetic-refresh", 1);
    if (fields.get("refresh_token") === "synthetic-refresh")
      return tokens("synthetic-current", "rejected-registration", 3600);
    return Response.json({ error: "invalid_client" }, { status: 400 });
  }
  const { id, method, params } = JSON.parse(body);
  const result = (data: object) =>
    Response.json({
      jsonrpc: "2.0",
      id,
      result: { resultType: "complete", ...data },
    });
  if (method === "server/discover")
    return result({
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
      _meta: {
        "io.modelcontextprotocol/serverInfo": {
          name: "example-shop",
          version: "1",
        },
      },
    });
  if (method === "tools/list") return result({ tools: [] });
  if (params.name === "get_product")
    return new Response(null, {
      status: 429,
      headers: { "retry-after": "30" },
    });
  if (
    params.name === "get_account" &&
    ["Bearer pkce-access", "Bearer device-access"].includes(
      headers.get("Authorization") ?? "",
    )
  )
    return result({
      content: [],
      structuredContent: { buyer: { email: "buyer@example.com" } },
    });
  if (headers.get("Authorization") !== "Bearer synthetic-current")
    return new Response(null, { status: 401 });
  return result({
    content: [{ type: "text", text: '{"orders":[],"shipments":[]}' }],
  });
}
