import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import {
  shopDeliveryStatusLabel,
  shopDeliveryStatusTone,
} from "@cubby/schemas/shop-fields";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { shop } from "~/integrations/tanstack-query/generated/domains/shop.gen";
import {
  formatCalendarDay,
  formatInstant,
  formatRelative,
} from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import {
  currencyMinorDigits,
  formatCount,
  formatCurrency,
  formatUnits,
} from "~/lib/number-format";
import { Image } from "~/ui/domain/image";
import { Badge } from "~/ui/primitives/badge";
import { PayloadBlock } from "~/ui/primitives/code-block";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { ExternalLinkText } from "~/ui/primitives/external-link";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

import {
  shopLineVariant,
  shopLineExpenses,
  shopFulfillmentLinks,
  trackingKey,
} from "../variant";

const totalEntry = z.object({ type: z.string(), amount: z.number() });
const shopId = z.union([z.string(), z.int().nonnegative().transform(String)]);
const lineItemRefSchema = z.object({
  id: shopId,
  quantity: z.number().nullish(),
});
const lineItemSchema = z.object({
  variant_id: z.union([z.string(), z.number()]).nullish(),
  id: shopId.nullish(),
  status: z.string().nullish(),
  item: z
    .object({
      id: shopId.nullish(),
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
  id: shopId.nullish(),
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
  id: shopId.nullish(),
  description: z.string().nullish(),
  estimated_fulfillment_time: z.string().nullish(),
  line_items: z.array(lineItemRefSchema).nullish(),
});
const rows = <T,>(schema: ParseableSchema<T>) =>
  z
    .array(z.unknown())
    .transform((entries) =>
      entries.flatMap((entry) => {
        const parsed = schema.safeParse(entry);
        return parsed.success ? [parsed.data] : [];
      }),
    )
    .nullish();
const payloadViewSchema = z.object({
  currency: z.string().nullish(),
  line_items: rows(lineItemSchema),
  fulfillment: z
    .object({
      events: rows(fulfillmentEventSchema),
      expectations: rows(expectationSchema),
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

function ShopStatus({
  status,
  carrier,
}: {
  status: string;
  carrier?: string | null;
}) {
  const tone = shopDeliveryStatusTone(status);
  return (
    <Badge
      variant={tone}
      size="sm"
      className="h-auto min-h-4.5 max-w-full whitespace-normal"
    >
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
      <span className="min-w-0 wrap-anywhere">
        {carrier ? `${carrier} · ` : null}
        {shopDeliveryStatusLabel(status)}
      </span>
    </Badge>
  );
}

function fulfillmentDate(value: string | null | undefined) {
  if (!value) return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? formatCalendarDay(value, "weekdayMonthDay")
    : formatInstant(value, "weekdayMonthDay");
  return date === "Invalid Date" || date === value ? null : date;
}

export function ShopOrderPayload({
  record,
}: {
  record: DetailRecordOf<"shopOrder">;
}) {
  const now = useDisplayNow();
  const query = useQuery(shop.orderPayload.queryOptions({ id: record.id }));

  if (query.isPending) return <LoadingLine label="Loading Shop order…" />;
  if (query.isError)
    return <QueryError query={query} title="the order payload" />;

  const { rawPayload, shipments, expenses, variantProducts } = query.data;
  const parsed = payloadViewSchema.safeParse(rawPayload).data;
  const currency = parsed?.currency ?? record.currency;
  const lineItems = parsed?.line_items ?? [];
  const events = parsed?.fulfillment?.events ?? [];
  const expectations = (parsed?.fulfillment?.expectations ?? []).map(
    (entry) => ({
      ...entry,
      eta: fulfillmentDate(entry.estimated_fulfillment_time),
    }),
  );
  const primaryExpectation = expectations.find((entry) => entry.eta);
  const jsonText = JSON.stringify(rawPayload, null, 2);
  const jsonBytes = new TextEncoder().encode(jsonText).byteLength;
  const jsonSize =
    jsonBytes < 1000
      ? `${formatCount(jsonBytes)} B`
      : `${formatCount(jsonBytes / 1000, 1)} KB`;

  const productByVariant = new Map(
    variantProducts.map((entry) => [entry.variantId, entry] as const),
  );
  const conflicts = new Set(query.data.conflictingVariantIds);
  const lineExpenses = shopLineExpenses(
    lineItems,
    productByVariant,
    expenses,
    conflicts,
  );
  const { lineItemById, shipmentByTracking, shipmentForItemId } =
    shopFulfillmentLinks(lineItems, shipments, events);
  return (
    <Stack gap="md">
      {lineItems.length + events.length + expectations.length === 0 && (
        <Description>Shop sent no items or delivery updates.</Description>
      )}
      {lineItems.length > 0 && (
        <Stack gap="xs">
          <Eyebrow as="h3">
            Line items ({formatCount(lineItems.length)})
          </Eyebrow>
          <div className="divide-y divide-border border-t border-border">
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
              const variantId = shopLineVariant(entry);
              const variantProduct = variantId
                ? productByVariant.get(variantId)
                : undefined;
              const matchedExpense = lineExpenses[index];
              const productId =
                matchedExpense?.productId ?? variantProduct?.productId ?? null;
              const shipmentCodes = entry.id
                ? shipmentForItemId.get(entry.id)
                : undefined;
              return (
                <div
                  key={entry.id ?? `${title}-${index}`}
                  className="flex items-start gap-2 py-2"
                >
                  {image && (
                    <Image
                      unoptimized
                      src={image}
                      alt={title}
                      preview={false}
                      className="size-10 shrink-0 rounded-well border border-border object-cover"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 text-sm font-medium wrap-anywhere">
                        {title}
                      </span>
                      {totalMinor !== null && (
                        <span className="shrink-0 text-right font-mono text-xs tabular-nums">
                          {formatShopMoney(totalMinor, currency)}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      {qtyTotal !== null && (
                        <span className="tabular-nums">
                          Qty {formatUnits(qtyTotal)}
                          {qtyFulfilled !== null && qtyFulfilled !== qtyTotal
                            ? ` (${formatUnits(qtyFulfilled)} fulfilled)`
                            : ""}
                          {entry.status && <span aria-hidden> ·</span>}
                        </span>
                      )}
                      {entry.status && <ShopStatus status={entry.status} />}
                      {productId && (
                        <EntityRefLink entity="product" id={productId} />
                      )}
                      {matchedExpense && (
                        <EntityRefLink
                          entity="expense"
                          id={matchedExpense.id}
                        />
                      )}
                      {Array.from(shipmentCodes ?? [], (code) => (
                        <EntityRefLink key={code} entity="shipment" id={code} />
                      ))}
                      {(variantId === false ||
                        (variantId && conflicts.has(variantId))) && (
                        <span>Conflicting variant</span>
                      )}
                      {variantId && (
                        <span className="font-mono text-2xs wrap-anywhere">
                          {variantId}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </Stack>
      )}

      {(events.length > 0 || expectations.length > 0) && (
        <Stack gap="xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Eyebrow as="h3">Fulfillment</Eyebrow>
            {primaryExpectation && (
              <Badge variant="secondary" size="sm">
                Arrives {primaryExpectation.eta}
              </Badge>
            )}
          </div>
          <div className="divide-y divide-border border-t border-border">
            {events.map((event, index) => {
              const link = safeExternalUrl(event.tracking_url);
              const when = event.occurred_at
                ? formatInstant(event.occurred_at, "monthDayTime")
                : null;
              const key = trackingKey(event.tracking_number);
              const shipmentCode = key
                ? shipmentByTracking.get(key)
                : undefined;
              const status =
                event.status?.trim() || event.type?.trim() || "Fulfillment";
              return (
                <div
                  key={event.id ?? `event-${index}`}
                  className="space-y-1 py-2"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                    <ShopStatus
                      status={status}
                      carrier={shipmentCode ? null : event.carrier}
                    />
                    {event.occurred_at && when !== "Invalid Date" && (
                      <time
                        dateTime={event.occurred_at}
                        title={[
                          formatInstant(event.occurred_at, "timestampExact"),
                          now == null
                            ? null
                            : formatRelative(event.occurred_at, now),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        className="ml-auto shrink-0 font-mono text-2xs text-muted-foreground tabular-nums"
                      >
                        {when}
                      </time>
                    )}
                  </div>
                  {shipmentCode ||
                  link ||
                  event.tracking_number ||
                  event.line_items?.length ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      {shipmentCode && (
                        <EntityRefLink entity="shipment" id={shipmentCode} />
                      )}
                      {link ? (
                        <ExternalLinkText
                          href={link}
                          className="min-w-0 font-mono text-2xs wrap-anywhere"
                        >
                          {event.tracking_number || "Track shipment"}
                        </ExternalLinkText>
                      ) : event.tracking_number ? (
                        <span className="font-mono text-2xs wrap-anywhere">
                          {event.tracking_number}
                        </span>
                      ) : null}
                      {event.line_items?.map((ref) => (
                        <span key={ref.id} className="wrap-anywhere">
                          {lineItemById.get(ref.id) ?? ref.id}
                          {ref.quantity != null
                            ? ` × ${formatUnits(ref.quantity)}`
                            : ""}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
            {expectations.map((entry, index) => {
              const eta = entry === primaryExpectation ? null : entry.eta;
              if (!entry.description && !eta) return null;
              return (
                <div
                  key={entry.id ?? `expectation-${index}`}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs text-muted-foreground"
                >
                  <span>{entry.description ?? "Estimated delivery"}</span>
                  {eta && (
                    <span className="font-mono text-2xs tabular-nums">
                      {eta}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </Stack>
      )}

      <Disclosure trace summary="Raw Shop JSON" meta={jsonSize}>
        <PayloadBlock label="Shop JSON" value={jsonText} />
      </Disclosure>
    </Stack>
  );
}
