import {
  databaseIdentifier,
  databaseUrl,
  withPostgresClient,
} from "./schema-template";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrateDatabase } from "./db-migrate";
import { refreshSearchTags } from "./search-tags-refresh";
import { assertDevDatabaseUrl } from "../dev/state";
import type { DevProfile } from "../dev-services/dev-profile";

// Called only after our own PostgreSQL has bound this checkout's port.
export async function migrateDev(adminUrl: string, profile: DevProfile) {
  const target = assertDevDatabaseUrl(profile.databaseUrl);
  if (
    target.port !== new URL(adminUrl).port ||
    target.pathname !== `/${profile.name}`
  )
    throw new Error("Database does not match this checkout");
  await migrateLocal(adminUrl, profile.name);
}

// Both databases live inside the caller's private cluster. Dev reopens its
// data directory, while each simulator run starts with a fresh one.
export async function migrateLocal(adminUrl: string, name: string) {
  const target = databaseUrl(adminUrl, name);
  await withPostgresClient(adminUrl, async (admin) => {
    const result = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name],
    );
    if (!result.rowCount)
      await admin.query(`CREATE DATABASE ${databaseIdentifier(name)}`);
  });
  await withPostgresClient(target, async (client) => {
    await client.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db);
    await refreshSearchTags(db);
  });
}
