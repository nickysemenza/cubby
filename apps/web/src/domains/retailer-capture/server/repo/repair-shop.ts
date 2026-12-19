import type { PurchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, vendor, shipment, shopOrder } from "~/server/db/schema";

import { approvalScope } from "../policy/domain-scope";
import type { CaptureMember } from "./grants";
import { observedTrackingLabels } from "./order-tracking";
import {
  memberOwnsPurchase,
  purchaseOrderKey,
  purchaseWindow,
} from "./purchase-scope";
import { completedObservations } from "./repair-receipt";

export async function repairShopScope(
  db: Database,
  member: CaptureMember,
  target: Exclude<PurchaseRepairRunInput, { targetKind: "product" }>,
  id: RunId,
  dispatch: string,
  allowed: (host: string) => boolean,
) {
  const account = target.targetKind === "vendor_account" ? target : null;
  const q = repositoryQueries(db);
  const scope = and(
    memberOwnsPurchase(member),
    notDeleted(purchase),
    notDeleted(vendor),
    eq(purchase.lifecycleDisposition, "active"),
    target.targetKind === "vendor_account"
      ? and(
          eq(
            purchase.vendorAccountId,
            parseEntityId("vendorAccount", target.vendorAccountId),
          ),
          eq(purchase.vendorId, parseEntityId("vendor", target.vendorId)),
          purchaseWindow(target.reconciliation),
          target.focusPurchaseShortcodes?.length
            ? inArray(purchase.shortcode, target.focusPurchaseShortcodes)
            : undefined,
        )
      : eq(purchase.id, parseEntityId("purchase", target.purchaseId)),
  );
  const rows = await q
    .select({
      name: vendor.name,
      website: vendor.website,
      orderId: purchaseOrderKey,
      number: shipment.trackingNumber,
    })
    .from(purchase)
    .innerJoin(vendor, eq(purchase.vendorId, vendor.id))
    .leftJoin(
      shipment,
      and(eq(shipment.purchaseId, purchase.id), notDeleted(shipment)),
    )
    .where(scope);
  const seller = rows[0];
  if (!seller?.name || seller.name.length > 200) return null;
  const domains: string[] = [];
  const host = seller.website && URL.parse(seller.website)?.hostname;
  if (host && approvalScope(host, { deniedDomains: [] }))
    domains.push(host.replace(/^www\./u, ""));
  const linked = await q
    .selectDistinct({ shopId: shopOrder.shopifyShopId })
    .from(purchase)
    .innerJoin(vendor, eq(purchase.vendorId, vendor.id))
    .innerJoin(shopOrder, eq(shopOrder.linkedPurchaseId, purchase.id))
    .where(
      and(
        scope,
        eq(shopOrder.ledgerPartyId, member.ledgerPartyId),
        notDeleted(shopOrder),
      ),
    );
  const shopIds = linked.flatMap((row) => (row.shopId ? [row.shopId] : []));
  if (!domains.length && !shopIds.length) return null;
  const focus = account?.focusOrderIds?.map((value) =>
    value.replace(/^#\s*/u, "").toUpperCase(),
  );
  const keys = new Set(
    rows
      .map((row) => row.orderId)
      .filter((key) => key && (!focus?.length || focus.includes(key))),
  );
  const labels = rows.flatMap(({ orderId, number }) =>
    keys.has(orderId) && number ? [{ orderId, number }] : [],
  );
  const pages = await completedObservations(db, id, dispatch);
  for (const { key, number } of observedTrackingLabels(
    pages,
    account?.reconciliation,
    (url) => allowed(new URL(url).hostname),
  ).values()) {
    if (keys.has(key)) labels.push({ orderId: key, number });
  }
  if (!labels.length) return null;
  return {
    dispatch,
    partyId: member.ledgerPartyId,
    query: seller.name,
    domains,
    shopIds,
    labels,
  };
}
