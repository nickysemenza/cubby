import { and, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityAttachment, image, product } from "~/server/db/schema";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

// Match the Product writer's lock order. The image may survive a detach on
// another owner and the same attachment row can be revived later.
export async function coverRevision(
  db: Database,
  productCode: string,
  imageCode: string,
) {
  const q = repositoryQueries(db);
  const [owner] = await q
    .select({ id: product.id })
    .from(product)
    .where(and(eq(product.shortcode, productCode), notDeleted(product)))
    .for("no key update")
    .limit(1);
  if (!owner) return null;
  const [row] = await q
    .select({
      id: entityAttachment.id,
      imageId: image.id,
      purpose: entityAttachment.purpose,
      sortOrder: entityAttachment.sortOrder,
      updated: sql<string>`extract(epoch from ${entityAttachment.updatedAt})::text`,
    })
    .from(entityAttachment)
    .innerJoin(image, eq(image.id, entityAttachment.imageId))
    .where(
      and(
        eq(entityAttachment.entityId, owner.id),
        eq(entityAttachment.entityKind, "product"),
        eq(entityAttachment.role, "attachment"),
        eq(image.shortcode, imageCode),
        notDeleted(image),
        notDeleted(entityAttachment),
      ),
    )
    .for("no key update", { of: entityAttachment })
    .limit(1);
  return row ? sha256CanonicalJson(["productAttachment", owner.id, row]) : null;
}

export async function coverReceipt(
  db: Database,
  productCode: string,
  imageCode: string,
) {
  const attachmentRevision = await coverRevision(db, productCode, imageCode);
  if (!attachmentRevision)
    throw new Error("The new cover attachment could not be verified.");
  return { attachedImageShortcode: imageCode, attachmentRevision };
}
