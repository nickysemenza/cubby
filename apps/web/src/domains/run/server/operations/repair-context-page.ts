import { purchaseShortcode } from "@cubby/schemas/identifiers";
import {
  purchaseRepairContextMcpResult,
  REPAIR_CONTEXT_MAX_BYTES,
} from "@cubby/schemas/purchase-agent-services";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { z } from "zod";

import { repairPageBytes } from "~/domains/retailer-capture/server/policy/repair-account-index";
import { createAppError } from "~/server/errors/app-error";

type Context = z.output<typeof purchaseRepairContextMcpResult>;
type Cursor = Context["nextEvidence"];
const encoder = new TextEncoder();
const bytes = (value: unknown) =>
  encoder.encode(JSON.stringify(value)).byteLength;
// Keep the order index and navigation stable. Only the evidence collections
// advance. Split long timelines at event boundaries, repeating parcel identity.
function sliceEvidence(context: Context, start: number, end: number) {
  let index = 0;
  function take<T>(rows: T[]) {
    const base = index;
    index += rows.length;
    return rows.slice(Math.max(0, start - base), Math.max(0, end - base));
  }
  function order(
    row: NonNullable<Context["vendorAccount"]>["purchases"][number],
  ) {
    const shipments = row.shipments.flatMap((parcel) => {
      if (!parcel.events.length && !parcel.items.length) return take([parcel]);
      const events = take(parcel.events);
      const items = take(parcel.items);
      return events.length || items.length
        ? [{ ...parcel, events, items }]
        : [];
    });
    return {
      ...row,
      shipments,
      expenses: take(row.expenses),
      products: row.products.flatMap((product) => {
        if (!product.identifiers.length) return take([product]);
        const identifiers = take(product.identifiers);
        return identifiers.length ? [{ ...product, identifiers }] : [];
      }),
      linkedTransactions: take(row.linkedTransactions),
      emails: take(row.emails),
      shopOrders: take(row.shopOrders),
    };
  }
  const account = context.vendorAccount;
  const single = context.purchase;
  const result = {
    ...context,
    product: context.product && {
      ...context.product,
      listingUrls: take(context.product.listingUrls),
      externalIds: take(context.product.externalIds),
    },
    vendorAccount: account && {
      ...account,
      // Each purchase keeps its primary destination. Page the full set of
      // saved links alongside other evidence instead of repeating it.
      savedOrderUrls: take(account.savedOrderUrls),
      ...(account.unassignedOrders && {
        unassignedOrders: take(account.unassignedOrders),
      }),
      ...(account.unlinkedReceipts && {
        unlinkedReceipts: take(account.unlinkedReceipts),
      }),
      ...(account.unassignedBookings && {
        unassignedBookings: take(account.unassignedBookings),
      }),
      purchases: account.purchases.map(order),
      catalogCandidates: take(account.catalogCandidates),
    },
    purchase: single && {
      ...order(single),
      catalogCandidates: take(single.catalogCandidates),
    },
  };
  return { result, count: index };
}

export async function repairContextPage(
  raw: Context,
  cursor?: Cursor,
  afterPurchase?: string,
  surface: "direct" | "script" = "direct",
): Promise<Context> {
  // A script projects its own short answer. Fit more evidence in the existing
  // tool budget without changing which purchases or cursor offsets it sees.
  const pageBytes =
    surface === "script" ? REPAIR_CONTEXT_MAX_BYTES : repairPageBytes;
  // Strip private IDs before measuring or hashing. Every continuation goes
  // through the normal Run authorization and current ownership checks.
  const context = purchaseRepairContextMcpResult.parse(raw);
  // Measure the actual response including its next request. The cursor
  // digest covers only saved facts, never the cursor it produces.
  const account = context.vendorAccount;
  function continuation(evidenceCursor?: Cursor) {
    const after = evidenceCursor ? afterPurchase : account?.nextAfterPurchase;
    if (!evidenceCursor && !after) return {};
    return {
      nextSelection: {
        ...(account?.filteredOrderNumbers && {
          orderNumbers: account.filteredOrderNumbers,
        }),
        ...(account?.accountRevision && {
          accountRevision: account.accountRevision,
        }),
        ...(after && { afterPurchase: purchaseShortcode.parse(after) }),
        ...(evidenceCursor && { evidenceCursor }),
      },
    };
  }
  const complete = { ...context, ...continuation() };
  if (!cursor && bytes(complete) <= pageBytes) return complete;
  const encoded = JSON.stringify(context);
  // Earlier account cursors counted evidence without saved destinations.
  const revision = await sha256Hex(
    context.vendorAccount?.savedOrderUrls.length
      ? "account-urls:" + encoded
      : encoded,
  );
  const start = cursor?.offset ?? 0;
  const { count, result: fixed } = sliceEvidence(context, 0, 0);
  // Leave room for evidence even when a single order's repeated fields
  // fill the ordinary page. Otherwise each URL costs an entire round trip.
  const limit = Math.min(
    REPAIR_CONTEXT_MAX_BYTES,
    Math.max(pageBytes, bytes(fixed) + pageBytes / 2),
  );
  if (cursor && (cursor.revision !== revision || start >= count))
    throw createAppError(
      "REPAIR_EVIDENCE_CHANGED",
      "The evidence changed. Restart this purchase page.",
    );
  const page = (end: number) => {
    const nextEvidence = end < count ? { revision, offset: end } : undefined;
    return {
      ...sliceEvidence(context, start, end).result,
      ...(nextEvidence && { nextEvidence }),
      ...continuation(nextEvidence),
    };
  };
  let low = start;
  let high = count;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(page(mid)) <= limit) low = mid;
    else high = mid - 1;
  }
  if (low === start) {
    // One unsplittable record or field may exceed the normal page size.
    // Return only that row and the cursor under the tool's hard ceiling.
    const single = page(Math.min(start + 1, count));
    if (bytes(single) <= REPAIR_CONTEXT_MAX_BYTES) return single;
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "An individual record exceeds the evidence page limit.",
    );
  }
  return page(low);
}
