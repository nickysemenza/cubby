import { embeddingArtifactState } from "@cubby/schemas/derived-refresh";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityEmbedding, searchDocument } from "~/server/db/retained-tables";
import { embeddingTextHash } from "~/server/generic/embedding/repo/semantic/hash";

/** A document revision owes one kernel pass; repeated admission reuses its Answer. */
export async function markEmbeddingRefresh(
  db: Database,
  entityIds: readonly string[],
) {
  if (!entityIds.length) return;
  const docs = await repositoryQueries(db)
    .select({
      entityId: searchDocument.entityId,
      sourceHash: searchDocument.sourceHash,
    })
    .from(searchDocument)
    .where(inArray(searchDocument.entityId, [...entityIds]));
  const { startPass } = await import("~/server/kernel/api");
  const { vectorizeSync } = await import("~/server/generic/embedding/module");
  for (const doc of docs)
    await startPass(db, vectorizeSync, {
      key: `${doc.entityId}:${doc.sourceHash}`,
      cursor: doc,
    });
}

/** Skip automatic work only when the current selected artifact already covers the document. */
export async function markMissingEmbeddingRefresh(
  db: Database,
  entityIds: readonly string[],
  config: Pick<
    Parameters<typeof embeddingTextHash>[0],
    "provider" | "model" | "dimensions"
  >,
) {
  if (!entityIds.length) return;
  const rows = await repositoryQueries(db)
    .select({
      entityId: searchDocument.entityId,
      entityKind: searchDocument.entityKind,
      semanticText: searchDocument.semanticText,
      artifactHash: entityEmbedding.artifactHash,
      vectorHash: entityEmbedding.vectorHash,
    })
    .from(searchDocument)
    .leftJoin(
      entityEmbedding,
      and(
        eq(entityEmbedding.entityId, searchDocument.entityId),
        eq(entityEmbedding.entityKind, searchDocument.entityKind),
        eq(entityEmbedding.provider, config.provider),
        eq(entityEmbedding.model, config.model),
        eq(entityEmbedding.dimensions, config.dimensions),
        eq(entityEmbedding.artifactState, embeddingArtifactState.enum.selected),
        notDeleted(entityEmbedding),
      ),
    )
    .where(
      and(
        inArray(searchDocument.entityId, [...entityIds]),
        notDeleted(searchDocument),
      ),
    );
  const missing = await Promise.all(
    rows.map(async (row) => ({
      id: row.entityId,
      needsSync:
        !row.vectorHash ||
        row.artifactHash !==
          (await embeddingTextHash({
            ...config,
            entityKind: row.entityKind,
            text: row.semanticText,
          })),
    })),
  );
  await markEmbeddingRefresh(
    db,
    missing.filter((row) => row.needsSync).map((row) => row.id),
  );
}

export async function scheduleVectorCleanup(db: Database) {
  const { startPass } = await import("~/server/kernel/api");
  const { vectorizeSync } = await import("~/server/generic/embedding/module");
  await startPass(db, vectorizeSync, { key: "retired" });
}
