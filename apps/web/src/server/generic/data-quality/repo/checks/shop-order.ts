import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { purchase, shopOrder } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

import { hasHouseholdMember, hasLiveVendor } from "./account-evidence";

const load = qualityRecords("shopOrder", shopOrder, {
  source: shopOrder.source,
  purchaseId: shopOrder.linkedPurchaseId,
  vendorId: shopOrder.vendorId,
  activePurchase: related(
    purchase,
    (p) => sql`${p.id}=${outer(shopOrder.linkedPurchaseId)}`,
  ).exists(),
  activeVendor: hasLiveVendor(outer(shopOrder.vendorId)),
  member: hasHouseholdMember(outer(shopOrder.ledgerPartyId)),
});
const SHOP_ORDER_QUALITY_RULES_VERSION = 1;
// A parcel or mail lead can legitimately lack order details. Once a live
// relationship is asserted, validate it even for partial source records.
export const shopOrderChecks = defineStoredEntityChecks({
  entity: "shopOrder",
  table: shopOrder,
  rulesVersion: SHOP_ORDER_QUALITY_RULES_VERSION,
  load,
  facts: {
    member: "has household member",
    activePurchase: "has current purchase",
    activeVendor: "has current vendor",
  },
  checks: {
    shop_order_member: { pass: { member: true } },
    shop_order_purchase: {
      when: {
        any: [
          { source: shopOrderSource.enum.shopify },
          { purchaseId: present },
        ],
      },
      pass: { activePurchase: true },
    },
    shop_order_vendor: {
      when: {
        any: [{ source: shopOrderSource.enum.shopify }, { vendorId: present }],
      },
      pass: { activeVendor: true },
    },
  },
});
