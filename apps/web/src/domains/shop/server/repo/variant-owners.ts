import { and, eq, inArray } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityExternalId, product } from "~/server/db/schema";

/** Shop can learn a variant through more than one source. Repeated
 * references to one Product agree. Different live owners are a conflict. */
export async function loadVariantOwners(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  const owners = new Map<
    string,
    Pick<typeof product.$inferSelect, "id" | "shortcode" | "name"> | null
  >();
  if (!ids.length) return owners;
  const hits = await unwrapDb(db)
    .select({
      variantId: entityExternalId.externalId,
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
    })
    .from(entityExternalId)
    .innerJoin(product, eq(product.id, entityExternalId.entityId))
    .where(
      and(
        eq(entityExternalId.entityKind, "product"),
        eq(entityExternalId.kind, "item_number"),
        inArray(entityExternalId.externalId, [...new Set(ids)]),
        notDeleted(entityExternalId),
        notDeleted(product),
      ),
    );
  for (const hit of hits) {
    const previous = owners.get(hit.variantId);
    owners.set(
      hit.variantId,
      previous === undefined || previous?.id === hit.id ? hit : null,
    );
  }
  return owners;
}
