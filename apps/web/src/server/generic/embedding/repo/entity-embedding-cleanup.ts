import type {
  SearchableEntity,
  SearchableEntityRef,
} from "@cubby/schemas/search";
import { and, eq, inArray } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  runAfterCommit,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { searchDocument } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import { getOrphanedSearchDocumentRefs } from "~/server/generic/search/repo/search-document";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";
import { productionEmbeddingRefreshPort } from "~/server/workflows/background-tasks/embedding";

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
      await runAfterCommit(databaseForTransaction(tx), async () => {
        await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "embedding_sync",
          entity: entityKind,
        });
      });
    }
    await recordChange(tx, {
      kind: "projection",
      categories: ["search", "relatedData", "problems"],
    });
  }
  if (entityKind === "image") {
    if (productionEmbeddingRefreshPort.configured()) {
      await runAfterCommit(databaseForTransaction(tx), async () => {
        await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "photo_embedding_sync",
        });
      });
    }
  }
}

export async function getSearchDocumentDeletedAtForRef(
  db: Database | DrizzleTransaction,
  ref: SearchableEntityRef,
): Promise<Date | null | undefined> {
  const [row] = await unwrapDb(db)
    .select({ deletedAt: searchDocument.deletedAt })
    .from(searchDocument)
    .where(
      and(
        eq(searchDocument.entityKind, ref.entityKind),
        eq(searchDocument.entityId, ref.entityId),
      ),
    )
    .limit(1);
  return row?.deletedAt;
}
