import type { SQL } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

export async function reportRows<T>(
  db: Database,
  schema: z.ZodType<T>,
  query: SQL,
): Promise<T[]> {
  const rows = await repositoryQueries(db).execute(query, "objects");
  return schema.array().parse(rows);
}
export async function reportRow<T>(
  db: Database,
  schema: z.ZodType<T>,
  query: SQL,
): Promise<T> {
  const rows = await repositoryQueries(db).execute(query, "objects");
  return schema.parse(rows[0]);
}
