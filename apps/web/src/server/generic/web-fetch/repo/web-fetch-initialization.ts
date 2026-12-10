import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";

import baseline from "./web-fetch-migrations/20261210001340_web_fetch_baseline/migration.sql?raw";

export async function initializeWebFetchEgress(storage: DurableObjectStorage) {
  await migrate(drizzle(storage, { paramsInErrors: true }), {
    migrations: { "20261210001340_web_fetch_baseline": baseline },
  });
}
