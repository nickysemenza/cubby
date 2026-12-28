import {
  extractedOrderCandidate,
  type ExtractedOrderCandidate,
  type ExtractedPurchaseLine,
} from "@cubby/schemas/purchase-import";
import {
  normalizeShopDeliveryStatus,
  shopOrderSource,
} from "@cubby/schemas/shop-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { z } from "zod";

import { completeAssignment } from "~/domains/purchase-money/server/policy/payment-match";

import { shopLineVariant } from "../../variant";
import { shopAmount } from "./amount";
import type { ShopRecord } from "./read";
import { scrubRecord, scrubText } from "./scrub";

const identifier = z.union([
  z.string().min(1),
  z.int().nonnegative().transform(String),
]);
const totalRow = z.object({ type: z.string(), amount: z.int() });

/** Read retained rows independently and flag competing explicit totals. */
function readRetainedTotal(value: unknown): number | null | "conflict" {
  if (!Array.isArray(value)) return null;
  let total: number | null = null;
  for (const raw of value) {
    const row = totalRow.safeParse(raw).data;
    if (row?.type !== "total") continue;
    if (total !== null && total !== row.amount) return "conflict";
    total = row.amount;
  }
  return total;
}

const info = z.object({
  id: identifier,
  source: shopOrderSource,
  label: z.string().nullish(),
  status: z.string().nullish(),
  delivery_status: z.string().nullish(),
  payment_status: z.string().nullish(),
  seller: z
    .object({
      name: z.string().nullish(),
      domain: z.string().nullish(),
      myshopify_domain: z.string().nullish(),
      shopify_shop_id: identifier.nullish(),
    })
    .nullish(),
  shopify_shop_id: identifier.nullish(),
  shopify_order_id: identifier.nullish(),
  placed_at: z.iso.datetime({ offset: true }).nullish(),
  permalink_url: z.string().nullish(),
  currency: z.string().nullish(),
  totals: z.array(totalRow).nullish(),
});
const pricedItem = z.object({
  item: z.object({
    title: z.string().min(1),
    price: z.int(),
  }),
  quantity: z.object({ total: z.int().positive() }),
  totals: info.shape.totals,
});
const items = z.array(
  pricedItem.extend({
    id: z.union([z.string(), z.number()]).nullish(),
    variant_id: z.union([z.string(), z.number()]).nullish(),
    item: pricedItem.shape.item.extend({
      id: z.string().nullish(),
      image_url: z.string().nullish(),
    }),
  }),
);
const lineMinor = (entry: z.infer<typeof pricedItem>) =>
  BigInt(
    entry.totals?.find((row) => row.type === "total")?.amount ??
      entry.item.price * entry.quantity.total,
  );
const normalizeStatus = (value?: string | null) => {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : null;
};
const validDomain = (value?: string | null) =>
  value && /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/iu.test(value)
    ? value.toLowerCase()
    : null;
