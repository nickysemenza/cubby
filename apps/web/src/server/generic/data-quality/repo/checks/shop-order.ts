import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { ledgerParty, purchase, shopOrder, vendor } from "~/server/db/schema";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const load = qualityCheck.records("shopOrder", shopOrder, {
  source: shopOrder.source,
  purchaseId: shopOrder.linkedPurchaseId,
  vendorId: shopOrder.vendorId,
  activePurchase: related(
    purchase,
    (p) => sql`${p.id}=${outer(shopOrder.linkedPurchaseId)}`,
  ).exists(),
  activeVendor: related(
    vendor,
    (v) => sql`${v.id}=${outer(shopOrder.vendorId)}`,
  ).exists(),
  member: related(
    ledgerParty,
    (p) =>
      sql`${p.id}=${outer(shopOrder.ledgerPartyId)} AND ${p.kind}=${ledgerPartyKind.enum.member}`,
  ).exists(),
});
const SHOP_ORDER_QUALITY_RULES_VERSION = 1;
type Order = Awaited<ReturnType<typeof load>>[number];
const observed = qualityCheck.observed<Order>;
const fullOrder = (row: Order) => row.source === shopOrderSource.enum.shopify;

// A parcel or mail lead can legitimately lack order details. Once a live
// relationship is asserted, validate it even for partial source records.
export const shopOrderChecks = defineStoredEntityChecks({
  entity: "shopOrder",
  table: shopOrder,
  rulesVersion: SHOP_ORDER_QUALITY_RULES_VERSION,
  load,
  checks: {
    shop_order_member: observed((row) => row.member),
    shop_order_purchase: qualityCheck.when(
      (row: Order) => fullOrder(row) || row.purchaseId !== null,
      observed((row) => row.activePurchase),
    ),
    shop_order_vendor: qualityCheck.when(
      (row: Order) => fullOrder(row) || row.vendorId !== null,
      observed((row) => row.activeVendor),
    ),
    shoporder_display_image: qualityCheck.when(
      (row: Order) =>
        fullOrder(row) || row.purchaseId !== null || row.vendorId !== null,
      qualityCheck.hasImage,
    ),
  },
});
