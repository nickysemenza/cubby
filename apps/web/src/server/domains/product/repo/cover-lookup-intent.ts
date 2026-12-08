import type { ImageId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import {
  entityAttachment,
  entityHiddenImage,
  entityImagePreference,
  productCoverLookup,
} from "~/server/db/schema";

export const GALLERY_CHANGED_MESSAGE =
  "The Product's gallery was edited before its cover arrived";

/**
 * Deleting an Image erases its Product attachment, cover-preference and
 * hidden-image rows, so the gallery fingerprint alone cannot see an
 * add-then-remove. The delete records that explicit gallery intent here,
 * before the rows go. Requests lock in `productId` order so two multi-image
 * deletes cannot take the same requests in opposite orders.
 */
export async function cancelCoverLookupsForDeletedImages(
  tx: DrizzleTransaction,
  imageIds: readonly ImageId[],
): Promise<void> {
  if (imageIds.length === 0) return;
  const ids = [...imageIds];
  const referencing = or(
    inArray(
      productCoverLookup.productId,
      tx
        .select({ productId: entityAttachment.entityId })
        .from(entityAttachment)
        .where(
          and(
            inArray(entityAttachment.imageId, ids),
            eq(entityAttachment.entityKind, "product"),
          ),
        ),
    ),
    inArray(
      productCoverLookup.productId,
      tx
        .select({ productId: entityImagePreference.entityId })
        .from(entityImagePreference)
        .where(
          and(
            inArray(entityImagePreference.coverImageId, ids),
            eq(entityImagePreference.entityKind, "product"),
          ),
        ),
    ),
    inArray(
      productCoverLookup.productId,
      tx
        .select({ productId: entityHiddenImage.entityId })
        .from(entityHiddenImage)
        .where(
          and(
            inArray(entityHiddenImage.imageId, ids),
            eq(entityHiddenImage.entityKind, "product"),
          ),
        ),
    ),
  );
  const pending = await tx
    .select({ productId: productCoverLookup.productId })
    .from(productCoverLookup)
    .where(and(eq(productCoverLookup.status, "pending"), referencing))
    .orderBy(asc(productCoverLookup.productId))
    .for("update");
  if (pending.length === 0) return;
  await tx
    .update(productCoverLookup)
    .set({
      status: "cancelled",
      lastError: GALLERY_CHANGED_MESSAGE,
      nextAttemptAt: null,
      completedAt: sql`now()`,
    })
    .where(
      and(
        eq(productCoverLookup.status, "pending"),
        inArray(
          productCoverLookup.productId,
          pending.map((row) => row.productId),
        ),
      ),
    );
}
