import { createLogger } from "~/server/observability/log";

const log = createLogger("store-secrets");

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
// One feature uses these, so failing to read them must not stop the Worker.
const optionalFields = {
  MANUAL_RUNNER_TOKEN: "PUBLIC_MANUAL_RUNNER_TOKEN",
  MANUAL_CATALOG_BASE: "PUBLIC_MANUAL_CATALOG_BASE",
  MANUAL_CATALOG_KEY: "PUBLIC_MANUAL_CATALOG_KEY",
} as const;
type StoreBinding = keyof typeof fields;
type OptionalBinding = keyof typeof optionalFields;
type StoreValues = Record<(typeof fields)[StoreBinding], string> &
  Partial<Record<(typeof optionalFields)[OptionalBinding], string>>;

// SAFETY: `fields` is a literal, so its own keys are exactly its key type.
const storeBindings = Object.keys(fields) as StoreBinding[];
// SAFETY: as above, for `optionalFields`.
const optionalBindings = Object.keys(optionalFields) as OptionalBinding[];

let cached: { version: string; values: StoreValues } | undefined;

/**
 * The environment with its Secrets Store values filled in. Local and test
 * Workers have no store bindings and keep their plain values.
 */
export function withStoreSecrets(env: Env): Env | Promise<Env> {
  return storeBindings.every((name) => env[name]) ? resolve(env) : env;
}

async function read(env: Env) {
  let complete = true;
  const [entries, optionalEntries] = await Promise.all([
    Promise.all(
      storeBindings.map(async (name) => [fields[name], await env[name].get()]),
    ),
    Promise.all(
      optionalBindings.map(async (name) => {
        try {
          return [optionalFields[name], await env[name].get()];
        } catch (error) {
          complete = false;
          log.warn("optional secret unavailable", { name, error });
          return [optionalFields[name], undefined];
        }
      }),
    ),
  ]);
  return {
    complete,
    // SAFETY: every required field was read above; optional ones may be absent.
    values: Object.fromEntries([...entries, ...optionalEntries]) as StoreValues,
  };
}

async function resolve(env: Env): Promise<Env> {
  const version = env.CF_VERSION_METADATA.id;
  // Cache values, never the pending read: another request cannot await I/O
  // that this one started.
  let values = cached?.version === version ? cached?.values : undefined;
  if (!values) {
    const result = await read(env);
    values = result.values;
    // Read again next time when an optional secret failed.
    if (result.complete) cached = { version, values };
  }
  const resolved: Partial<Env> = { ...env, ...values };
  for (const name of [...storeBindings, ...optionalBindings])
    delete resolved[name];
  // SAFETY: only the store bindings are removed; their resolved values
  // replace them, and a resolved environment passes through unchanged.
  return resolved as Env;
}
