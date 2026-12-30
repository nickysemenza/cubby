import { drizzle, type NodePgClient } from "drizzle-orm/node-postgres";

import type { Database } from "~/server/db/database";
import {
  createDatabase,
  type DatabaseClient,
  resolveDatabaseRuntime,
} from "~/server/db/database-runtime";

/** Capture statements on both the shared client and leased connections of a withTestDb handle. */
export function logTestDatabaseQueries(db: Database) {
  const executedSql: string[] = [];
  const logger = {
    logQuery(query: string) {
      executedSql.push(query);
    },
  };
  const runtime = resolveDatabaseRuntime(db);
  const logged = (client: DatabaseClient) =>
    drizzle({
      // SAFETY: withTestDb backs both client paths with drizzle-orm/node-postgres.
      client: (client as unknown as { $client: NodePgClient }).$client,
      logger,
    });
  const client = logged(runtime.client);
  const loggedDb = createDatabase(() => ({
    client,
    withConnection: (fn) =>
      runtime.withConnection((lease) => fn(logged(lease))),
  }));
  return { loggedDb, executedSql };
}
