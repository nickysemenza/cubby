import { z } from "zod";
/** Synthetic account confined to the guarded local development database. */
export const DEV_USER_EMAIL = "dev@cubby.localhost";
export const DEV_USER_PASSWORD = "cubby-dev-local-only";
export const DEV_USER_NAME = "Alex Morgan";
export const LOCAL_FIXTURE_VERSION = 5;

// This guard also runs in workerd; keep it free of Node-only profile tooling.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);
const DEV_DB_NAME = /^cubby_dev(?:_[a-z0-9_]+)?$/u;
/** Restrict Worker fixtures to the local development port range and namespace. */
export function assertDevDatabaseUrl(databaseUrl: string | undefined): URL {
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set. Start `pnpm dev` first.");
  }
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error(`DATABASE_URL is not a valid URL: ${databaseUrl}`);
  }
  const database = url.pathname.replace(/^\//, "");
  if (
    url.protocol !== "postgresql:" ||
    !LOOPBACK_HOSTS.has(url.hostname) ||
    Number(url.port) < 16000 ||
    Number(url.port) >= 32000 ||
    url.username !== "postgres" ||
    url.password !== "password" ||
    !DEV_DB_NAME.test(database) ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "Refusing DATABASE_URL: expected the exact local dev PostgreSQL " +
        `connection (postgres@loopback port 16000–31999, database cubby_dev[_<name>]).`,
    );
  }
  return url;
}

export const devSessionSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string(),
  profile: z.enum(["offline", "integrations"]),
  mode: z.enum(["development", "preview"]).default("development"),
  origin: z.string().url(),
  database: z.string(),
  stateDir: z.string(),
  supervisorPid: z.number().int().positive(),
  supervisorIdentity: z.string(),
  runtimePid: z.number().int().positive().optional(),
  runtimeIdentity: z.string().optional(),
  startedAt: z.string(),
  readiness: z.enum(["starting", "ready", "stopped", "failed"]),
  explorerURL: z.string().url(),
  inspectorURL: z.string().url(),
  phases: z.record(z.string(), z.number()),
});
export type DevSession = z.infer<typeof devSessionSchema>;
