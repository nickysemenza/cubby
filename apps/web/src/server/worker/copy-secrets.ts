import { isNull } from "drizzle-orm";

import { drizzle, withInvocationDb } from "~/server/db";
import { jwks } from "~/server/db/auth.schema";

const STORE_URL =
  "https://api.cloudflare.com/client/v4/accounts/9f10f078d35d86c78dedece2300a6b88/secrets_store/stores/8cda2c64bc934e8089ef63b295c9a945/secrets";

export const COPY_SECRETS_PATH = "/__internal/copy-secrets";

/**
 * Temporary: copies this Worker's own secrets into the account's Secrets
 * Store, because Cloudflare never returns a stored Worker secret. The caller's
 * token must be able to write to that store, so nobody without account access
 * can use this. Values go only to Cloudflare; the answer holds statuses.
 *
 * Once the store accepts them, this expires the OAuth signing key, which the
 * previous auth secret encrypted. Better Auth then makes one it can read.
 */
export async function copyWorkerSecrets(request: Request, env: Env) {
  const authorization = request.headers.get("authorization");
  if (request.method !== "POST" || !authorization)
    return new Response("Not found", { status: 404 });
  // SAFETY: these Worker secrets exist at runtime but are not declared bindings.
  const source = env as Env & Record<string, unknown>;
  const results: Record<string, number | "missing"> = {};
  for (const [from, name] of [
    ["GOOGLE_CLIENT_SECRET", "cubby_google_client_secret"],
    ["APNS_KEY_ID", "cubby_apns_key_id"],
    ["APNS_TEAM_ID", "cubby_apns_team_id"],
    ["APNS_PRIVATE_KEY", "cubby_apns_private_key"],
  ] as const) {
    const value = source[from];
    if (typeof value !== "string" || !value) {
      results[name] = "missing";
      continue;
    }
    const response = await fetch(STORE_URL, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify([
        {
          name,
          value,
          scopes: ["workers"],
          comment: `Copied from the cubby Worker secret ${from}`,
        },
      ]),
    });
    results[name] = response.status;
  }
  if (
    Object.values(results).some(
      (status) => status === "missing" || status >= 300,
    )
  )
    return Response.json({ results, signingKeys: "unchanged" });
  await withInvocationDb(env.HYPERDRIVE.connectionString, () =>
    drizzle
      .update(jwks)
      .set({ expiresAt: new Date() })
      .where(isNull(jwks.expiresAt)),
  );
  return Response.json(
    { results, signingKeys: "expired" },
    { headers: { "cache-control": "no-store" } },
  );
}
