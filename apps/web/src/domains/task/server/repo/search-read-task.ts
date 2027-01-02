import { entitySchema } from "@cubby/schemas/entity";
import type { Trade } from "@cubby/schemas/task-fields";
import { sql, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { product, project, task } from "~/server/db/schema";
import { buildTaskEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";
import { searchReadRows } from "~/server/generic/search/repo/search-read-rows";
import { liveAliasSql } from "~/server/lib/live-row";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  return searchReadRows({
    entity: "task",
    table: task,
    options,
    query: unwrapDb(db)
      .select({
        id: task.id,
        name: task.name,
        status: task.status,
        trade: effectiveFieldSql<Trade | null>("task", "trade"),
        projectName: project.name,
        subjectProductName: product.name,
      })
      .from(task)
      .leftJoin(project, eq(effectiveFieldSql("task", "projectId"), project.id))
      .leftJoin(
        product,
        eq(effectiveFieldSql("task", "subjectProductId"), product.id),
      ),
    toEmbeddingText: buildTaskEmbeddingText,
  });
}
export const taskSearch = {
  groupProductId: (candidateId) => sql`(
      SELECT p.id
      FROM "Task" t
      JOIN "Product" p ON p.id = ${effectiveFieldSql("task", "subjectProductId", "t")} AND ${liveAliasSql("p")}
      WHERE t.id = ${candidateId} AND ${liveAliasSql("t")}
  )`,
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.task}, t."id"::text, t."shortcode", t."name", p."name", ${effectiveFieldSql("task", "trade", "t")}, ARRAY[]::text[], ARRAY[${effectiveFieldSql("task", "trade", "t")}, sp."name"]::text[]
      FROM "Task" t LEFT JOIN "Project" p ON p."id" = ${effectiveFieldSql("task", "projectId", "t")} AND ${notDeleted(alias(project, "p"))} LEFT JOIN "Product" sp ON sp."id" = ${effectiveFieldSql("task", "subjectProductId", "t")} AND ${notDeleted(alias(product, "sp"))}
      WHERE ${notDeleted(alias(task, "t"))} AND ${entitySchema.enum.task} IN (${types}) AND ${requested?.match({ entity: "task", id: sql`t."id"` }) ?? sql`TRUE`} AND ${bounded(sql`t."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
