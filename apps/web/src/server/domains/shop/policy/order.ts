import {
  extractedOrderCandidate,
  type ExtractedPurchaseLine,
} from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/shared/sha256";
import { z } from "zod";

import { shopAmount } from "./amount";
import type { ShopRecord } from "./read";

function scrubText(value: string) {
  // Query parameters also occur in relative paths, GIDs and URLs embedded in text.
  return value.replace(/[?&][^?#\s"'<>]*/gu, (query) => {
    const kept = query
      .slice(1)
      .split("&")
      .filter((part) => {
        const [name] = part.split("=", 1);
        return (
          new URLSearchParams(name + "=").keys().next().value?.toLowerCase() !==
          "key"
        );
      });
    return kept.length ? query[0] + kept.join("&") : "";
  });
}
function scrub(value: z.JSONType): z.JSONType {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") return scrubRecord(value);
  return value;
}
function scrubRecord(value: ShopRecord): ShopRecord {
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [scrubText(key), scrub(child)]),
  );
}

const identifier = z.union([
  z.string().min(1),
  z.int().nonnegative().transform(String),
]);
const info = z.object({
  id: identifier,
  source: z.enum(["shopify", "email", "shipment"]),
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
  totals: z.array(z.object({ type: z.string(), amount: z.int() })).nullish(),
});
const items = z.array(
  z.object({
    item: z.object({
      title: z.string().min(1),
      price: z.int(),
      id: z.string().nullish(),
      image_url: z.string().nullish(),
    }),
    quantity: z.object({ original: z.int().positive() }),
  }),
);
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

export async function mapShopOrder(
  input: ShopRecord,
  standaloneShipment = false,
) {
  const rawPayload = scrubRecord(input);
  const order = info.parse(
    standaloneShipment ? { ...rawPayload, source: "shipment" } : rawPayload,
  );
  const total = order.totals?.find((row) => row.type === "total")?.amount;
  const placedAt = order.placed_at ? new Date(order.placed_at) : null;
  const orderStatusToken = tokenFromPath(order.permalink_url);
  const sellerName = order.seller?.name ?? null;
  const sellerDomain = validDomain(order.seller?.domain);
  const myshopifyDomain = validDomain(order.seller?.myshopify_domain);
  const shopifyShopId =
    order.shopify_shop_id ?? order.seller?.shopify_shop_id ?? null;
  const row = {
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
    status: order.status ?? null,
    deliveryStatus: order.delivery_status ?? null,
    paymentStatus: order.payment_status ?? null,
    currency: order.currency ?? null,
    total: total === undefined ? null : BigInt(total),
    rawPayload,
  };
  const priced = items.safeParse(rawPayload.line_items).data;
  if (
    row.source !== "shopify" ||
    !priced?.length ||
    row.total === null ||
    !row.shopifyOrderId ||
    !placedAt ||
    !sellerName ||
    !row.currency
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
  const lineSum = priced.reduce(
    (sum, { item, quantity }) =>
      sum + BigInt(item.price) * BigInt(quantity.original),
    0n,
  );
  const delta = row.total - lineSum;
  const lines: ExtractedPurchaseLine[] = priced.map(({ item, quantity }) => {
    const sku =
      item.id && /^gid:\/\/shopify\/ProductVariant\/\d+$/u.test(item.id)
        ? item.id
        : undefined;
    const image =
      item.image_url && URL.canParse(item.image_url)
        ? new URL(item.image_url)
        : null;
    return {
      title: item.title,
      quantity: quantity.original,
      amount: shopAmount(
        BigInt(item.price) * BigInt(quantity.original),
        row.currency,
      ),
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
    orderAliases: [
      {
        source: "shopify",
        kind: "platform_order_id",
        value: row.shopifyOrderId,
      },
      ...(orderStatusToken
        ? [
            {
              source: "shopify",
              kind: "order_status_token",
              value: orderStatusToken,
            },
          ]
        : []),
    ],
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
        .map(({ item, quantity }) =>
          JSON.stringify([
            item.id ?? null,
            item.title,
            item.price,
            quantity.original,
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