const tokenFromPath = (url?: string | null) =>
  url
    ? (/\/orders\/([\w-]+)(?:\/authenticate)?\/?$/u.exec(
        url.split(/[?#]/u, 1)[0] ?? "",
      )?.[1] ?? null)
    : null;

export function shopifyOrderAliases({
  shopifyOrderId,
  orderStatusToken,
}: {
  shopifyOrderId: string | null;
  orderStatusToken: string | null;
}): NonNullable<ExtractedOrderCandidate["orderAliases"]> {
  const aliases: NonNullable<ExtractedOrderCandidate["orderAliases"]> = [];
  const platformOrderId = shopifyOrderId?.trim();
  if (platformOrderId)
    aliases.push({
      source: "shopify",
      kind: "platform_order_id",
      value: platformOrderId,
    });
  if (orderStatusToken)
    aliases.push({
      source: "shopify",
      kind: "order_status_token",
      value: orderStatusToken,
    });
  return aliases;
}

/**
 * The order number the merchant prints ("#1759198"), when Shop's payload
 * carries one. It is the identity order mail cites, unlike the Shopify id.
 */
export function shopPrintedOrderNumber(raw: ShopRecord): string | null {
  for (const key of ["order_number", "order_name", "name", "label"]) {
    const value = raw[key];
    const literal =
      typeof value === "number"
        ? String(value)
        : typeof value === "string"
          ? value
          : null;
    const match = literal
      ?.trim()
      .match(/^(?:order\s*)?#?\s*([A-Z0-9][A-Z0-9-]{2,39})$/iu);
    if (match?.[1] && /\d{3,}/u.test(match[1])) return match[1];
  }
  return null;
}

const lenientInfo = z.object({
  id: identifier,
  source: shopOrderSource,
  label: z.string().nullish().catch(null),
  status: z.string().nullish().catch(null),
  delivery_status: z.string().nullish().catch(null),
  payment_status: z.string().nullish().catch(null),
  seller: z
    .object({
      name: z.string().nullish().catch(null),
      domain: z.string().nullish().catch(null),
      myshopify_domain: z.string().nullish().catch(null),
      shopify_shop_id: identifier.nullish().catch(null),
    })
    .nullish()
    .catch(null),
  shopify_shop_id: identifier.nullish().catch(null),
  shopify_order_id: identifier.nullish().catch(null),
  placed_at: z.iso.datetime({ offset: true }).nullish().catch(null),
  permalink_url: z.string().nullish().catch(null),
  currency: z.string().nullish().catch(null),
});

function buildShopOrderRow(
  rawPayload: ShopRecord,
  order: Omit<z.infer<typeof info>, "totals">,
  total: number | null,
) {
  const placedAt = order.placed_at ? new Date(order.placed_at) : null;
  const orderStatusToken = tokenFromPath(order.permalink_url);
  const sellerName = order.seller?.name ?? null;
  const sellerDomain = validDomain(order.seller?.domain);
  const myshopifyDomain = validDomain(order.seller?.myshopify_domain);
  const shopifyShopId =
    order.shopify_shop_id ?? order.seller?.shopify_shop_id ?? null;
  const status = normalizeShopDeliveryStatus(order.status);
  return {
    placedAt,
    sellerName,
    sellerDomain,
    shopifyShopId,
    row: {
      source: order.source,
      shopOrderId: order.id,
      displayName: order.label || sellerName || order.id,
      sellerName,
      sellerDomain,
      myshopifyDomain,
      shopifyShopId,
      shopifyOrderId: order.shopify_order_id ?? null,
      orderStatusToken,
      placedAt,
      status,
      // A standalone shipment's own status is its delivery status.
      deliveryStatus:
        normalizeShopDeliveryStatus(order.delivery_status) ??
        (order.source === "shipment" ? status : null),
      paymentStatus: normalizeStatus(order.payment_status),
      currency: order.currency ?? null,
      total: total === null ? null : BigInt(total),
      rawPayload,
    },
  };
}

/**
 * Best-effort source-only fallback when full `mapShopOrder` fails (for example,
 * a whitespace-only item title failing candidate validation or a malformed
 * optional field). Returns a DB-retainable `ShopOrder` row when `id` and
 * `source` are valid, or `null` when the record cannot form a valid row.
 */
export function tryMapSourceOnlyShopOrder(
  input: ShopRecord,
  standaloneShipment = false,
): MappedShopOrder | null {
  const rawPayload = scrubRecord(input);
  const parsed = lenientInfo.safeParse(
    standaloneShipment ? { ...rawPayload, source: "shipment" } : rawPayload,
  );
  if (!parsed.success) return null;
  const total = readRetainedTotal(rawPayload.totals);
  const { row } = buildShopOrderRow(
    rawPayload,
    parsed.data,
    total === "conflict" ? null : total,
  );
  return {
    row: {
      ...row,
      lineSum: null,
      unitemizedDelta: null,
      financialChecksum: null,
    },
    candidate: null,
  };
}

/** Best-effort identifier and seller label from an unmappable raw Shop record. */
export function rawShopRecordIdentity(input: ShopRecord): {
  recordId: string;
  sellerName: string | null;
} {
  const parsedId = identifier.safeParse(input.id);
  const cleanedId = parsedId.success ? scrubText(parsedId.data).trim() : "";
  const sellerObj =
    typeof input.seller === "object" && input.seller !== null
      ? (input.seller as Record<string, unknown>)
      : null;
  const cleanedSeller =
    typeof sellerObj?.name === "string" ? scrubText(sellerObj.name).trim() : "";
  return {
    recordId: cleanedId || "(missing id)",
    sellerName: cleanedSeller || null,
  };
}

export async function mapShopOrder(
  input: ShopRecord,
  standaloneShipment = false,
) {
  const rawPayload = scrubRecord(input);
  const order = info.parse(
    standaloneShipment ? { ...rawPayload, source: "shipment" } : rawPayload,
  );
  const total =
    order.totals?.find((row) => row.type === "total")?.amount ?? null;
  const { placedAt, sellerName, sellerDomain, shopifyShopId, row } =
    buildShopOrderRow(rawPayload, order, total);
  const priced = items.safeParse(rawPayload.line_items).data;
  if (
    row.source !== "shopify" ||
    !priced?.length ||
    priced.some((entry) => shopLineVariant(entry) === false) ||
    row.total === null ||
    !row.shopifyOrderId?.trim() ||
    !placedAt ||
    !sellerName ||
    !row.currency ||
    row.currency === "XXX"
  )
    return {
      row: {
        ...row,
        lineSum: null,
        unitemizedDelta: null,
        financialChecksum: null,
      },
      candidate: null,
    };
  const lineSum = priced.reduce((sum, entry) => sum + lineMinor(entry), 0n);
  const delta = row.total - lineSum;
  const lines: ExtractedPurchaseLine[] = priced.map((entry) => {
    const { item, quantity } = entry;
    const sku = shopLineVariant(entry);
    const image =
      item.image_url && URL.canParse(item.image_url)
        ? new URL(item.image_url)
        : null;
    return {
      title: item.title,
      quantity: quantity.total,
      amount: shopAmount(lineMinor(entry), row.currency),
      lineKind: "principal",
      ...(sku && { sku, itemNumber: sku }),
      ...(image?.origin === "https://cdn.shopify.com" && {
        imageUrl: image.href,
      }),
    };
  });
  if (delta !== 0n)
    lines.push({
      title: "Other adjustment",
      amount: shopAmount(delta, row.currency),
      lineKind: "other_adjustment",
    });
  const candidate = extractedOrderCandidate.parse({
    orderId: null,
    orderAliases: shopifyOrderAliases(row),
    merchant: sellerName,
    orderedAt: placedAt.toISOString(),
    currency: row.currency,
    printedGrandTotal: shopAmount(row.total, row.currency),
    lines,
    payments: [
      {
        amount: shopAmount(row.total, row.currency),
        tender: "unknown",
        chargedAt: placedAt.toISOString(),
      },
    ],
  });
  const financialChecksum = await sha256Hex(
    JSON.stringify([
      sellerName,
      sellerDomain,
      shopifyShopId,
      placedAt.toISOString(),
      row.currency,
      total,
      priced
        .map((entry) =>
          JSON.stringify([
            shopLineVariant(entry) || entry.item.id || null,
            entry.item.title,
            lineMinor(entry).toString(),
            entry.quantity.total,
          ]),
        )
        .sort(),
    ]),
  );
  return {
    row: { ...row, lineSum, unitemizedDelta: delta, financialChecksum },
    candidate,
  };
}
export type MappedShopOrder = Awaited<ReturnType<typeof mapShopOrder>>;

const reversalStatuses = new Set([
  "canceled",
  "cancelled",
  "partially_refunded",
  "refunded",
  "returned",
  "reversed",
  "voided",
]);
const receiptEvidenceFields = z.object({
  status: info.shape.status.catch(null),
  payment_status: info.shape.payment_status.catch(null),
  line_items: z.array(z.unknown()).nullish().catch(null),
  totals: z.unknown().optional(),
});
const retainedItem = pricedItem.extend({
  item: pricedItem.shape.item
    .extend({
      title: pricedItem.shape.item.shape.title.nullish().catch(null),
      price: pricedItem.shape.item.shape.price.nullish().catch(null),
    })
    .nullish()
    .catch(null),
  quantity: pricedItem.shape.quantity.nullish().catch(null),
  totals: z.unknown().optional(),
});

/** Item names can be useful even without prices or a merchant order number. */
export function shopOrderItemTitles(rawPayload: unknown) {
  const items =
    receiptEvidenceFields.safeParse(rawPayload).data?.line_items ?? [];
  return items.flatMap((raw) => {
    const title = retainedItem.safeParse(raw).data?.item?.title?.trim();
    return title ? [title] : [];
  });
}

export function shopOrderAgreesWithReceipt(
  source: Pick<
    MappedShopOrder["row"],
    "status" | "paymentStatus" | "currency"
  > & {
    rawPayload: unknown;
  },
  receipt: ExtractedOrderCandidate,
  verified: ExtractedOrderCandidate | undefined,
): boolean {
  const payload = receiptEvidenceFields.safeParse(source.rawPayload).data;
  const statuses = [
    source.status,
    source.paymentStatus,
    payload?.status,
    payload?.payment_status,
  ];
  if (
    statuses.some((value) =>
      reversalStatuses.has(
        normalizeStatus(value)?.replace(/[\s_-]+/gu, "_") ?? "",
      ),
    )
  )
    return false;

  const currency = source.currency ?? receipt.currency;
  const orderTotal = readRetainedTotal(payload?.totals);
  if (
    orderTotal === "conflict" ||
    (orderTotal !== null &&
      shopAmount(BigInt(orderTotal), currency) !== receipt.printedGrandTotal)
  )
    return false;

  const principalItems = (candidate: ExtractedOrderCandidate) => {
    const items: { title: string; quantity: number; amount: number }[] = [];
    for (const { lineKind, title, quantity, amount } of candidate.lines) {
      if (lineKind !== "principal") continue;
      if (amount === null) return null;
      items.push({
        title: title.trim().toLowerCase(),
        quantity: quantity ?? 1,
        amount,
      });
    }
    return items;
  };
  const receiptItems = principalItems(receipt);
  if (!receiptItems) return false;
  // Each retained amount needs its own compatible receipt item.
  const eligible: number[][] = [];
  for (const raw of payload?.line_items ?? []) {
    const entry = retainedItem.safeParse(raw).data;
    if (!entry) continue;
    const explicit = readRetainedTotal(entry.totals);
    if (explicit === "conflict") return false;
    const price = entry.item?.price;
    const quantity = entry.quantity?.total;
    const minor =
      explicit ?? (price == null || quantity == null ? null : price * quantity);
    if (minor === null) continue;
    if (!Number.isSafeInteger(minor)) return false;
    const amount = shopAmount(BigInt(minor), currency);
    const title = entry.item?.title?.trim().toLowerCase();
    eligible.push(
      receiptItems.flatMap((item, index) =>
        amount === item.amount &&
        (!title || title === item.title) &&
        (quantity == null || quantity === item.quantity)
          ? [index]
          : [],
      ),
    );
  }
  if (!completeAssignment(eligible)) return false;
  if (!verified) return true;
  // Shop aggregates adjustments, so compare merchandise and the order total.
  const verifiedItems = principalItems(verified);
  const sortedKeys = (items: NonNullable<ReturnType<typeof principalItems>>) =>
    items.map((item) => JSON.stringify(item)).sort();
  return (
    verifiedItems !== null &&
    receipt.currency === verified.currency &&
    receipt.printedGrandTotal === verified.printedGrandTotal &&
    JSON.stringify(sortedKeys(receiptItems)) ===
      JSON.stringify(sortedKeys(verifiedItems))
  );
}

/** Recheck the retained identity and financial checksum against the official payload. */
export async function verifyShopOrderEvidence(
  source: Pick<
    MappedShopOrder["row"],
    | "shopOrderId"
    | "shopifyOrderId"
    | "placedAt"
    | "sellerDomain"
    | "sellerName"
    | "shopifyShopId"
    | "myshopifyDomain"
    | "financialChecksum"
  > & { source: string; rawPayload: unknown },
) {
  if (source.source !== "shopify" || !source.financialChecksum) return null;
  const payload = z
    .record(z.string(), z.json())
    .safeParse(source.rawPayload).data;
  const orderNumber = payload && shopPrintedOrderNumber(payload);
  if (!payload) return null;
  const mapped = await mapShopOrder(payload).catch(() => null);
  if (
    !mapped?.candidate ||
    mapped.row.shopOrderId !== source.shopOrderId ||
    mapped.row.shopifyOrderId !== source.shopifyOrderId ||
    mapped.row.placedAt?.getTime() !== source.placedAt?.getTime() ||
    mapped.row.sellerDomain !== source.sellerDomain ||
    mapped.row.sellerName !== source.sellerName ||
    mapped.row.shopifyShopId !== source.shopifyShopId ||
    mapped.row.myshopifyDomain !== source.myshopifyDomain ||
    mapped.row.financialChecksum !== source.financialChecksum
  )
    return null;
  return { candidate: mapped.candidate, orderNumber };
}
