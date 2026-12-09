import { ENTITY_EMBEDDING_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db";
import {
  documentEmbeddingHash,
  formatDocumentEmbeddingText,
  joinEmbeddingBody,
} from "~/server/generic/embedding/repo/semantic/hash";
import { entityVectorId } from "~/server/generic/embedding/service/semantic/vector-store";
import {
  clearRetiredVectorTombstones,
  markSearchDocumentsEmbedded,
  selectPendingEmbeddingBatch,
  selectRetiredVectorTombstones,
} from "~/server/generic/search/repo/search-document";
import type {
  DirectPageClaim,
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";
import {
  productionEmbeddingRefreshPort,
  type EmbeddingRefreshPort,
} from "~/server/workflows/background-tasks/embedding";

const EMBED_BATCH_SIZE = 64;
const DELETE_BATCH_SIZE = 100;

/**
 * Single-writer vector synchronization pass (`embedding.sync`, key `default`).
 *
 * Because only one singleton pass claims and mutates Vectorize at a time,
 * deterministic `<entityKind>:<entityId>` vector slots never suffer from
 * out-of-order concurrent writers. Optimistic CAS on `(title, body, imageText)`
 * ensures any concurrent edit stays stale and converges on the next page.
 */
export async function syncEmbeddings(
  db: Database,
  cursor: PageJson | null,
  claim?: DirectPageClaim,
  port: EmbeddingRefreshPort = productionEmbeddingRefreshPort,
): Promise<DirectPageResult> {
  if (!port.configured()) return { cursor, done: true };

  const config = port.config();
  const pending = await selectPendingEmbeddingBatch(db, EMBED_BATCH_SIZE);
  let casMissed = false;
  if (pending.length > 0) {
    const prepared = await Promise.all(
      pending.map(async (row) => {
        const text = joinEmbeddingBody(row.body, row.imageText);
        return {
          row,
          prompt: formatDocumentEmbeddingText(row.title, text),
          embeddingTextHash: await documentEmbeddingHash({
            title: row.title,
            text,
            model: config.model,
            dimensions: config.dimensions,
          }),
        };
      }),
    );
    const vectors = await port.embed(
      prepared.map((item) => item.prompt),
      {
        db,
        config,
        feature: ENTITY_EMBEDDING_FEATURE.feature,
        operation: "embeddingSync",
      },
    );
    if (claim) await claim.renew();
    await port.vectorStore.upsert(
      prepared.map((item, index) => ({
        id: entityVectorId(item.row.entityKind, item.row.entityId),
        entityKind: item.row.entityKind,
        values: vectors[index]!,
      })),
    );
    const markedCount = await markSearchDocumentsEmbedded(
      db,
      prepared.map((item) => ({
        id: item.row.id,
        title: item.row.title,
        body: item.row.body,
        imageText: item.row.imageText,
        embeddingTextHash: item.embeddingTextHash,
      })),
    );
    casMissed = markedCount < prepared.length;
  }

  const tombstones = await selectRetiredVectorTombstones(db, DELETE_BATCH_SIZE);
  if (tombstones.length > 0) {
    const deleteIds = tombstones
      .filter((tombstone) => !tombstone.hasLiveTwin)
      .map((tombstone) =>
        entityVectorId(tombstone.entityKind, tombstone.entityId),
      );
    if (deleteIds.length > 0) {
      await port.vectorStore.deleteByIds(deleteIds);
    }
    await clearRetiredVectorTombstones(
      db,
      tombstones.map((tombstone) => tombstone.id),
    );
  }

  const moreWork =
    casMissed ||
    pending.length === EMBED_BATCH_SIZE ||
    tombstones.length === DELETE_BATCH_SIZE;
  return { cursor, done: !moreWork };
}
