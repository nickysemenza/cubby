import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";

import baseline from "./migrations/20261205000000_baseline/migration.sql?raw";
import waiterHost from "./migrations/20261205000001_waiter_host/migration.sql?raw";
import dropWaiterHost from "./migrations/20261206000000_drop_waiter_host/migration.sql?raw";

export async function initializeProviderGate(storage: DurableObjectStorage) {
  await migrate(drizzle(storage, { paramsInErrors: true }), {
    migrations: {
      "20261205000000_baseline": baseline,
      "20261205000001_waiter_host": waiterHost,
      "20261206000000_drop_waiter_host": dropWaiterHost,
    },
  });
}
