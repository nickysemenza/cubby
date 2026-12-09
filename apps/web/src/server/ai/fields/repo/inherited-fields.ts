/**
 * Fill fields whose value another record decides through the field's
 * `resolution.inherit` chain (`effectiveSourceSql`): Cubby and research never
 * override an inherited value.
 */
import { getTableColumns, sql } from "drizzle-orm";

import {
  effectiveSourceSql,
  inheritedFieldOfColumn,
} from "~/server/db/computed/effective-field";
import type { Database } from "~/server/db/database";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import type { EntityFieldsPlan, FieldPlan } from "./plan";

/** The fill fields an inheritance chain can decide. */
function inheritedFillFields(plan: EntityFieldsPlan): FieldPlan[] {
  const columns = getTableColumns(plan.table);
  return plan.fields.filter((field) => {
    const column = columns[field.key];
    return Boolean(
      field.mode === "fill" &&
      column &&
      inheritedFieldOfColumn(plan.entity, column.name),
    );
  });
}

/** Per record, the fill fields another record currently decides. */
export async function loadInheritedFields(
  db: Database,
  plan: EntityFieldsPlan,
  ids: readonly string[],
): Promise<Map<string, Set<string>>> {
  const inherited = new Map<string, Set<string>>();
  const fields = inheritedFillFields(plan);
  if (!fields.length || !ids.length) return inherited;
  const rows = await repositoryQueries(db).execute<{
    id: string;
    field: string;
  }>(
    sql.join(
      fields.map(
        (
          field,
        ) => sql`SELECT ${plan.table.id}::text AS id, ${field.key}::text AS field
        FROM ${plan.table} WHERE ${plan.table.id} = ANY(${uuidArrayParam(ids)})
          AND coalesce((${effectiveSourceSql(plan.entity, field.key)}->>'position')::int, 0) > 0`,
      ),
      sql` UNION ALL `,
    ),
  );
  for (const row of rows.rows)
    inherited.set(row.id, (inherited.get(row.id) ?? new Set()).add(row.field));
  return inherited;
}
