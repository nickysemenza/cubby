import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { ledgerParty, product, wishlistItem } from "~/server/db/schema";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadWishlistItemQualityRecords = qualityCheck.records(
  "wishlistItem",
  wishlistItem,
  {
    activeProduct: related(
      product,
      (p) => sql`${p.id}=${outer(wishlistItem.productId)}`,
    ).exists(),
    activeParty: related(
      ledgerParty,
      (p) => sql`${p.id}=${outer(wishlistItem.ledgerPartyId)}`,
    ).exists(),
  },
);

/** Bump when the rules or their declared scoring metadata change. */
const WISHLIST_ITEM_QUALITY_RULES_VERSION = 1;

type WishlistItemQualityRecord = Awaited<
  ReturnType<typeof loadWishlistItemQualityRecords>
>[number];

export const wishlistItemChecks = defineStoredEntityChecks({
  entity: "wishlistItem",
  table: wishlistItem,
  rulesVersion: WISHLIST_ITEM_QUALITY_RULES_VERSION,
  load: loadWishlistItemQualityRecords,
  checks: {
    wishlist_item_product: qualityCheck.observed<WishlistItemQualityRecord>(
      (record) => record.activeProduct,
    ),
    wishlist_item_party: qualityCheck.observed<WishlistItemQualityRecord>(
      (record) => record.activeParty,
    ),
  },
});
