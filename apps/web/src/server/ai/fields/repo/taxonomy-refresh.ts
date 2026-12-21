import type { ActorContext } from "@cubby/schemas/context";
import { answerProducer } from "@cubby/schemas/field-provenance";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sql } from "drizzle-orm";

import { getBackgroundQueue } from "~/server/cf-env";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { AuditEntryInput } from "~/server/generic/audit-log/repo/audit-log";
import { createLogger } from "~/server/observability/log";
import { enqueueBackgroundJob } from "~/server/worker/background-jobs";

const log = createLogger("taxonomy-refresh");
const inputs = {
  productCategory: [
    "name",
    "parentId",
    "groupOnly",
    "aliases",
    "description",
    "sortOrder",
  ],
  spendingCategory: ["name", "parentId", "groupOnly"],
} as const;

type Catalog = keyof typeof inputs;

/** All category writes, including merges and removals, report their actual
 * changed columns here. Do no roster reads inside the writer transaction. */
export async function refreshChangedTaxonomies(
  db: Database | DrizzleTransaction,
  actor: ActorContext,
  entries: readonly AuditEntryInput[],
) {
  const items: Catalog[] = [];
  for (const { entityKind, action, changes } of entries) {
    if (entityKind !== "productCategory" && entityKind !== "spendingCategory")
      continue;
    if (
      action === "update" &&
      changes &&
      !inputs[entityKind].some((key) => Object.hasOwn(changes, key))
    )
      continue;
    items.push(entityKind);
  }
  if (!items.length || !getBackgroundQueue()) return;
  await runAfterCommit(db, {
    key: "taxonomy:predictions",
    items,
    flush: async (_db, catalogs) => {
      try {
        await enqueueBackgroundJob({
          version: 4,
          kind: "taxonomy_refresh",
          catalogs: [...new Set(catalogs)],
          userId: actor.userId,
          channel: actor.channel,
          parentRunId: actor.runId,
        });
      } catch (error) {
        log.error("taxonomy_refresh_failed", { error: getErrorMessage(error) });
      }
    },
  });
}

export async function previousCategoryAnswers(
  db: Database,
  catalogs: Set<Catalog>,
) {
  const entities = [
    ...(catalogs.has("productCategory") ? ["product"] : []),
    ...(catalogs.has("spendingCategory")
      ? ["purchase", "expense", "vendor"]
      : []),
  ];
  const { rows } = await repositoryQueries(db).execute<{
    entity: string;
    field: string;
    ids: string[];
  }>(sql`
    SELECT e.kind AS entity, a.field, array_agg(DISTINCT e.shortcode ORDER BY e.shortcode) AS ids
    FROM "Entity" e
    JOIN "Answer" a ON a."recordKey" = e.kind || ':' || e.id
    WHERE ${notDeleted("e")} AND e.kind = ANY(${textArrayParam(entities)})
      AND a.feature = 'field-suggestion' AND a.producer = ${answerProducer.enum.model}
      AND a.field IS NOT NULL
    GROUP BY e.kind, a.field ORDER BY e.kind, a.field`);
  return rows;
}
