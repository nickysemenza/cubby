import { getTableColumns, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { decision } from "~/server/db/tables/field-provenance";
import { AppError } from "~/server/errors/app-error";

// UPDATE FROM must see each target once. Flush the prefix before a repeated
// id so later assignments, audits and triggers see the preceding write.
export function* distinctRuns<T extends { id: string }>(changes: readonly T[]) {
  let run: T[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    if (seen.has(change.id)) {
      yield run;
      run = [];
      seen.clear();
    }
    run.push(change);
    seen.add(change.id);
  }
  if (run.length) yield run;
}

export type MoneyPatch = { id: string; values: Record<string, unknown> };

export function assertFiniteMoneyPatchValue(key: string, value: unknown): void {
  if (
    (typeof value === "number" && !Number.isFinite(value)) ||
    (value instanceof Date && !Number.isFinite(value.getTime()))
  ) {
    throw new RangeError(`Invalid money column value for ${key}`);
  }
}

// Populate over the original composite so missing keys retain their exact
// stored values (including timestamp precision), while explicit null clears.
export function moneyPatchSql(
  table: PgTable,
  patches: MoneyPatch[],
  condition?: SQL,
) {
  const columns = new Map(Object.entries(getTableColumns(table)));
  const names = new Set<string>();
  const rows = patches.map(({ id, values }) => ({
    id,
    patch: Object.fromEntries(
      Object.entries(values).map(([key, value]) => {
        const column = columns.get(key);
        if (!column) throw new Error(`Unknown money column ${key}`);
        assertFiniteMoneyPatchValue(key, value);
        names.add(column.name);
        return [column.name, value];
      }),
    ),
  }));
  const fields = sql.join(
    [...names].map((name) => sql.identifier(name)),
    sql`, `,
  );
  const json = JSON.stringify(rows, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  return sql`
    UPDATE ${table} SET (${fields}) = (
      SELECT ${fields} FROM jsonb_populate_record(${table}, changes.patch)
    )
    FROM jsonb_to_recordset(${json}::jsonb) AS changes(id uuid, patch jsonb)
    WHERE ${table}.id = changes.id ${condition ? sql`AND ${condition}` : sql.empty()}`;
}

// Keep the money writers' actor attribution and the database defaults for
// id, proposalHash and at. A null assignment stores SQL NULL.
export async function insertMoneyAssignments(
  tx: Database,
  rows: (typeof decision.$inferInsert)[],
) {
  if (!rows.length) return;
  await repositoryQueries(tx).execute(sql`
    INSERT INTO "Decision" (channel, subject, slot, field, kind, value, "actorKind", "actorId")
    SELECT channel, subject, slot, field, kind, value, "actorKind", "actorId"
    FROM ROWS FROM (jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS (
      channel text, subject text, slot text, field text, kind text, value jsonb,
      "actorKind" text, "actorId" text
    )) WITH ORDINALITY AS d
    ORDER BY ordinality`);
}

// A batch refusal adds the public record name without changing the caller's
// reason, blockers or retry classification.
export function rethrowMoneyRefusal(
  shortcode: string | undefined,
  error: unknown,
  cause: unknown = error,
): never {
  if (!shortcode || !(error instanceof AppError)) throw error;
  throw new AppError({
    code: error.code,
    reason: error.reason,
    message: `${shortcode}: ${error.message}`,
    blockers: error.blockers,
    blockersIncomplete: error.blockersIncomplete,
    cause,
  });
}
