import { and, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityEmbedding, searchDocument } from "~/server/db/retained-tables";
import { matchingSelectedVector } from "~/server/generic/embedding/repo/vectorize-sync";

/** A document revision owes one kernel pass; repeated admission reuses its Answer. */
export async function markEmbeddingRefresh(
  db: Database,
  entityIds: readonly string[],
  automatic?: {
    config: Parameters<typeof matchingSelectedVector>[0];
    limit: number;
  },
) {
  if (!entityIds.length || automatic?.limit === 0) return 0;
  const { vectorizeSync } = await import("~/server/generic/embedding/module");
  const query = repositoryQueries(db)
    .select({
      entityId: searchDocument.entityId,
      sourceHash: searchDocument.sourceHash,
    })
    .from(searchDocument);
  const candidates = and(
    inArray(searchDocument.entityId, [...entityIds]),
    notDeleted(searchDocument),
  );
  const docs = automatic
    ? await query
        .leftJoin(entityEmbedding, matchingSelectedVector(automatic.config))
        .where(
          and(
            candidates,
            isNull(entityEmbedding.id),
            sql`NOT EXISTS (SELECT FROM "Pass" p WHERE p.name = ${vectorizeSync.name}
              AND p.key = ${searchDocument.entityId}::text || ':' || ${searchDocument.sourceHash}
              AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL)`,
          ),
        )
        .orderBy(searchDocument.entityId)
        .limit(automatic.limit)
    : await query.where(candidates);
  const { startPass } = await import("~/server/kernel/api");
  for (const doc of docs)
    await startPass(db, vectorizeSync, {
      key: `${doc.entityId}:${doc.sourceHash}`,
      cursor: automatic ? doc : { ...doc, verifySelected: true },
    });
  return docs.length;
}

export async function scheduleVectorCleanup(db: Database) {
  const { startPass } = await import("~/server/kernel/api");
  const { vectorizeSync } = await import("~/server/generic/embedding/module");
  await startPass(db, vectorizeSync, { key: "retired" });
}
