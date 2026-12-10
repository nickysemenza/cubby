import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";

import baseline from "./external-account-migrations/20261210062024_external_account_baseline/migration.sql?raw";

export async function initializeExternalAccount(storage: DurableObjectStorage) {
  await migrate(drizzle(storage, { paramsInErrors: true }), {
    migrations: { "20261210062024_external_account_baseline": baseline },
  });
}
