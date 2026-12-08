import type { ImageId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, sql } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { entityAttachment, productCoverLookup } from "~/server/db/schema";

export const GALLERY_CHANGED_MESSAGE =
  "The Product's gallery was edited before its cover arrived";

/**
 * Deleting an Image erases its Product attachment rows, tombstones included,
 * so the gallery fingerprint alone cannot see an add-then-remove. The delete
 * records that explicit gallery intent here, before the rows go.
 */
export async function cancelCoverLookupsForDeletedImages(
  tx: DrizzleTransaction,
  imageIds: readonly ImageId[],
): Promise<void> {
  if (imageIds.length === 0) return;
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
          tx
            .select({ productId: entityAttachment.entityId })
            .from(entityAttachment)
            .where(
              and(
                inArray(entityAttachment.imageId, [...imageIds]),
                eq(entityAttachment.entityKind, "product"),
              ),
            ),
        ),
      ),
    );
}
