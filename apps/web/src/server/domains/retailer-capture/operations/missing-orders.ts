import {
  normalizeBrowserDomain,
  type BrowserMissingOrdersInput,
  type BrowserMissingOrdersOut,
  type BrowserOrderClassification,
} from "@cubby/schemas/browser-companion";

import type { Database } from "~/server/db";
import { normalizeOrderKey } from "~/server/domains/purchase-money/repo/order-identity";

import type { CaptureMember } from "../repo/grants";
import {
  classifyOrder,
  findMemberPurchasesByOrder,
  heldOrderKeys,
  observedOrderKeys,
} from "../repo/order-memory";
import { resolveStoreVendor } from "../repo/store-resolver";

const empty: BrowserMissingOrdersOut = {
  vendor: null,
  items: [],
  missingOrderIds: [],
  unitemizedOrderIds: [],
  enrichableOrderIds: [],
  heldOrderIds: [],
};

/**
 * What Cubby still needs for each order number visible on any store's order
 * list, read statelessly: the page's host resolves its Vendor through the
 * shared store resolver, each id is compared normalized against the member's
 * Purchases, observations and holds at that Vendor and its sibling retailer,
 * and the list is discarded. Detail URLs never leave the extension. An id
 * two Purchases claim is left out rather than guessed.
 */
export async function findMissingOrders(
  db: Database,
  member: CaptureMember,
  input: BrowserMissingOrdersInput,
): Promise<BrowserMissingOrdersOut> {
  const host = normalizeBrowserDomain(input.url ?? input.hostname ?? "");
  if (!host) return empty;
  const store = await resolveStoreVendor(db, member, host);
  if (store.kind !== "resolved") return empty;
  const { vendorIds } = store.vendor;
  const submitted = new Map<string, string>();
  for (const raw of input.orderIds) {
    const orderId = raw.trim();
    const key = normalizeOrderKey(orderId);
    if (key && !submitted.has(key)) submitted.set(key, orderId);
  }
  const keys = [...submitted.keys()];
  const [purchases, held, observed] = await Promise.all([
    findMemberPurchasesByOrder(db, member, vendorIds, keys),
    heldOrderKeys(db, member, vendorIds),
    observedOrderKeys(db, member, vendorIds, keys),
  ]);
  const items: BrowserOrderClassification[] = [];
  for (const [key, orderId] of submitted) {
    const found = purchases.get(key) ?? [];
    const status = classifyOrder({
      purchases: found,
      held: held.has(key),
      observed: observed.has(key),
    });
    if (status === "ambiguous") continue;
    const only = found[0];
    items.push({
      orderId,
      status: only && held.has(key) ? "held" : status,
      purchaseShortcode: only?.shortcode ?? null,
      unlinkedItemCount: only ? only.state.unlinkedItemCount : null,
      missingCoverCount: only ? only.state.missingCoverCount : null,
    });
  }
  const idsWith = (status: BrowserOrderClassification["status"]) =>
    items.filter((item) => item.status === status).map((item) => item.orderId);
  return {
    vendor: {
      vendorId: store.vendor.vendorShortcode,
      vendorName: store.vendor.vendorName,
    },
    items,
    missingOrderIds: idsWith("missing"),
    unitemizedOrderIds: idsWith("unitemized"),
    enrichableOrderIds: idsWith("needs_enrichment"),
    heldOrderIds: idsWith("held"),
  };
}
