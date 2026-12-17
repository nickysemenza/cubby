import type { ShortcodeFor } from "@cubby/schemas/identifiers";
import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { shipmentEventKind } from "@cubby/schemas/shipment-evidence";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import { shopLineVariant } from "../../variant";
import type { ShopRecord } from "./read";

const text = z.string().trim().min(1);
const eventFields = z.object({
  id: z.union([text, z.int().nonnegative().transform(String)]).nullish(),
  tracking_number: text.max(300).nullish(),
  tracking_url: text.nullish(),
  tracking: z
    .object({
      number: text.max(300).nullish(),
      carrier: text.max(300).nullish(),
    })
    .nullish(),
  carrier: text.max(300).nullish(),
  type: text.nullish(),
  status: text.nullish(),
  delivery_status: text.nullish(),
  occurred_at: text.nullish(),
  updated_at: text.nullish(),
  description: text.nullish(),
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
      end: text.nullish(),
      ends_at: text.nullish(),
      max: text.nullish(),
      start: text.nullish(),
    })
    .nullish(),
  description: text.max(4000).nullish(),
  delivery_window_description: text.max(4000).nullish(),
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
      const time = shopEventTime(candidate);
      if (time)
        return {
          time,
          description:
            fields.delivery_window_description ??
            fields.description ??
            `Estimated delivery ${candidate}`,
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
    const trackingNumber = event?.tracking_number ?? event?.tracking?.number;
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
    const parentNumber =
      typeof raw.tracking_number === "string"
        ? raw.tracking_number.trim()
        : null;
    const trackingNumber =
      event?.tracking_number ?? event?.tracking?.number ?? parentNumber;
    if (!event || !trackingNumber) return [];
    const carrierName =
      event.carrier ??
      event.tracking?.carrier ??
      (trackingNumber === parentNumber && typeof raw.carrier === "string"
        ? raw.carrier.trim()
        : null);
    const rawStatus =
      event.type ?? event.delivery_status ?? event.status ?? "unknown";
    const normalizedStatus = rawStatus.toLowerCase();
    const kind =
      shipmentEventKind.safeParse(normalizedStatus).data ??
      aliases.get(normalizedStatus) ??
      "unknown";
    const stamp = event.occurred_at ?? event.updated_at;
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
    const observation = {
      sourceEventKey: entry === raw ? null : (event.id ?? null),
      kind,
      time,
      timeBasis:
        instant || local || day
          ? ("stated_event" as const)
          : ("notification_received" as const),
      rawStatus: event.description ?? rawStatus,
      location: typeof event.location === "string" ? event.location : null,
      carrierName,
      carrierId: null,
      trackingNumber,
    };
    return [
      {
        source: {
          kind: "shop_order" as const,
          shopOrderId,
          capturedAt: capturedAt.toISOString(),
          trackingNumber,
          carrierName,
          content: canonicalJson(jsonSnapshot.parse(event)),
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
