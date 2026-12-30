import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";

import baseline from "./external-account-migrations/20261210062024_external_account_baseline/migration.sql?raw";
import lastUpstream429 from "./external-account-migrations/20261230185915_last_upstream_429/migration.sql?raw";

export async function initializeExternalAccount(storage: DurableObjectStorage) {
  migrate(drizzle(storage, { paramsInErrors: true }), {
    migrations: {
      "20261210062024_external_account_baseline": baseline,
      "20261230185915_last_upstream_429": lastUpstream429,
    },
  });
}
