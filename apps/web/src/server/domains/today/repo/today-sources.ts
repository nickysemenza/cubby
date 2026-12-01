import { productFiltersSchema } from "@cubby/schemas/product";
import { taskStatusSchema } from "@cubby/schemas/task-fields";
import { and, sql } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { product } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { productScaffold } from "~/server/domains/product/repo/crud";
import { effectiveTaskDueDateSql } from "~/server/domains/task/repo/helpers";

const doneTask = sqlEnumConstant(taskStatusSchema, taskStatusSchema.enum.done);

export type OverdueTask = { id: string; name: string; due: string };

/**
 * Open top-level Tasks whose effective deadline (`dueEndDate ?? dueDate`) is
 * before the household's today, oldest deadline first, with the full count.
 * The same predicate as the Today briefing's overdue count.
 */
export async function readOverdueTasks(
  db: Database,
  limit: number,
): Promise<{ items: OverdueTask[]; count: number }> {
  const today = householdLocalDate();
  const due = effectiveTaskDueDateSql("t");
  const result = await getDb(db).execute<{
    id: string;
    name: string;
    due: string;
    total: number;
  }>(sql`
    SELECT t."shortcode" AS "id", t."name", ${due}::text AS "due",
      count(*) OVER ()::int AS "total"
    FROM "Task" t
    WHERE ${notDeleted("t")}
      AND t."status" <> ${doneTask}
      AND t."parentTaskId" IS NULL
      AND ${due} < ${today}
    ORDER BY ${due} ASC, t."shortcode" ASC
    LIMIT ${limit}
  `);
  return {
    items: result.rows.map(({ id, name, due }) => ({ id, name, due })),
    count: Number(result.rows[0]?.total ?? 0),
  };
}

/** The Product saved view the shelf triage workbench walks. */
export const SHELF_TRIAGE_VIEW = "unlocated";

/**
 * The `unlocated` view's filters as the list compiles them (its declaration in
 * `00-product.entity.ts`): one or more expected, no live stock location, not
 * in service as a location, stock tracking undecided, not a kit. The
 * server-safe Problem filter registry declares none of these presence
 * filters, so the compiled patch is stated here and checked by the Product
 * filter schema.
 */
const shelfTriagePatch = {
  expectedQuantityMin: 1,
  locationPresenceFilter: "none",
  servingAsLocationPresenceFilter: "none",
  stockTrackedPresenceFilter: "none",
  componentPresenceFilter: "none",
};
const shelfTriageFilters = productFiltersSchema.parse(shelfTriagePatch);
// A renamed filter would be stripped and widen the count to every Product.
for (const key of Object.keys(shelfTriagePatch))
  if (!(key in shelfTriageFilters))
    throw new Error(`Product filters no longer declare ${key}`);

/** How many Products the shelf triage workbench's saved view selects now. */
export async function countShelfTriage(db: Database): Promise<number> {
  const where = await productScaffold.prepareWhere(db, shelfTriageFilters);
  const [row] = await getDb(db)
    .select({ count: sql<number>`count(*)::int` })
    .from(product)
    .where(and(notDeleted(product), where));
  return Number(row?.count ?? 0);
}
