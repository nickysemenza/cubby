import { getErrorMessage } from "@cubby/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { z } from "zod";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { shop } from "~/integrations/tanstack-query/generated/domains/shop.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatTimestamp } from "~/lib/date-format";
import {
  currencyMinorDigits,
  formatCount,
  formatCurrency,
} from "~/lib/number-format";
import { Disclosure } from "~/ui/layout/disclosure";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { StatusText } from "~/ui/text/status-text";

const totalEntry = z.object({ type: z.string(), amount: z.number() });
const lineItemRefSchema = z.object({
  id: z.string(),
  quantity: z.number().nullish(),
});
const lineItemSchema = z.object({
  id: z.string().nullish(),
  status: z.string().nullish(),
  item: z
    .object({
      id: z.string().nullish(),
      title: z.string().nullish(),
      price: z.number().nullish(),
      image_url: z.string().nullish(),
    })
    .nullish(),
  quantity: z
    .object({
      total: z.number().nullish(),
      fulfilled: z.number().nullish(),
    })
    .nullish(),
  totals: z.array(totalEntry).nullish(),
});
const fulfillmentEventSchema = z.object({
  id: z.string().nullish(),
  type: z.string().nullish(),
  status: z.string().nullish(),
  carrier: z.string().nullish(),
  tracking_number: z.string().nullish(),
  tracking_url: z.string().nullish(),
  occurred_at: z.string().nullish(),
  description: z.string().nullish(),
  line_items: z.array(lineItemRefSchema).nullish(),
});
const expectationSchema = z.object({
  id: z.string().nullish(),
  description: z.string().nullish(),
  estimated_fulfillment_time: z.string().nullish(),
  line_items: z.array(lineItemRefSchema).nullish(),
});
const payloadViewSchema = z.object({
  currency: z.string().nullish(),
  line_items: z.array(lineItemSchema).nullish(),
  fulfillment: z
    .object({
      events: z.array(fulfillmentEventSchema).nullish(),
      expectations: z.array(expectationSchema).nullish(),
    })
    .nullish(),
});

const safeImageUrl = (value: string | null | undefined) => {
  if (!value || !URL.canParse(value)) return null;
  const parsed = new URL(value);
  return parsed.origin === "https://cdn.shopify.com" ||
    parsed.origin === "https://proxy.shopifycdn.com"
    ? parsed.href
    : null;
};

const safeExternalUrl = (value: string | null | undefined) => {
  if (!value || !URL.canParse(value)) return null;
  const parsed = new URL(value);
  return parsed.protocol === "https:" ? parsed.href : null;
};

const trackingKey = (value: string | null | undefined) =>
  value ? value.replace(/\s+/gu, "").toUpperCase() : null;

const formatShopMoney = (
  minor: number,
  currency: string | null | undefined,
) => {
  const digits = currency ? currencyMinorDigits(currency) : 2;
  const amount = minor / 10 ** digits;
  if (!currency || currency === "USD") return formatCurrency(amount, digits);
  const formatted = formatCount(amount, digits);
  if (currency === "XXX") return `${formatted} (unknown currency)`;
  return `${formatted} ${currency}`;
};

const formatStamp = (value: string | null | undefined) => {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : formatTimestamp(parsed);
};

const fulfillmentHeading = (
  event: z.infer<typeof fulfillmentEventSchema>,
): string => {
  if (event.carrier) return event.carrier;
  if (event.tracking_number) return "Shipment";
  const normalized = (event.status ?? event.type ?? "").toLowerCase();
  if (normalized === "preparing" || normalized === "processing")
    return "Unshipped";
  return "Fulfillment";
};

