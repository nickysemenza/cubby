import { shopifyVariantId } from "@cubby/schemas/product";

type ShopLine = {
  id?: string | number | null;
  variant_id?: string | number | null;
  item?: { id?: string | number | null } | null;
};

/** Product and line IDs can coexist with a variant. Only a complete variant
 * GID identifies a Product. A contradiction must block title fallback. */
export function shopLineVariant(
  ...lines: (ShopLine | undefined)[]
): string | null | false {
  let variant: string | null = null;
  for (const line of lines) {
    for (const value of [line?.item?.id, line?.variant_id, line?.id]) {
      if (
        typeof value !== "string" ||
        !value.startsWith("gid://shopify/ProductVariant/")
      )
        continue;
      if (
        !shopifyVariantId.safeParse(value).success ||
        (variant && variant !== value)
      )
        return false;
      variant = value;
    }
  }
  return variant;
}

/** Match only a unique Expense. A title alone cannot override a known variant,
 * and an unresolved variant must never pick one of several possible owners. */
export function shopLineExpenses<
  T extends { name: string; productId: string | null },
>(
  lines: readonly (ShopLine & {
    item?: { id?: string | null; title?: string | null } | null;
  })[],
  products: ReadonlyMap<string, { productId: string }>,
  expenses: readonly T[],
  conflicts: ReadonlySet<string> = new Set(),
) {
  const matches = lines.map((line) => {
    const id = shopLineVariant(line);
    const name = line.item?.title?.trim().toLowerCase();
    const product = id ? products.get(id)?.productId : null;
    if (id === false || (id && conflicts.has(id))) return null;
    const candidates = expenses.filter((expense) =>
      product
        ? expense.productId === product
        : !!name && expense.name.trim().toLowerCase() === name,
    );
    return candidates.length === 1 ? candidates[0]! : null;
  });
  const seen = new Set<T>(),
    repeated = new Set<T>();
  for (const match of matches) {
    if (!match) continue;
    if (seen.has(match)) repeated.add(match);
    seen.add(match);
  }
  return matches.map((match) => (match && repeated.has(match) ? null : match));
}

export const trackingKey = (value: string | null | undefined) =>
  value ? value.replace(/\s+/gu, "").toUpperCase() : null;

/** One order line can travel in multiple parcels. Repeated status events
 * agree, but duplicate line IDs and reused tracking numbers cannot prove a link. */
export function shopFulfillmentLinks(
  lines: readonly {
    id?: string | null;
    item?: { title?: string | null } | null;
  }[],
  shipments: readonly { id: string; trackingNumber: string | null }[],
  events: readonly {
    tracking_number?: string | null;
    line_items?: readonly { id: string }[] | null;
  }[],
) {
  const lineItemById = new Map<string, string | null>();
  lines.forEach((entry, index) => {
    if (entry.id)
      lineItemById.set(
        entry.id,
        lineItemById.has(entry.id)
          ? null
          : entry.item?.title || `Item ${index + 1}`,
      );
  });
  const shipmentByTracking = new Map<string, string | null>();
  for (const shipment of shipments) {
    const key = trackingKey(shipment.trackingNumber);
    if (key)
      shipmentByTracking.set(
        key,
        shipmentByTracking.has(key) ? null : shipment.id,
      );
  }
  const shipmentForItemId = new Map<string, Set<string>>();
  for (const event of events) {
    const key = trackingKey(event.tracking_number);
    const code = key ? shipmentByTracking.get(key) : null;
    if (!code) continue;
    for (const ref of event.line_items ?? []) {
      if (!lineItemById.get(ref.id)) continue;
      const codes = shipmentForItemId.get(ref.id) ?? new Set<string>();
      codes.add(code);
      shipmentForItemId.set(ref.id, codes);
    }
  }
  return { lineItemById, shipmentByTracking, shipmentForItemId };
}
