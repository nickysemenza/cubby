import type { ImageId } from "@cubby/schemas/identifiers";
import { imageDescriptionConfirmationOwner } from "@cubby/schemas/image-processing";
import { and, eq } from "drizzle-orm";

import { refreshImageEvidence } from "~/domains/financial-transaction/server/repo/spending-predictions";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { image } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";

/** The Image lock fences confirmation against content replacement; inference never writes these columns. */
export async function confirmImageDescription(
  db: Database,
  input: {
    imageId: ImageId;
    contentHash: string;
    description: string;
    operationId: string;
    expectedEffectId: string | null;
  },
  actorUserId: string,
) {
  return withTransactionDatabase(db, async (tx) => {
    const [source] = await getDb(tx)
      .select()
      .from(image)
      .where(and(eq(image.id, input.imageId), notDeleted(image)))
      .for("update");
    if (!source || source.sha256 !== input.contentHash)
      throw new Error("Image evidence changed before confirmation");
    const current = imageDescriptionConfirmationOwner
      .nullable()
      .parse(source.descriptionConfirmationOwner);
    // A retried operation returns its own committed effect; a retry that lost
    // the race to a newer confirmation must not overwrite it.
    if (
      current?.effectId === input.operationId &&
      source.confirmedDescription !== null &&
      source.descriptionConfirmedAt
    )
      return {
        description: source.confirmedDescription,
        confirmedAt: source.descriptionConfirmedAt.toISOString(),
        owner: current,
      };
    if ((current?.effectId ?? null) !== input.expectedEffectId)
      throw new Error("Image description changed before confirmation");
    const owner = imageDescriptionConfirmationOwner.parse({
      kind: "member",
      effectId: input.operationId,
      actorUserId,
    });
    const confirmedAt = new Date();
    await getDb(tx)
      .update(image)
      .set({
        confirmedDescription: input.description,
        descriptionContentHash: input.contentHash,
        descriptionConfirmedAt: confirmedAt,
        descriptionConfirmationOwner: owner,
      })
      .where(eq(image.id, input.imageId));
    if (
      source.descriptionContentHash !== input.contentHash ||
      source.confirmedDescription !== input.description
    )
      await refreshImageEvidence(tx, input.imageId, "confirmation");
    await recordChange(tx, { kind: "source", categories: ["image"] });
    return {
      description: input.description,
      confirmedAt: confirmedAt.toISOString(),
      owner,
    };
  });
}
