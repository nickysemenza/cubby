import {
  purchaseRepairContextMcpResult,
  REPAIR_CONTEXT_MAX_BYTES,
} from "@cubby/schemas/purchase-agent-services";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { z } from "zod";

import { createAppError } from "~/server/errors/app-error";

type Context = z.output<typeof purchaseRepairContextMcpResult>;
type Cursor = Context["nextEvidence"];
const encoder = new TextEncoder();
const bytes = (value: unknown) =>
  encoder.encode(JSON.stringify(value)).byteLength;
// The direct Pi tool renders one JSON line. Keep ordinary pages below
// Pi's 50 KiB default, even when a script is unavailable.
const pageBytes = 44 * 1024;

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

// Notes and other order fields repeat on every evidence page. Keep a
// prefix of complete orders when these fields alone crowd out the evidence.
function fitAccountIndex(context: Context) {
  const account = context.vendorAccount;
  if (!account) return context;
  let page = context;
  let size = account.purchases.length;
  while (size > 1 && bytes(sliceEvidence(page, 0, 0).result) > pageBytes / 2) {
    size = Math.ceil(size / 2);
    const purchases = account.purchases.slice(0, size);
    page = {
      ...context,
      vendorAccount: {
        ...account,
        purchases,
        nextAfterPurchase: purchases.at(-1)!.shortcode,
        remainingPurchases:
          (account.remainingPurchases ?? 0) + account.purchases.length - size,
        knownOrderIds: [
          ...new Set(
            purchases.flatMap((row) =>
              row.orderId?.trim() ? [row.orderId.trim()] : [],
            ),
          ),
        ],
        savedOrderUrls: [
          ...new Set(
            purchases.flatMap((row) =>
              row.locatorDetailUrl ? [row.locatorDetailUrl] : [],
            ),
          ),
        ],
      },
    };
  }
  return page;
}

export async function repairContextPage(
  raw: Context,
  cursor?: Cursor,
): Promise<Context> {
  // Strip private IDs before measuring or hashing. Every continuation goes
  // through the normal Run authorization and current ownership checks.
  const context = fitAccountIndex(purchaseRepairContextMcpResult.parse(raw));
  const encoded = JSON.stringify(context);
  if (!cursor && encoder.encode(encoded).byteLength <= pageBytes)
    return context;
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
      "RUN_CONTROL_REFUSED",
      "The evidence changed. Restart this purchase page.",
    );
  const page = (end: number) => ({
    ...sliceEvidence(context, start, end).result,
    ...(end < count && { nextEvidence: { revision, offset: end } }),
  });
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
