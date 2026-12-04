import {
  searchableEntityIdSchema,
  searchableEntitySchema,
  type DocumentSearchHit,
  type DocumentSearchOwner,
  type SearchableEntity,
} from "@cubby/schemas/search";
import { and, asc, eq, inArray } from "drizzle-orm";

import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { entityAttachment, image } from "~/server/db/schema";
import { lookupEntityReferences } from "~/server/generic/shortcode/repo/shortcode-resolver";

export interface ResolvedDocumentRecord {
  key: string;
  id: DocumentSearchHit["id"];
  filename: string;
  url: string;
  owner: DocumentSearchOwner | null;
}

/**
 * Resolve R2 object keys returned by Cloudflare AI Search against live Postgres
 * `Image` and `EntityAttachment` records. Soft-deleted PDFs and detached or
 * soft-deleted owners are excluded at read time; R2 metadata is never trusted
 * for ownership.
 */
export async function resolveDocumentSearchKeys(
  db: Database,
  keys: readonly string[],
): Promise<Map<string, ResolvedDocumentRecord>> {
  const uniqueKeys = [...new Set(keys)].filter(Boolean);
  if (!uniqueKeys.length) return new Map();

  const images = await unwrapDb(db)
    .select({
      id: image.id,
      shortcode: image.shortcode,
      key: image.key,
      filename: image.filename,
    })
    .from(image)
    .where(
      and(
        inArray(image.key, uniqueKeys),
        notDeleted(image),
        eq(image.status, "UPLOADED"),
        eq(image.contentType, "application/pdf"),
      ),
    );
  if (!images.length) return new Map();

  const imageIds = images.map((row) => row.id);
  const attachments = await unwrapDb(db)
    .select({
      imageId: entityAttachment.imageId,
      entityKind: entityAttachment.entityKind,
      entityId: entityAttachment.entityId,
    })
    .from(entityAttachment)
    .where(
      and(
        inArray(entityAttachment.imageId, imageIds),
        notDeleted(entityAttachment),
      ),
    )
    .orderBy(asc(entityAttachment.sortOrder), asc(entityAttachment.id));

  const idsByKind = new Map<SearchableEntity, string[]>();
  for (const row of attachments) {
    const kind = searchableEntitySchema.safeParse(row.entityKind);
    if (!kind.success) continue;
    const list = idsByKind.get(kind.data) ?? [];
    list.push(row.entityId);
    idsByKind.set(kind.data, list);
  }

  const referencesByKind = new Map<
    SearchableEntity,
    Map<string, { id: string; name: string | null }>
  >();
  await Promise.all(
    [...idsByKind].map(async ([kind, ids]) => {
      const refs = await lookupEntityReferences(db, kind, ids);
      referencesByKind.set(kind, refs);
    }),
  );

  const ownerByImageId = new Map<string, DocumentSearchOwner>();
  for (const row of attachments) {
    if (ownerByImageId.has(row.imageId)) continue;
    const kind = searchableEntitySchema.safeParse(row.entityKind);
    if (!kind.success) continue;
    const liveOwner = referencesByKind.get(kind.data)?.get(row.entityId);
    if (!liveOwner) continue;
    const id = searchableEntityIdSchema.safeParse(liveOwner.id);
    if (!id.success) continue;
    ownerByImageId.set(row.imageId, {
      entityKind: kind.data,
      id: id.data,
      title: liveOwner.name ?? id.data,
    });
  }

  const resolved = new Map<string, ResolvedDocumentRecord>();
  for (const row of images) {
    const id = searchableEntityIdSchema.safeParse(row.shortcode);
    if (!id.success) continue;
    resolved.set(row.key, {
      key: row.key,
      id: id.data,
      filename: row.filename,
      url: getR2PublicUrl(row.key),
      owner: ownerByImageId.get(row.id) ?? null,
    });
  }
  return resolved;
}