export function ShopOrderPayload({
  record,
}: {
  record: DetailRecordOf<"shopOrder">;
}) {
  const query = useQuery(shop.orderPayload.queryOptions({ id: record.id }));

  if (query.isPending) return <StatusText>Loading Shop snapshot…</StatusText>;
  if (query.isError)
    return (
      <StatusText tone="destructive">{getErrorMessage(query.error)}</StatusText>
    );

  const { rawPayload, shipments, expenses, variantProducts } = query.data;
  const parsed = payloadViewSchema.safeParse(rawPayload).data;
  const currency = parsed?.currency ?? record.currency;
  const lineItems = parsed?.line_items ?? [];
  const events = parsed?.fulfillment?.events ?? [];
  const expectations = parsed?.fulfillment?.expectations ?? [];
  const jsonText = JSON.stringify(rawPayload, null, 2);

  const productByVariant = new Map(
    variantProducts.map((entry) => [entry.variantId, entry] as const),
  );
  const availableExpenses = [...expenses];
  const claimExpense = (title: string, productId: string | null) => {
    const normalized = title.trim().toLowerCase();
    const index = availableExpenses.findIndex(
      (entry) =>
        (productId !== null && entry.productId === productId) ||
        entry.name.trim().toLowerCase() === normalized,
    );
    if (index === -1) return null;
    return availableExpenses.splice(index, 1)[0] ?? null;
  };

  const lineItemById = new Map(
    lineItems.flatMap((entry, index) =>
      entry.id
        ? [[entry.id, entry.item?.title || `Item ${index + 1}`] as const]
        : [],
    ),
  );
  const shipmentByTracking = new Map(
    shipments.flatMap((entry) => {
      const key = trackingKey(entry.trackingNumber);
      return key ? [[key, entry.id] as const] : [];
    }),
  );
  const shipmentForItemId = new Map<string, string>();
  for (const event of events) {
    const key = trackingKey(event.tracking_number);
    const code = key ? shipmentByTracking.get(key) : undefined;
    if (!code) continue;
    for (const ref of event.line_items ?? [])
      shipmentForItemId.set(ref.id, code);
  }

  return (
    <Stack gap="md">
      {lineItems.length > 0 && (
        <Stack gap="xs">
          <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Line items ({lineItems.length})
          </div>
          <div className="divide-y divide-border rounded-md border border-border">
            {lineItems.map((entry, index) => {
              const title = entry.item?.title || `Item ${index + 1}`;
              const image = safeImageUrl(entry.item?.image_url);
              const qtyTotal = entry.quantity?.total ?? null;
              const qtyFulfilled = entry.quantity?.fulfilled ?? null;
              const totalMinor =
                entry.totals?.find((row) => row.type === "total")?.amount ??
                (entry.item?.price != null && qtyTotal != null
                  ? entry.item.price * qtyTotal
                  : (entry.item?.price ?? null));
              const variantId = entry.item?.id?.startsWith("gid://")
                ? entry.item.id
                : null;
              const variantProduct = variantId
                ? productByVariant.get(variantId)
                : undefined;
              const matchedExpense = claimExpense(
                title,
                variantProduct?.productId ?? null,
              );
              const productId =
                matchedExpense?.productId ?? variantProduct?.productId ?? null;
              const shipmentCode = entry.id
                ? shipmentForItemId.get(entry.id)
                : undefined;
              return (
                <div
                  key={entry.id ?? `${title}-${index}`}
                  className="flex items-start gap-3 p-3"
                >
                  {image && (
                    <img
                      src={image}
                      alt={title}
                      className="size-10 shrink-0 rounded border border-border object-cover"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">
                      {productId ? (
                        <Link
                          to="/products/$shortcode"
                          params={{ shortcode: productId }}
                          className="underline decoration-border underline-offset-2 hover:decoration-foreground"
                        >
                          {title}
                        </Link>
                      ) : (
                        title
                      )}
                    </div>
                    <Row
                      align="center"
                      gap="sm"
                      wrap
                      className="mt-0.5 text-xs text-muted-foreground"
                    >
                      {qtyTotal !== null && (
                        <span>
                          Qty {qtyTotal}
                          {qtyFulfilled !== null && qtyFulfilled !== qtyTotal
                            ? ` (${qtyFulfilled} fulfilled)`
                            : ""}
                        </span>
                      )}
                      {entry.status && <span>{entry.status}</span>}
                      {productId && (
                        <Link
                          to="/products/$shortcode"
                          params={{ shortcode: productId }}
                          className="font-mono text-foreground underline"
                        >
                          {productId}
                        </Link>
                      )}
                      {matchedExpense && (
                        <Link
                          to="/finance/expenses/$shortcode"
                          params={{ shortcode: matchedExpense.id }}
                          className="font-mono text-foreground underline"
                        >
                          {matchedExpense.id}
                        </Link>
                      )}
                      {shipmentCode && (
                        <Link
                          to="/shipments/$shortcode"
                          params={{ shortcode: shipmentCode }}
                          className="font-mono text-foreground underline"
                        >
                          {shipmentCode}
                        </Link>
                      )}
                      {variantId && (
                        <span className="font-mono text-[11px]">
                          {variantId}
                        </span>
                      )}
                    </Row>
                  </div>
                  {totalMinor !== null && (
                    <div className="shrink-0 text-right text-sm font-medium tabular-nums">
                      {formatShopMoney(totalMinor, currency)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Stack>
      )}

      {(events.length > 0 || expectations.length > 0) && (
        <Stack gap="xs">
          <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Fulfillment
          </div>
          <div className="divide-y divide-border rounded-md border border-border">
            {events.map((event, index) => {
              const link = safeExternalUrl(event.tracking_url);
              const when = formatStamp(event.occurred_at);
              const key = trackingKey(event.tracking_number);
              const shipmentCode = key
                ? shipmentByTracking.get(key)
                : undefined;
              const eventItems = (event.line_items ?? []).map((ref) => ({
                id: ref.id,
                title: lineItemById.get(ref.id) ?? ref.id,
                quantity: ref.quantity ?? null,
              }));
              return (
                <div
                  key={event.id ?? `event-${index}`}
                  className="flex flex-wrap items-start justify-between gap-2 p-3 text-sm"
                >
                  <Stack gap="xs" className="min-w-0 flex-1">
                    <Row align="center" gap="sm" wrap>
                      <span className="font-medium">
                        {fulfillmentHeading(event)}
                      </span>
                      {(event.type || event.status) && (
                        <span className="text-xs text-muted-foreground">
                          {event.type ?? event.status}
                        </span>
                      )}
                      {shipmentCode && (
                        <Link
                          to="/shipments/$shortcode"
                          params={{ shortcode: shipmentCode }}
                          className="font-mono text-xs underline"
                        >
                          {shipmentCode}
                        </Link>
                      )}
                    </Row>
                    {event.tracking_number &&
                      (link ? (
                        <a
                          href={link}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono text-xs text-muted-foreground underline"
                        >
                          {event.tracking_number}
                        </a>
                      ) : (
                        <span className="font-mono text-xs text-muted-foreground">
                          {event.tracking_number}
                        </span>
                      ))}
                    {eventItems.length > 0 && (
                      <ul className="space-y-0.5 text-xs text-muted-foreground">
                        {eventItems.map((item) => (
                          <li key={item.id}>
                            {item.title}
                            {item.quantity !== null
                              ? ` × ${item.quantity}`
                              : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                  </Stack>
                  {when && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {when}
                    </span>
                  )}
                </div>
              );
            })}
            {expectations.map((item, index) => {
              const eta = formatStamp(item.estimated_fulfillment_time);
              if (!item.description && !eta) return null;
              return (
                <div
                  key={item.id ?? `expectation-${index}`}
                  className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs text-muted-foreground"
                >
                  <span>{item.description ?? "Estimated delivery"}</span>
                  {eta && <span className="tabular-nums">{eta}</span>}
                </div>
              );
            })}
          </div>
        </Stack>
      )}

      <Disclosure
        trace
        summary="Raw Shop JSON"
        aside={
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => void copyTextWithToast(jsonText, "Shop JSON")}
          >
            Copy JSON
          </Button>
        }
      >
        <pre className="max-h-96 overflow-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-xs break-words whitespace-pre-wrap">
          {jsonText}
        </pre>
      </Disclosure>
    </Stack>
  );
}
