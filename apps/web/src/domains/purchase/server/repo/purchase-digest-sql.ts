import { sql } from "drizzle-orm";

/**
 * A Purchase row as JSON for undo and review digests hashed in SQL: the
 * counterpart of `purchaseDigestRow`, which leaves empty points out.
 */
export const purchaseDigestJsonSql = (alias: string) => {
  const row = sql.identifier(alias);
  return sql`(to_jsonb(${row}) - CASE WHEN ${row}."pointsUsed" IS NULL
    THEN '{pointsAccountId,pointsUsed}'::text[] ELSE '{}'::text[] END)`;
};
