import { suggestionStatus } from "@cubby/schemas/ai";
import { sql, type SQL } from "drizzle-orm";

import { sqlEnumConstant } from "~/server/db/sql-enum";

/** A deadline is exclusive: the finding expires at that instant. */
export const findingHasExpired = (expiresAt: Date | string | null): boolean => {
  const at = new Date();
  return expiresAt !== null && new Date(expiresAt).getTime() <= at.getTime();
};

/**
 * An open, unexpired report. Eligibility is read against its retained
 * resolution history.
 */
export const activeFindingSql = (alias: string): SQL => {
  const column = (name: string) =>
    sql`${sql.identifier(alias)}.${sql.identifier(name)}`;
  // Stored timestamps are UTC wall clock without a zone.
  return sql`(${column("active")} AND ${column("status")} = ${sqlEnumConstant(suggestionStatus, suggestionStatus.enum.pending)} AND (${column("expiresAt")} IS NULL OR ${column("expiresAt")} > (now() AT TIME ZONE 'UTC')))`;
};
