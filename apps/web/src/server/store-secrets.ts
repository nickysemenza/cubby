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
} as const;
type StoreBinding = keyof typeof fields;
type StoreSecretValues = Partial<Record<StoreBinding, string>>;

// SAFETY: `fields` is a literal, so its own keys are exactly its key type.
const storeBindings = Object.keys(fields) as StoreBinding[];

let cached: { version: string; values: StoreSecretValues } | undefined;

/**
 * The environment with its Secrets Store values filled in. Local and test
 * Workers have no store bindings and keep their plain values.
 */
export function withStoreSecrets(env: Env): Env | Promise<Env> {
  const present = storeBindings.filter((name) => env[name]);
  return present.length > 0 ? resolve(env, present) : env;
}

async function read(
  env: Env,
  bindings: readonly StoreBinding[],
): Promise<StoreSecretValues> {
  const entries = await Promise.all(
    bindings.map(async (name) => [name, await env[name].get()] as const),
  );
  return Object.fromEntries(entries) as StoreSecretValues;
}

async function resolve(
  env: Env,
  present: readonly StoreBinding[],
): Promise<Env> {
  const version = env.CF_VERSION_METADATA?.id ?? "";
  // Cache values, never the pending read: another request cannot await I/O
  // that this one started.
  const baseValues = cached && cached.version === version ? cached.values : {};
  const missing = present.filter((name) => baseValues[name] === undefined);
  const values =
    missing.length > 0
      ? { ...baseValues, ...(await read(env, missing)) }
      : baseValues;
  cached = { version, values };
  const resolved: Partial<Env> = { ...env };
  for (const name of present) {
    const value = values[name];
    if (value !== undefined) {
      resolved[fields[name]] = value;
    }
    delete resolved[name];
  }
  // SAFETY: only the present store bindings are removed and replaced by their
  // resolved string values; other bindings pass through unchanged.
  return resolved as Env;
}
