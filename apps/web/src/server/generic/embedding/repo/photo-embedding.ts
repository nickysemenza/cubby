import {
  imageId,
  parseEntityId,
  type ImageId,
  type ImageShortcode,
  type ProductId,
} from "@cubby/schemas/identifiers";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries as unwrapDb,
  type RepositoryQueryTransaction as DrizzleTransaction,
} from "~/server/db/repository-access.boundary";
import { entityAttachment, image, product } from "~/server/db/schema";
import { parsePhotoVectorId } from "~/server/generic/embedding/repo/semantic/hash";

export interface PendingPhotoEmbeddingRow {
  id: ImageId;
  key: string;
  sha256: string;
  contentType: string;
}

export async function loadImagesForVisualLookup(
  db: Database | DrizzleTransaction,
  shortcodes: readonly ImageShortcode[],
): Promise<Array<{ id: ImageId; sha256: string | null }>> {
  const unique = [...new Set(shortcodes)];
  if (!unique.length) return [];
  const rows = await unwrapDb(db)
    .select({ id: image.id, shortcode: image.shortcode, sha256: image.sha256 })
    .from(image)
    .where(and(inArray(image.shortcode, unique), notDeleted(image)));
  const byShortcode = new Map(rows.map((row) => [row.shortcode, row]));
  return unique.flatMap((shortcode) => {
    const row = byShortcode.get(shortcode);
    return row
      ? [{ id: parseEntityId("image", row.id), sha256: row.sha256 }]
      : [];
  });
}

const MAX_PHOTO_EMBED_ATTEMPTS = 3;

/**
 * Live, uploaded, non-PDF Image rows whose multimodal visual vector is missing
 * or stale and whose durable retry budget has not been exhausted. Rows that
 * failed recently wait 6 hours before retrying so broken originals cannot
 * poison-pill newer photos across runs.
 */
export async function selectPendingPhotoEmbeddingBatch(
  db: Database | DrizzleTransaction,
  limit = 16,
): Promise<PendingPhotoEmbeddingRow[]> {
  const rows = await unwrapDb(db)
    .select({
      id: image.id,
      key: image.key,
      sha256: image.sha256,
      contentType: image.contentType,
    })
    .from(image)
    .where(
      and(
        notDeleted(image),
        eq(image.status, "UPLOADED"),
        ne(image.contentType, "application/pdf"),
        isNotNull(image.sha256),
        or(isNull(image.storageStatus), ne(image.storageStatus, "missing")),
        or(isNull(image.photoVectorHash), isNull(image.photoEmbeddedAt)),
        lt(image.photoEmbedAttempts, MAX_PHOTO_EMBED_ATTEMPTS),
        or(
          isNull(image.photoEmbedFailedAt),
          lt(image.photoEmbedFailedAt, sql`now() - interval '6 hours'`),
        ),
      ),
    )
    .orderBy(desc(image.updatedAt), asc(image.id))
    .limit(limit);
  return rows
    .filter(
      (row): row is typeof row & { sha256: string } => row.sha256 !== null,
    )
    .map((row) => ({
      ...row,
      id: parseEntityId("image", row.id),
    }));
}

/**
 * Record a failed photo-embedding attempt durably so the row backs off for 6h
 * and stops retrying after `MAX_PHOTO_EMBED_ATTEMPTS` without starving newer
 * photos behind it.
 */
export async function recordPhotoEmbeddingFailures(
  db: Database | DrizzleTransaction,
  entries: readonly { id: ImageId; sha256: string }[],
): Promise<number> {
  if (!entries.length) return 0;
  const updated = await unwrapDb(db).execute<{ id: string }>(sql`
    UPDATE "Image" i
    SET "photoEmbedAttempts" = i."photoEmbedAttempts" + 1,
        "photoEmbedFailedAt" = now()
    FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb) AS input(id uuid, sha256 text)
    WHERE i.id = input.id AND i.sha256 = input.sha256 AND ${notDeleted("i")}
    RETURNING i.id::text AS id
  `);
  return updated.rows.length;
}

/**
 * Optimistic CAS after upserting `photo:<imageId>` vectors: only marks rows
 * whose `sha256` still matches what was embedded and that remain live.
 */
export async function markImagesPhotoEmbedded(
  db: Database | DrizzleTransaction,
  entries: ReadonlyArray<{
    id: ImageId;
    sha256: string;
    photoVectorHash: string;
  }>,
): Promise<number> {
  if (!entries.length) return 0;
  const rows = await unwrapDb(db).execute<{ id: string }>(sql`
    UPDATE "Image" i
    SET "photoVectorHash" = input."photoVectorHash",
        "photoEmbeddedAt" = now(),
        "photoEmbedFailedAt" = NULL,
        "photoEmbedAttempts" = 0
    FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb)
      AS input(id uuid, sha256 text, "photoVectorHash" text)
    WHERE i.id = input.id
      AND i.sha256 = input.sha256
      AND ${notDeleted("i")}
    RETURNING i.id::text AS id
  `);
  return rows.rows.length;
}

