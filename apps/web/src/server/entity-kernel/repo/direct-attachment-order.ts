import { and, asc, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, image, purchase } from "~/server/db/schema";

export const directAttachmentOrder = [
  asc(entityAttachment.entityId),
  asc(entityAttachment.sortOrder),
  asc(entityAttachment.createdAt),
  asc(image.id),
];

/** The order shown by detail, read while the Purchase row and money gate are held. */
export async function readPurchaseAttachmentOrder(
  db: Database,
  shortcode: string,
) {
  const client = unwrapDb(db);
  const owner = client
    .select({ id: purchase.id })
    .from(purchase)
    .where(eq(purchase.shortcode, shortcode));
  const rows = await client
    .select({ id: image.shortcode })
    .from(entityAttachment)
    .innerJoin(image, eq(image.id, entityAttachment.imageId))
    .where(
      and(
        inArray(entityAttachment.entityId, owner),
        notDeleted(entityAttachment),
        notDeleted(image),
      ),
    )
    .orderBy(...directAttachmentOrder);
  return rows.map(({ id }) => id);
}
