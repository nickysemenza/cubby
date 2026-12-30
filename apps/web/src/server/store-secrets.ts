/**
 * Secrets Store bindings answer asynchronously, while Cubby reads its secrets
 * as plain `Env` strings. Each entry point resolves them once here.
 */
const fields = {
  AUTH_SECRET: "BETTER_AUTH_SECRET",
  CLOUDFLARE_TOKEN: "AI_GATEWAY_API_KEY",
  GOOGLE_SECRET: "GOOGLE_CLIENT_SECRET",
  APNS_KEY: "APNS_KEY_ID",
  APNS_TEAM: "APNS_TEAM_ID",
  APNS_SIGNING_KEY: "APNS_PRIVATE_KEY",
  MANUAL_RUNNER_TOKEN: "PUBLIC_MANUAL_RUNNER_TOKEN",
  MANUAL_CATALOG_BASE: "PUBLIC_MANUAL_CATALOG_BASE",
  MANUAL_CATALOG_KEY: "PUBLIC_MANUAL_CATALOG_KEY",
} as const;
type StoreBinding = keyof typeof fields;
type StoreValues = Record<(typeof fields)[StoreBinding], string>;

// SAFETY: `fields` is a literal, so its own keys are exactly its key type.
const storeBindings = Object.keys(fields) as StoreBinding[];

let cached: { version: string; values: StoreValues } | undefined;

/**
 * The environment with its Secrets Store values filled in. Local and test
 * Workers have no store bindings and keep their plain values.
 */
export function withStoreSecrets(env: Env): Env | Promise<Env> {
  return storeBindings.every((name) => env[name]) ? resolve(env) : env;
}

async function read(env: Env): Promise<StoreValues> {
  const entries = await Promise.all(
    storeBindings.map(async (name) => [fields[name], await env[name].get()]),
  );
  // SAFETY: every field in the table was read above.
  return Object.fromEntries(entries) as StoreValues;
}

async function resolve(env: Env): Promise<Env> {
  const version = env.CF_VERSION_METADATA.id;
  // Cache values, never the pending read: another request cannot await I/O
  // that this one started.
  const values =
    cached && cached.version === version ? cached.values : await read(env);
  cached = { version, values };
  const resolved: Partial<Env> = { ...env, ...values };
  for (const name of storeBindings) delete resolved[name];
  // SAFETY: only the store bindings are removed; their resolved values
  // replace them, and a resolved environment passes through unchanged.
  return resolved as Env;
}