export async function selectRetiredPhotoVectorTombstones(
  db: Database | DrizzleTransaction,
  limit = 100,
): Promise<ImageId[]> {
  const rows = await unwrapDb(db)
    .select({ id: image.id })
    .from(image)
    .where(and(isNotNull(image.deletedAt), isNotNull(image.photoEmbeddedAt)))
    .orderBy(asc(image.id))
    .limit(limit);
  return rows.map((row) => parseEntityId("image", row.id));
}

export async function clearRetiredPhotoVectorTombstones(
  db: Database | DrizzleTransaction,
  ids: readonly ImageId[],
): Promise<void> {
  if (!ids.length) return;
  await unwrapDb(db).execute(sql`
    UPDATE "Image"
    SET "photoEmbeddedAt" = NULL, "photoVectorHash" = NULL
    WHERE id = ANY(${uuidArrayParam(ids)})
      AND "deletedAt" IS NOT NULL
  `);
}

export interface VisualProductMatch {
  productId: ProductId;
  imageId: ImageId;
  similarity: number;
}

const liveIndexedPhoto = () =>
  and(
    notDeleted(image),
    eq(image.status, "UPLOADED"),
    isNotNull(image.photoVectorHash),
    ne(image.contentType, "application/pdf"),
    or(isNull(image.storageStatus), ne(image.storageStatus, "missing")),
  );

/**
 * Resolve `photo:<imageId>` Vectorize matches to live owning Products in Postgres.
 * Excludes self-matches by image ID and content `sha256`, ignores soft-deleted
 * images/attachments/products, and deduplicates by Product keeping the highest
 * visual similarity.
 */
export async function resolveVisualProductMatches(
  db: Database | DrizzleTransaction,
  matches: ReadonlyArray<{ id: string; similarity: number }>,
  options?: {
    excludeImageIds?: readonly ImageId[];
    excludeSourceHashes?: readonly string[];
    minSimilarity?: number;
  },
): Promise<VisualProductMatch[]> {
  const minSimilarity = options?.minSimilarity ?? 0.55;
  const scoreByImageId = new Map<ImageId, number>();
  for (const match of matches) {
    if (match.similarity < minSimilarity) continue;
    const imageId = parsePhotoVectorId(match.id);
    if (!imageId) continue;
    const existing = scoreByImageId.get(imageId);
    if (existing === undefined || match.similarity > existing) {
      scoreByImageId.set(imageId, match.similarity);
    }
  }
  const imageIds = [...scoreByImageId.keys()];
  if (!imageIds.length) return [];

  const excludeImageIds = new Set<string>(options?.excludeImageIds ?? []);
  const excludeHashes = new Set<string>(options?.excludeSourceHashes ?? []);

  const rows = await unwrapDb(db)
    .select({
      imageId: image.id,
      sha256: image.sha256,
      productId: product.id,
    })
    .from(image)
    .innerJoin(
      entityAttachment,
      and(
        eq(entityAttachment.imageId, image.id),
        notDeleted(entityAttachment),
        or(
          isNull(entityAttachment.purpose),
          eq(entityAttachment.purpose, "item"),
        ),
      ),
    )
    .innerJoin(
      product,
      and(eq(product.id, entityAttachment.entityId), notDeleted(product)),
    )
    .where(and(inArray(image.id, imageIds), liveIndexedPhoto()));

  const bestByProduct = new Map<ProductId, VisualProductMatch>();
  for (const row of rows) {
    if (excludeImageIds.has(row.imageId)) continue;
    if (row.sha256 && excludeHashes.has(row.sha256)) continue;
    const matchedImageId = imageId.parse(row.imageId);
    const similarity = scoreByImageId.get(matchedImageId);
    if (similarity === undefined) continue;
    const productId = parseEntityId("product", row.productId);
    const existing = bestByProduct.get(productId);
    if (!existing || similarity > existing.similarity) {
      bestByProduct.set(productId, {
        productId,
        imageId: matchedImageId,
        similarity,
      });
    }
  }

  return [...bestByProduct.values()].sort(
    (left, right) => right.similarity - left.similarity,
  );
}

/** Hydrate in Vectorize rank order, dropping stale slots and missing originals. */
export async function readMatchedPhotos(
  db: Database,
  matches: readonly { id: string; similarity: number }[],
) {
  const ranked = matches.flatMap((match) => {
    const id = parsePhotoVectorId(match.id);
    return id ? [{ id, similarity: match.similarity }] : [];
  });
  if (!ranked.length) return [];
  const rows = await unwrapDb(db)
    .select({
      id: image.id,
      shortcode: image.shortcode,
      filename: image.filename,
      key: image.key,
    })
    .from(image)
    .where(
      and(
        inArray(
          image.id,
          ranked.map((match) => match.id),
        ),
        liveIndexedPhoto(),
      ),
    );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ranked.flatMap(({ id, similarity }) => {
    const row = byId.get(id);
    return row
      ? [
          {
            id: row.shortcode,
            similarity,
            title: row.filename,
            imageUrl: getR2PublicUrl(row.key),
          },
        ]
      : [];
  });
}
