import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, asc, inArray } from "drizzle-orm";

import { product } from "~/server/db/generated/identity-storage-tables.gen";
import { notDeleted } from "~/server/db/helpers/predicates";
import type { RepositoryQueryTransaction } from "~/server/db/repository-access.boundary";
import { lockExternalIdentifierParents } from "~/server/generic/entity-links/repo/entity-external-ids";

/** Product merge and replacement both lock the payload before the identity parent. */
export async function lockProductIdentifierParents(
  tx: RepositoryQueryTransaction,
  owners: readonly { entityId: string; entityKind: "product" }[],
): Promise<void> {
  const productIds = [
    ...new Set(owners.map((owner) => parseEntityId("product", owner.entityId))),
  ];
  if (!productIds.length) return;
  const locked = await tx
    .select({ id: product.id })
    .from(product)
    .where(and(inArray(product.id, productIds), notDeleted(product)))
    .orderBy(asc(product.id))
    .for("update");
  if (locked.length !== productIds.length)
    throw new Error("Product identifier owner is no longer live.");
  await lockExternalIdentifierParents(tx, owners);
}
