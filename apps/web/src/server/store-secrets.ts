/**
 * Secrets Store bindings answer asynchronously, while Cubby reads its secrets
 * as plain `Env` strings. Each entry point resolves them once here.
 */
let cached: { version: string; auth: string; ai: string } | undefined;

/**
 * The environment with its Secrets Store values filled in. Local and test
 * Workers have no store bindings and keep their plain values.
 */
export function withStoreSecrets(env: Env): Env | Promise<Env> {
  return env.AUTH_SECRET && env.AI_GATEWAY_TOKEN ? resolve(env) : env;
}

async function read(env: Env) {
  const [auth, ai] = await Promise.all([
    env.AUTH_SECRET.get(),
    env.AI_GATEWAY_TOKEN.get(),
  ]);
  return { version: env.CF_VERSION_METADATA.id, auth, ai };
}

async function resolve(env: Env): Promise<Env> {
  const version = env.CF_VERSION_METADATA.id;
  // Cache values, never the pending read: another request cannot await I/O
  // that this one started.
  const values =
    cached && cached.version === version ? cached : await read(env);
  cached = values;
  const { AUTH_SECRET: _auth, AI_GATEWAY_TOKEN: _ai, ...rest } = env;
  // SAFETY: only the two store bindings are removed; their resolved values
  // replace them, and a resolved environment passes through unchanged.
  return {
    ...rest,
    BETTER_AUTH_SECRET: values.auth,
    BETTER_AUTH_LEGACY_SECRET: env.BETTER_AUTH_SECRET,
    AI_GATEWAY_API_KEY: values.ai,
  } as Env;
}
