import type { ShortcodeFor } from "@cubby/schemas/identifiers";
import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { shipmentEventKind } from "@cubby/schemas/shipment-evidence";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import { shopLineVariant } from "../../variant";
import type { ShopRecord } from "./read";
import { wellFormedShopText } from "./scrub";

const text = z.string().trim().min(1);
const optionalText = z.string().nullish();
const optionalId = z
  .union([z.string(), z.int().nonnegative().transform(String)])
  .nullish();

/** Trim a string, returning `null` when missing, non-string, or blank. */
function nonBlankText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Cap a display string to `max` chars, returning `null` when blank. */
function cappedDisplayText(value: unknown, max: number): string | null {
  const trimmed = nonBlankText(value);
  if (!trimmed) return null;
  return trimmed.length > max
    ? wellFormedShopText(trimmed.slice(0, max)).trimEnd() || null
    : trimmed;
}

/** Keep an identity string only when non-blank and within `max` (never truncate). */
function boundedIdentityText(value: unknown, max: number): string | null {
  const trimmed = nonBlankText(value);
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

const eventFields = z.object({
  id: optionalId,
  tracking_number: optionalText,
  tracking_url: optionalText,
  tracking: z
    .object({
      number: optionalText,
      carrier: optionalText,
    })
    .nullish(),
  carrier: optionalText,
  type: optionalText,
  status: optionalText,
  delivery_status: optionalText,
  occurred_at: optionalText,
  updated_at: optionalText,
  description: optionalText,
  location: z.unknown().optional(),
});
const aliases = new Map<string, ShipmentObservationInput["kind"]>([
  ["shipped", "vendor_shipped"],
  ["carrier_picked_up", "carrier_possession"],
  ["confirmed", "carrier_possession"],
  ["attempted_delivery", "delivery_attempt"],
  ["delayed", "exception"],
  ["label_printed", "label_created"],
]);

const expectationFields = z.object({
  estimated_fulfillment_time: z.unknown().optional(),
  estimated_delivery_time: z.unknown().optional(),
  estimated_delivery_at: z.unknown().optional(),
  estimated_delivery_date: z.unknown().optional(),
  delivery_window: z
    .object({
      end: optionalText,
      ends_at: optionalText,
      max: optionalText,
      start: optionalText,
    })
    .nullish(),
  description: optionalText,
  delivery_window_description: optionalText,
});

/** An instant, wall-clock time or calendar day as a shipment event time. */
function shopEventTime(value: string | null | undefined) {
  const instant = z.iso.datetime({ offset: true }).safeParse(value).data;
  if (instant) return { kind: "instant" as const, value: instant };
  const local = z.iso.datetime({ local: true }).safeParse(value).data;
  if (local) return { kind: "local" as const, value: local, timezone: null };
  const day = z.iso.date().safeParse(value).data;
  return day ? { kind: "date" as const, value: day } : null;
}

/**
 * Shop's promised delivery for the order's fulfillment, as an estimate
 * observation: the window's end, else the single estimated time. An estimate
 * never proves delivery; a later promise supersedes it under one event key.
 */
export function shopFulfillmentEstimate(raw: ShopRecord) {
  const fulfillment = z
    .object({ expectations: z.unknown().optional() })
    .passthrough()
    .safeParse(raw.fulfillment).data;
  const listed = fulfillment?.expectations ?? raw.expectations;
  const entries = Array.isArray(listed) ? listed : listed ? [listed] : [];
  for (const entry of entries) {
    const fields = expectationFields.safeParse(entry).data;
    if (!fields) continue;
    const literal = (value: unknown) =>
      typeof value === "string" ? value : null;
    const candidates = [
      fields.delivery_window?.end,
      fields.delivery_window?.ends_at,
      fields.delivery_window?.max,
      literal(fields.estimated_delivery_at),
      literal(fields.estimated_delivery_time),
      literal(fields.estimated_delivery_date),
      literal(fields.estimated_fulfillment_time),
    ];
    for (const candidate of candidates) {
      const trimmedCandidate = nonBlankText(candidate);
      const time = shopEventTime(trimmedCandidate);
      if (time)
        return {
          time,
          description:
            cappedDisplayText(fields.delivery_window_description, 4000) ??
            cappedDisplayText(fields.description, 4000) ??
            wellFormedShopText(
              `Estimated delivery ${trimmedCandidate}`.slice(0, 4000),
            ).trimEnd(),
        };
    }
  }
  return null;
}

const lineItemFields = z.object({
  title: text.nullish(),
  name: text.nullish(),
  id: z.union([text, z.int().nonnegative().transform(String)]).nullish(),
  variant_id: z
    .union([text, z.int().nonnegative().transform(String)])
    .nullish(),
  item: z
    .object({
      id: z.union([text, z.int().nonnegative().transform(String)]).nullish(),
      title: text.nullish(),
    })
    .nullish(),
  quantity: z
    .union([z.int().positive(), z.object({ total: z.int().positive() })])
    .nullish(),
});

type LineItemFields = z.infer<typeof lineItemFields>;

const lineTitle = (fields: LineItemFields): string | null =>
  fields.item?.title ?? fields.title ?? fields.name ?? null;

/** The order's own line items by their line id, which a parcel line names. */
function orderLinesById(raw: ShopRecord): Map<string, LineItemFields | null> {
  const lines = z.array(z.unknown()).safeParse(raw.line_items).data ?? [];
  const byId = new Map<string, LineItemFields | null>();
  const identity = lineItemFields.pick({ id: true });
  for (const line of lines) {
    const fields = lineItemFields.safeParse(line).data;
    const id = fields?.id ?? identity.safeParse(line).data?.id;
    if (id) byId.set(id, byId.has(id) ? null : (fields ?? null));
  }
  return byId;
}

/**
 * Parcel contents per tracking number from `fulfillment.events[].line_items`.
 * A parcel line often carries only `{ id, quantity }`; its title and variant
 * then come from the order's top-level `line_items` entry with that id.
 */
export function shopShipmentLineItems(raw: ShopRecord) {
  const fulfillment = z
    .object({ events: z.array(z.unknown()).nullish() })
    .safeParse(raw.fulfillment).data;
  const orderLines = orderLinesById(raw);
  const seen = new Map<string, string>();
  const conflicts = new Set<string>();
  const byTracking = new Map<
    string,
    {
      variantId: string | null;
      title: string | null;
      quantity: number | null;
    }[]
  >();
  for (const entry of fulfillment?.events ?? []) {
    const event = eventFields
      .extend({ line_items: z.array(z.unknown()).nullish() })
      .safeParse(entry).data;
    const trackingNumber = boundedIdentityText(
      nonBlankText(event?.tracking_number) ??
        nonBlankText(event?.tracking?.number),
      300,
    );
    if (!event?.line_items?.length || !trackingNumber) continue;
    const items = byTracking.get(trackingNumber) ?? [];
    for (const line of event.line_items) {
      const fields = lineItemFields.safeParse(line).data;
      if (!fields) {
        conflicts.add(trackingNumber);
        continue;
      }
      const order = fields.id ? orderLines.get(fields.id) : undefined;
      const variantId = order === null ? false : shopLineVariant(fields, order);
      if (variantId === false) {
        conflicts.add(trackingNumber);
        continue;
      }
      const item = {
        variantId,
        title: lineTitle(fields) ?? (order ? lineTitle(order) : null),
        quantity:
          typeof fields.quantity === "number"
            ? fields.quantity
            : (fields.quantity?.total ?? null),
      };
      // Status updates may repeat an order line. A changed identity or
      // quantity on the same line leaves the whole parcel unresolved.
      if (fields.id) {
        const key = JSON.stringify([trackingNumber, fields.id]);
        const value = JSON.stringify(item);
        if (seen.get(key) === value) continue;
        if (seen.has(key)) conflicts.add(trackingNumber);
        seen.set(key, value);
      }
      items.push(item);
    }
    byTracking.set(trackingNumber, items);
  }
  for (const key of conflicts) byTracking.delete(key);
  return byTracking;
}

export function shopShipmentCaptures(
  raw: ShopRecord,
  capturedAt: Date,
  shopOrderId: ShortcodeFor<"shopOrder">,
) {
  const fulfillment = z
    .object({ events: z.array(z.unknown()).nullish() })
    .safeParse(raw.fulfillment).data;
  const events = fulfillment?.events?.length ? fulfillment.events : [raw];
  const estimate = shopFulfillmentEstimate(raw);
  return events.flatMap((entry) => {
    const event = eventFields.safeParse(entry).data;
    if (!event) return [];
    const parentNumber = nonBlankText(raw.tracking_number);
    const rawTrackingNumber =
      nonBlankText(event.tracking_number) ??
      nonBlankText(event.tracking?.number) ??
      parentNumber;
    const trackingNumber = boundedIdentityText(rawTrackingNumber, 300);
    if (!trackingNumber) return [];
    const rawCarrierName =
      nonBlankText(event.carrier) ??
      nonBlankText(event.tracking?.carrier) ??
      (trackingNumber === parentNumber ? nonBlankText(raw.carrier) : null);
    const carrierName = boundedIdentityText(rawCarrierName, 300);
    const rawStatus =
      nonBlankText(event.type) ??
      nonBlankText(event.delivery_status) ??
      nonBlankText(event.status) ??
      "unknown";
    const normalizedStatus = rawStatus.toLowerCase();
    const kind =
      shipmentEventKind.safeParse(normalizedStatus).data ??
      aliases.get(normalizedStatus) ??
      "unknown";
    const stamp =
      nonBlankText(event.occurred_at) ?? nonBlankText(event.updated_at);
    const instant = z.iso.datetime({ offset: true }).safeParse(stamp).data;
    const local = instant
      ? undefined
      : z.iso.datetime({ local: true }).safeParse(stamp).data;
    const day =
      instant || local ? undefined : z.iso.date().safeParse(stamp).data;
    const time = instant
      ? { kind: "instant" as const, value: instant }
      : local
        ? { kind: "local" as const, value: local, timezone: null }
        : {
            kind: "date" as const,
            value: day ?? householdLocalDate(capturedAt),
          };
    const sourceEventKey =
      entry === raw ? null : boundedIdentityText(event.id, 500);
    const observation = {
      sourceEventKey,
      kind,
      time,
      timeBasis:
        instant || local || day
          ? ("stated_event" as const)
          : ("notification_received" as const),
      rawStatus:
        cappedDisplayText(event.description, 4000) ??
        cappedDisplayText(rawStatus, 4000) ??
        "unknown",
      location: cappedDisplayText(event.location, 500),
      carrierName,
      carrierId: null,
      trackingNumber,
    };
    const fullContent = canonicalJson(jsonSnapshot.parse(event));
    const content =
      fullContent.length <= 200_000
        ? fullContent
        : canonicalJson(
            jsonSnapshot.parse({
              id: sourceEventKey,
              trackingNumber,
              carrierName,
              kind,
              rawStatus: observation.rawStatus,
              location: observation.location,
              time,
            }),
          );
    return [
      {
        source: {
          kind: "shop_order" as const,
          shopOrderId,
          capturedAt: capturedAt.toISOString(),
          trackingNumber,
          carrierName,
          content,
        },
        shipments: [
          {
            sourceShipmentKey: trackingNumber,
            shipmentId: null,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName,
            trackingNumber,
            extraTrackingNumbers: [],
            purpose: "incoming" as const,
            observations: [
              observation,
              ...(estimate && kind !== "delivered"
                ? [
                    {
                      sourceEventKey: "shop_eta",
                      kind: "delivered" as const,
                      time: estimate.time,
                      timeBasis: "estimate" as const,
                      rawStatus: estimate.description,
                      location: null,
                      carrierName,
                      carrierId: null,
                      trackingNumber,
                    },
                  ]
                : []),
            ],
          },
        ],
      },
    ];
  });
}
