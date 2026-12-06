import type {
  SearchableEntity,
  SearchableEntityRef,
} from "@cubby/schemas/search";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { searchDocument } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  getOrphanedSearchDocumentRefs,
  type SearchDocumentCursor,
} from "~/server/generic/search/repo/search-document";

/** Revalidate persisted candidates and retire orphaned search documents atomically. */
export async function retireStillOrphanedSearchArtifacts(
  db: Database,
  refs: ReadonlyArray<{ entityKind: SearchableEntity; entityId: string }>,
): Promise<number> {
  if (refs.length === 0) return 0;
  return withTransaction(db, async (tx) => {
    const stillOrphaned = await getOrphanedSearchDocumentRefs(tx, refs);
    const byType = new Map<SearchableEntity, string[]>();
    for (const ref of stillOrphaned) {
      byType.set(ref.entityKind, [
        ...(byType.get(ref.entityKind) ?? []),
        ref.entityId,
      ]);
    }
    for (const [entityKind, ids] of byType) {
      await retireSearchArtifactsTx(tx, entityKind, ids);
    }
    return stillOrphaned.length;
  });
}

/**
 * Transactional removal cascade for SearchDocument (which also serves as the
 * tombstone for Vectorize cleanup via `embedding.sync`).
 */
export async function softDeleteEntitySearchArtifactsTx(
  tx: DrizzleTransaction,
  entityKind: SearchableEntity,
  entityIds: string[],
): Promise<void> {
  if (entityIds.length === 0) return;
  await retireSearchArtifactsTx(tx, entityKind, entityIds);
}

async function retireSearchArtifactsTx(
  tx: DrizzleTransaction,
  entityKind: SearchableEntity,
  entityIds: string[],
): Promise<void> {
  const changed = await tx
    .update(searchDocument)
    .set({ deletedAt: new Date() })
    .where(
      and(
        eq(searchDocument.entityKind, entityKind),
        inArray(searchDocument.entityId, entityIds),
        notDeleted(searchDocument),
      ),
    )
    .returning({
      id: searchDocument.entityId,
      embeddedAt: searchDocument.embeddedAt,
    });
  if (changed.length) {
    if (changed.some((row) => row.embeddedAt !== null)) {
      const { scheduleMachineryPass } = await import("~/server/kernel/api");
      await scheduleMachineryPass(
        databaseForTransaction(tx),
        "embedding.sync",
        { key: "default" },
      );
    }
    await recordChange(tx, {
      kind: "projection",
      categories: ["search", "relatedData", "problems"],
    });
  }
  if (entityKind === "image") {
    const { productionEmbeddingRefreshPort, schedulePhotoEmbeddingSync } =
      await import("~/server/workflows/background-tasks/embedding");
    if (productionEmbeddingRefreshPort.configured()) {
      await schedulePhotoEmbeddingSync(databaseForTransaction(tx));
    }
  }
}

export async function getSearchDocumentDeletedAtForRef(
  db: Database | DrizzleTransaction,
  ref: SearchableEntityRef,
): Promise<Date | null | undefined> {
  const row = await unwrapDb(db).query.searchDocument.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(
            eq(searchDocument.entityKind, ref.entityKind),
            eq(searchDocument.entityId, ref.entityId),
          ),
        ),
    },
    columns: { deletedAt: true },
  });
  return row?.deletedAt;
}

const RECONCILE_PAGE_SIZE = 500;

/**
 * One keyset page of `SearchDocument` refs soft-deleted since `since`,
 * excluding any entity that also has a newer live twin.
 */
export async function selectRecentlySoftDeletedSearchRefs(
  db: Database | DrizzleTransaction,
  options: { since: Date; cursor?: SearchDocumentCursor; limit?: number },
): Promise<{
  refs: SearchableEntityRef[];
  nextCursor: SearchDocumentCursor | null;
}> {
  const limit = Math.min(
    Math.max(options.limit ?? RECONCILE_PAGE_SIZE, 1),
    RECONCILE_PAGE_SIZE,
  );
  const cursorSql = options.cursor
    ? sql`AND (d."entityKind", d."entityId") > (${options.cursor.entityKind}, ${options.cursor.entityId}::uuid)`
    : sql``;
  const result = await unwrapDb(db).execute<SearchableEntityRef>(sql`
    SELECT d."entityKind", d."entityId"::text AS "entityId"
    FROM "SearchDocument" d
    WHERE d."deletedAt" >= ${options.since}
      ${cursorSql}
      AND NOT EXISTS (
        SELECT 1 FROM "SearchDocument" live
        WHERE live."entityKind" = d."entityKind"
          AND live."entityId" = d."entityId"
          AND ${notDeleted("live")}
      )
    GROUP BY d."entityKind", d."entityId"
    ORDER BY d."entityKind", d."entityId"
    LIMIT ${limit}
  `);
  const last = result.rows.at(-1);
  return {
    refs: result.rows,
    nextCursor:
      last && result.rows.length === limit
        ? { entityKind: last.entityKind, entityId: last.entityId }
        : null,
  };
}
