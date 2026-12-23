import { type AnyColumn, isNull, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { liveAliasSql } from "~/server/lib/live-row";

/** `term` as a LIKE pattern that matches it literally, for case-insensitive equality. */
export const escapeLike = (term: string): string =>
  term.replace(/[\\%_]/g, "\\$&");

/**
 * The ILIKE pattern for "contains `term` literally": backslash, `%`, and `_` in the
 * term are escaped so a search for `50%` or `a_b` cannot widen into a
 * wildcard match. Every hand-written substring ILIKE goes through this.
 */
export const ilikeContains = (term: string): string => `%${escapeLike(term)}%`;

/**
 * Qualified SQL aliases let schema-free repository fragments share the live-row
 * policy. Structured readers pass their declared table; expiring read-only
 * entities have no soft-delete column and every retained row is live.
 */
export const notDeleted = (
  table: PgTable | { deletedAt: AnyColumn } | string,
) =>
  typeof table === "string"
    ? liveAliasSql(table)
    : "deletedAt" in table && table.deletedAt
      ? isNull(table.deletedAt)
      : sql`true`;

/**
 * Raw-text actual/planned Expense predicates for an aliased `"Expense"` in
 * correlated subqueries and string-built SQL. Schema-free so repository-owned
 * modules can use them (the column forms live in `computed/expense-aggregate-sql`).
 */
export const actualExpenseSql = (alias: string): string =>
  `${alias}."future" = false`;
export const plannedExpenseSql = (alias: string): string =>
  `${alias}."future" = true`;

/** Generic / Unbranded is a system Vendor that names no maker to group by. */
export const namesMakerSql = (alias = "brand") =>
  sql`${sql.identifier(alias)}."systemKey" IS NULL`;
