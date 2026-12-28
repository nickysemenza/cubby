import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { ledgerParty, product, wishlistItem } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadWishlistItemQualityRecords = qualityRecords(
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

export const wishlistItemChecks = defineStoredEntityChecks({
  entity: "wishlistItem",
  table: wishlistItem,
  rulesVersion: WISHLIST_ITEM_QUALITY_RULES_VERSION,
  load: loadWishlistItemQualityRecords,
  facts: {
    activeProduct: "has current product",
    activeParty: "has household member",
  },
  checks: {
    wishlist_item_product: { pass: { activeProduct: true } },
    wishlist_item_party: { pass: { activeParty: true } },
  },
});
