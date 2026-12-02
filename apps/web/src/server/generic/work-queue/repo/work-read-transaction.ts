import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  boundTransaction,
  getDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  remainingWorkReadMs,
  withWorkReadBudget,
  withinWorkReadSlice,
  markWorkReadTransaction,
  isWorkReadTransaction,
  WorkReadSliceExpired,
} from "~/server/db/work-read-budget";
import { findPgError } from "~/server/errors/db-errors";

function cancelledSlice(error: unknown, deadline: number) {
  if (error instanceof WorkReadSliceExpired) return true;
  const code = findPgError(error)?.code;
  if (code === "57014" || code === "25P04") return true;
  // pg can report a transaction deadline as a closed socket without a SQLSTATE.
  if (deadline - performance.now() > 150) return false;
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause.message === "Connection terminated unexpectedly") return true;
  }
  return false;
}

/** Reuse caller-owned transactions. A standalone read owns one read-only snapshot and its SQL deadline. */
export function workReadTransaction<T>(
  db: Database,
  read: (db: Database) => Promise<T>,
  resume?: () => T | undefined,
) {
  return withWorkReadBudget(async () => {
    const parent = boundTransaction(db);
    if (parent && isWorkReadTransaction(parent)) return read(db);
    let deadline = Infinity;
    return withTransactionDatabase(
      db,
      async (tx) => {
        const remaining = Math.min(
          3000,
          Math.max(1, remainingWorkReadMs() ?? 3000),
        );
        deadline = performance.now() + remaining;
        const client = getDb(tx);
        // A caller-owned transaction keeps its deadline after this read's savepoint.
        const [prior] = parent
          ? await client.execute<{ previous: string }>(
              sql`SELECT setting AS previous, set_config('statement_timeout',
                least(nullif(setting::int, 0), ${remaining}::int)::text,true)
                FROM pg_settings WHERE name='statement_timeout'`,
              "objects",
            )
          : [];
        if (!parent)
          await client.execute(sql`SELECT set_config('statement_timeout', ${String(remaining)}::text,true),
            set_config('transaction_timeout', ${String(remaining + 150)}::text,true)`);
        markWorkReadTransaction(client);
        const result = await withinWorkReadSlice(deadline, () => read(tx));
        if (prior)
          await client.execute(
            sql`SELECT set_config('statement_timeout',${prior.previous},true)`,
          );
        return result;
      },
      parent
        ? undefined
        : { isolationLevel: "repeatable read", accessMode: "read only" },
    ).catch((error: unknown) => {
      if (resume && cancelledSlice(error, deadline)) {
        const page = resume();
        if (page !== undefined) return page;
      }
      throw error;
    });
  });
}
