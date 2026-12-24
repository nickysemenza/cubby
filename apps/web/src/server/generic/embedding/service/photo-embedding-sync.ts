import type { OptionalAiUnavailable } from "@cubby/schemas/ai";
import type {
  ImageId,
  ImageShortcode,
  ProductId,
} from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import { encodeBase64 } from "~/lib/base64";
import { analysisImageUrl } from "~/lib/image-url";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database } from "~/server/db";
import { loadPhotoEmbeddingDomainHooks } from "~/server/entity-kernel/plugins";
import {
  clearRetiredPhotoVectorTombstones,
  loadImagesForVisualLookup,
  markImagesPhotoEmbedded,
  recordPhotoEmbeddingFailures,
  resolveVisualProductMatches,
  selectPendingPhotoEmbeddingBatch,
  selectRetiredPhotoVectorTombstones,
  type VisualProductMatch,
} from "~/server/generic/embedding/repo/photo-embedding";
import {
  photoEmbeddingHash,
  photoVectorId,
} from "~/server/generic/embedding/repo/semantic/hash";
import { getSemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import {
  embedImages,
  optionalAiUnavailable,
  semanticEmbeddingsConfigured,
  type MultimodalImageInput,
} from "~/server/generic/embedding/service/semantic/embeddings";
import {
  productionVectorStore,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";
import { createLogger } from "~/server/observability/log";
import type {
  DirectPageClaim,
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

const log = createLogger("photo-embedding-sync");

// One page holds base64 renditions, the provider payload and its serialized
// copy at once. Four 1.5 MB JPEGs cap each of those buffers at 8 MB.
const PHOTO_PAGE_SIZE = 4;
const PHOTO_DELETE_BATCH = 100;
const PHOTO_EMBED_MAX_EDGE = 512;
const PHOTO_EMBED_MAX_BYTES = 1_500_000;

export interface PhotoEmbeddingSyncPort {
  readonly configured: () => boolean;
  readonly config: typeof getSemanticEmbeddingConfig;
  readonly vectorStore: VectorStorePort;
  readonly embedImages: typeof embedImages;
  readonly fetchRendition: (key: string) => Promise<MultimodalImageInput>;
}

const productionPhotoEmbeddingSyncPort: PhotoEmbeddingSyncPort = {
  configured: semanticEmbeddingsConfigured,
  config: getSemanticEmbeddingConfig,
  vectorStore: productionVectorStore,
  embedImages,
  fetchRendition: async (key) => {
    const sourceUrl = getR2PublicUrl(key);
    const { fetchAnalysisRendition } = await loadPhotoEmbeddingDomainHooks();
    const bytes = await fetchAnalysisRendition({
      sourceUrl,
      renditionUrl: analysisImageUrl(sourceUrl, PHOTO_EMBED_MAX_EDGE),
      sourceKey: key,
      maxEdge: PHOTO_EMBED_MAX_EDGE,
      maxBytes: PHOTO_EMBED_MAX_BYTES,
    });
    return { base64: encodeBase64(bytes), mimeType: "image/jpeg" };
  },
};

/**
 * Single-writer multimodal photo vector sync pass (`photo-embedding.sync`, key `default`).
 *
 * Embeds all uploaded, non-PDF `Image` rows (including AVIF via `env.IMAGES`
 * JPEG transcoding) into `photo:<imageId>` with `{ entityType: "photo" }` on
 * `cubby-embeddinggemma-2-512` (never colliding with `image:<id>` text vectors)
 * and deletes soft-deleted photo tombstones.
 *
 * Renditions that fail record durable `photoEmbedFailedAt` and increment
 * `photoEmbedAttempts` (6h backoff, 3 attempts max) so broken images cannot
 * starve newer photos behind them across runs.
 */
export async function syncPhotoEmbeddings(
  db: Database,
  cursor: PageJson | null,
  claim?: DirectPageClaim,
  port: PhotoEmbeddingSyncPort = productionPhotoEmbeddingSyncPort,
): Promise<DirectPageResult> {
  if (!port.configured()) return { cursor, done: true };

  const config = port.config();
  const pending = await selectPendingPhotoEmbeddingBatch(db, PHOTO_PAGE_SIZE);
  let casMissed = false;
  let embeddedAny = false;
  const failedIds: ImageId[] = [];

  if (pending.length > 0) {
    const loaded: Array<{
      row: (typeof pending)[number];
      media: MultimodalImageInput;
      photoVectorHash: string;
    }> = [];

    const fetched = await Promise.all(
      pending.map(async (row) => {
        try {
          const [media, hash] = await Promise.all([
            port.fetchRendition(row.key),
            photoEmbeddingHash({
              sha256: row.sha256,
              model: config.model,
              dimensions: config.dimensions,
            }),
          ]);
          return { ok: true as const, row, media, photoVectorHash: hash };
        } catch (error) {
          log.warn("Skipping photo embedding rendition fetch failure", {
            imageId: row.id,
            key: row.key,
            error: getErrorMessage(error),
          });
          return { ok: false as const, id: row.id };
        }
      }),
    );

    for (const entry of fetched) {
      if (entry.ok) {
        loaded.push({
          row: entry.row,
          media: entry.media,
          photoVectorHash: entry.photoVectorHash,
        });
      } else {
        failedIds.push(entry.id);
      }
    }

    if (failedIds.length > 0) {
      await recordPhotoEmbeddingFailures(db, failedIds);
    }

    if (loaded.length > 0) {
      const vectors = await port.embedImages(
        loaded.map((item) => item.media),
        {
          db,
          config,
          operation: "photoEmbeddingSync",
        },
      );
      if (claim) await claim.renew();
      await port.vectorStore.upsert(
        loaded.map((item, index) => ({
          id: photoVectorId(item.row.id),
          entityKind: "photo",
          values: vectors[index]!,
        })),
      );
      const markedCount = await markImagesPhotoEmbedded(
        db,
        loaded.map((item) => ({
          id: item.row.id,
          sha256: item.row.sha256,
          photoVectorHash: item.photoVectorHash,
        })),
      );
      if (markedCount > 0) embeddedAny = true;
      if (markedCount < loaded.length) casMissed = true;
    }
  }

  const tombstones = await selectRetiredPhotoVectorTombstones(
    db,
    PHOTO_DELETE_BATCH,
  );
  if (tombstones.length > 0) {
    await port.vectorStore.deleteByIds(
      tombstones.map((id) => photoVectorId(id)),
    );
    await clearRetiredPhotoVectorTombstones(db, tombstones);
  }

  const moreWork =
    casMissed ||
    (pending.length === PHOTO_PAGE_SIZE &&
      (embeddedAny || failedIds.length > 0)) ||
    tombstones.length === PHOTO_DELETE_BATCH;
  return {
    cursor: null,
    done: !moreWork,
  };
}

export interface VisualLookupPort {
  readonly configured: () => boolean;
  readonly vectorStore: VectorStorePort;
  readonly embedImages: typeof embedImages;
}

const productionVisualLookupPort: VisualLookupPort = {
  configured: semanticEmbeddingsConfigured,
  vectorStore: productionVectorStore,
  embedImages,
};

/** Matches, or why the lookup could not run: a failure is not "no match". */
export type VisualProductLookup = {
  matches: VisualProductMatch[];
  unavailable: OptionalAiUnavailable | null;
};

/**
 * Find visually similar catalog Products for a subject image via `photo:<imageId>`
 * vectors in Vectorize, resolved against live Postgres `Image` + `Product` rows.
 * Uses `queryById` when the subject already has a stored vector, or embeds the
 * supplied JPEG bytes on the fly when provided.
 */
export async function findVisualProductMatches(
  db: Database,
  input: {
    imageId?: ImageId;
    excludeImageIds?: readonly ImageId[];
    excludeSourceHashes?: readonly string[];
    media?: MultimodalImageInput;
    topK?: number;
    minSimilarity?: number;
  },
  port: VisualLookupPort = productionVisualLookupPort,
): Promise<VisualProductLookup> {
  if (!port.configured()) return { matches: [], unavailable: null };
  const topK = Math.min(Math.max(input.topK ?? 20, 1), 40);

  try {
    // A stored-vector query failure (for example a provider INVALID_ARGUMENT)
    // stays the answer unless the embedded-bytes fallback runs.
    let queryFailure: unknown = null;
    let rawMatches = input.imageId
      ? await port.vectorStore
          .queryById(photoVectorId(input.imageId), {
            entityKinds: ["photo"],
            topK,
          })
          .catch((error: unknown) => {
            queryFailure = error;
            return [];
          })
      : [];

    if (rawMatches.length === 0 && input.media) {
      queryFailure = null;
      const [vector] = await port.embedImages([input.media], {
        db,
        operation: "visualProductLookup",
        interactive: true,
      });
      if (vector) {
        rawMatches = await port.vectorStore.query(vector, {
          entityKinds: ["photo"],
          topK,
        });
      }
    }

    if (rawMatches.length === 0)
      return {
        matches: [],
        unavailable:
          queryFailure === null ? null : optionalAiUnavailable(queryFailure),
      };
    const excludeImageIds: ImageId[] = [
      ...(input.imageId ? [input.imageId] : []),
      ...(input.excludeImageIds ?? []),
    ];
    return {
      matches: await resolveVisualProductMatches(db, rawMatches, {
        excludeImageIds,
        excludeSourceHashes: input.excludeSourceHashes,
        minSimilarity: input.minSimilarity,
      }),
      unavailable: null,
    };
  } catch (error) {
    log.warn("Visual photo lookup unavailable; falling back", {
      error: getErrorMessage(error),
    });
    return { matches: [], unavailable: optionalAiUnavailable(error) };
  }
}

const VISUAL_GROUP_LOOKUP_IMAGE_LIMIT = 3;

/**
 * Look up visually similar catalog Products for a set of photo shortcodes (e.g. a
 * `photo_inventory` proposal group), merging up to 3 subject photos by keeping
 * the strongest visual similarity per Product.
 */
export async function findVisualProductMatchesForShortcodes(
  db: Database,
  shortcodes: readonly ImageShortcode[],
  port: VisualLookupPort = productionVisualLookupPort,
): Promise<{
  matches: ReadonlyMap<ProductId, number>;
  unavailable: OptionalAiUnavailable | null;
}> {
  if (!port.configured() || shortcodes.length === 0)
    return { matches: new Map(), unavailable: null };
  const images = await loadImagesForVisualLookup(db, shortcodes);
  if (images.length === 0) return { matches: new Map(), unavailable: null };

  const excludeImageIds = images.map((entry) => entry.id);
  const excludeSourceHashes = images
    .map((entry) => entry.sha256)
    .filter((hash): hash is string => hash !== null);

  const perImage = await Promise.all(
    images.slice(0, VISUAL_GROUP_LOOKUP_IMAGE_LIMIT).map((entry) =>
      findVisualProductMatches(
        db,
        {
          imageId: entry.id,
          excludeImageIds,
          excludeSourceHashes,
          topK: 15,
          minSimilarity: 0.6,
        },
        port,
      ),
    ),
  );

  const bestByProduct = new Map<ProductId, number>();
  for (const { matches } of perImage) {
    for (const match of matches) {
      const existing = bestByProduct.get(match.productId);
      if (existing === undefined || match.similarity > existing) {
        bestByProduct.set(match.productId, match.similarity);
      }
    }
  }
  return {
    matches: bestByProduct,
    unavailable:
      perImage.find((lookup) => lookup.unavailable)?.unavailable ?? null,
  };
}
