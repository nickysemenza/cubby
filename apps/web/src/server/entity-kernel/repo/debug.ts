import { sql } from "drizzle-orm";

import { type Database } from "~/server/db/database";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";

/**
 * Bare `SELECT 1` round-trip for authenticated diagnostics, no rows returned.
 */
export const pingDb = async (db: Database): Promise<void> => {
  await getDb(db).execute(sql`SELECT 1`);
};

/**
 * Scalar product count for authenticated diagnostics.
 */
export const countProducts = async (db: Database): Promise<number> => {
  const result = await getDb(db).execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM "Product"`,
  );
  return result.rows[0]?.n ?? 0;
};
