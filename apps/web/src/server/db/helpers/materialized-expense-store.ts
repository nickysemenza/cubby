import {
  parseEntityId,
  type ExpenseId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { derivedWriteOpSchema } from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";

/**
 * Matches a `"DerivedDirtyTarget"` row that either is not a column-narrowed
 * update or touches at least one column in `columns`.
 */
export function dirtyMatchesColumns(
  alias: string,
  columns: readonly string[],
): SQL {
  const a = sql.identifier(alias);
  return sql`(${a}.op <> ${sqlEnumConstant(derivedWriteOpSchema, "update")} OR ${a}.columns IS NULL OR EXISTS (SELECT 1 FROM unnest(${a}.columns) AS col WHERE col = ANY(${textArrayParam(columns)})))`;
}

/**
 * Shared `deleted -> INSERT ... SELECT ... ON CONFLICT DO UPDATE ... WHERE (...) IS DISTINCT FROM (...)`
 * SQL tail for materialized expense derived tables (`"ExpenseShare"`,
 * `"ExpenseContribution"`). Assumes a preceding `desired` CTE (or custom
 * `desiredCte`) containing every column in `keyColumns` and `valueColumns`.
 */
export function upsertMaterializedRowsSql({
  table,
  alias,
  desiredCte = "desired",
  deleteScope,
  keyColumns,
  valueColumns,
  updatedAtColumn = "updatedAt",
}: {
  table: string;
  alias: string;
  desiredCte?: string;
  deleteScope: (targetAlias: SQL) => SQL;
  keyColumns: readonly string[];
  valueColumns: readonly string[];
  updatedAtColumn?: string;
}): SQL {
  const tableId = sql.identifier(table);
  const aliasId = sql.identifier(alias);
  const aliasSql = sql`${aliasId}`;
  const desiredId = sql.identifier(desiredCte);
  const updatedAtId = sql.identifier(updatedAtColumn);
  const allColumns = [...keyColumns, ...valueColumns];

  const keyMatch = sql.join(
    keyColumns.map(
      (col) =>
        sql`d.${sql.identifier(col)} = ${aliasId}.${sql.identifier(col)}`,
    ),
    sql` AND `,
  );
  const insertColumns = sql.join(
    [...allColumns.map((col) => sql.identifier(col)), updatedAtId],
    sql`, `,
  );
  const selectColumns = sql.join(
    [...allColumns.map((col) => sql`d.${sql.identifier(col)}`), sql`now()`],
    sql`, `,
  );
  const conflictColumns = sql.join(
    keyColumns.map((col) => sql.identifier(col)),
    sql`, `,
  );
  const updateAssignments = sql.join(
    [
      ...valueColumns.map(
        (col) => sql`${sql.identifier(col)} = EXCLUDED.${sql.identifier(col)}`,
      ),
      sql`${updatedAtId} = EXCLUDED.${updatedAtId}`,
    ],
    sql`, `,
  );
  const currentValues = sql.join(
    valueColumns.map((col) => sql`${tableId}.${sql.identifier(col)}`),
    sql`, `,
  );
  const excludedValues = sql.join(
    valueColumns.map((col) => sql`EXCLUDED.${sql.identifier(col)}`),
    sql`, `,
  );

  return sql`
    deleted AS (
      DELETE FROM ${tableId} ${aliasId}
      WHERE ${deleteScope(aliasSql)}
        AND NOT EXISTS (
          SELECT 1
          FROM ${desiredId} d
          WHERE ${keyMatch}
        )
    )
    INSERT INTO ${tableId} (${insertColumns})
    SELECT ${selectColumns}
    FROM ${desiredId} d
    ON CONFLICT (${conflictColumns}) DO UPDATE SET
      ${updateAssignments}
    WHERE (${currentValues}) IS DISTINCT FROM (${excludedValues})
  `;
}

/**
 * Deduplicate and parse Expense IDs, returning early when empty, and invoke
 * `run` with the unwrapped Drizzle handle and validated `ExpenseId[]`.
 */
export async function withUniqueExpenseIds(
  db: Database | DrizzleTransaction,
  expenseIds: readonly string[],
  run: (
    q: ReturnType<typeof unwrapDb>,
    uniqueIds: ExpenseId[],
  ) => Promise<void>,
): Promise<void> {
  const uniqueIds = [...new Set(expenseIds)].map((id) =>
    parseEntityId("expense", id),
  );
  if (uniqueIds.length === 0) return;
  await run(unwrapDb(db), uniqueIds);
}

/**
 * Resolve every Expense (including soft-deleted ones) belonging to the given
 * Purchases and pass their IDs to a materialized expense refresh function.
 */
export async function refreshMaterializedForPurchases(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
  refreshExpenses: (
    db: Database | DrizzleTransaction,
    expenseIds: readonly string[],
  ) => Promise<void>,
): Promise<void> {
  const uniqueIds = [...new Set(purchaseIds)];
  if (uniqueIds.length === 0) return;
  const rows = await unwrapDb(db).execute<{ id: string }>(sql`
    SELECT e.id::text AS id
    FROM "Expense" e
    WHERE e."purchaseId" = ANY(${uuidArrayParam(uniqueIds)})
  `);
  await refreshExpenses(
    db,
    rows.rows.map((row) => row.id),
  );
}
