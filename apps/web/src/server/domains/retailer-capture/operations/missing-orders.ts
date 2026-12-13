import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
  type BrowserMissingOrdersInput,
  type BrowserMissingOrdersOut,
} from "@cubby/schemas/browser-companion";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";
import { purchase } from "~/server/generated/entity-table-definitions.gen";

import { orderDetailUrl, vendorDomainsOf } from "../policy/browser-policy";
import { memberAccounts, type CaptureMember } from "../repo/grants";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { readPurchaseStates } from "../repo/purchase-state";

/**
 * Which visible order ids Cubby lacks for this member, read statelessly: the
 * submitted list is checked against the member's observations and Purchases
 * at the page's vendor and its sibling retailer, then discarded. Only orders
 * whose detail page Cubby can construct itself are returned.
 */
export async function findMissingOrders(
  db: Database,
  member: CaptureMember,
  input: BrowserMissingOrdersInput,
): Promise<BrowserMissingOrdersOut> {
  const domain = normalizeBrowserDomain(input.vendorDomain);
  if (!domain) return { missingOrders: [] };
  const accounts = (await memberAccounts(db, member)).filter((row) =>
    vendorDomainsOf(row).some(
      (vendorDomain) =>
        browserHostMatchesDomain(domain, vendorDomain) ||
        browserHostMatchesDomain(vendorDomain, domain),
    ),
  );
  if (accounts.length !== 1) return { missingOrders: [] };
  const account = accounts[0]!;
  const domains = vendorDomainsOf(account);
  const orderIds = [...new Set(input.orderIds)].filter(
    (orderId) => orderDetailUrl(domains, orderId) !== null,
  );
  if (!orderIds.length) return { missingOrders: [] };

  const vendorIds = [
    parseEntityId("vendor", account.vendorId),
    ...(await loadSiblingVendorIds(db, account.vendorId)),
  ];
  const q = repositoryQueries(db);
  const keyToOrder = new Map(
    vendorIds.flatMap((vendorId) =>
      orderIds.map((orderId) => [
        sourceOrderKey({ vendorId, orderId }),
        orderId,
      ]),
    ),
  );
  const [observed, purchases] = await Promise.all([
    q
      .select({ orderKey: sourceOrderObservation.orderKey })
      .from(sourceOrderObservation)
      .where(
        and(
          eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
          inArray(sourceOrderObservation.orderKey, [...keyToOrder.keys()]),
        ),
      ),
    q
      .select({ id: purchase.id, orderId: purchase.orderId })
      .from(purchase)
      .where(
        and(
          inArray(purchase.orderId, orderIds),
          inArray(purchase.vendorId, vendorIds),
          isNull(purchase.deletedAt),
          memberOwnsPurchase(member),
        ),
      ),
  ]);
  const observedOrders = new Set(
    observed.flatMap((row) => {
      const orderId = keyToOrder.get(row.orderKey);
      return orderId ? [orderId] : [];
    }),
  );
  const states = await readPurchaseStates(
    db,
    purchases.map((row) => row.id),
  );
  const purchaseByOrder = new Map<string, string[]>();
  for (const row of purchases) {
    if (!row.orderId) continue;
    purchaseByOrder.set(row.orderId, [
      ...(purchaseByOrder.get(row.orderId) ?? []),
      row.id,
    ]);
  }
  return {
    missingOrders: orderIds.flatMap((orderId) => {
      if (observedOrders.has(orderId)) return [];
      const ids = purchaseByOrder.get(orderId) ?? [];
      const reason =
        ids.length === 0
          ? ("not_captured" as const)
          : ids.some((id) => states.get(id)?.itemized)
            ? null
            : ("not_itemized" as const);
      return reason
        ? [{ orderId, detailUrl: orderDetailUrl(domains, orderId)!, reason }]
        : [];
    }),
  };
}
