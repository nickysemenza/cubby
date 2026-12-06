import type { ShortcodeFor } from "@cubby/schemas/identifiers";
import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { shipmentEventKind } from "@cubby/schemas/shipment-evidence";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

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

export function shopShipmentCaptures(
  raw: ShopRecord,
  capturedAt: Date,
  shopOrderId: ShortcodeFor<"shopOrder">,
) {
  const fulfillment = z
    .object({ events: z.array(z.unknown()).nullish() })
    .safeParse(raw.fulfillment).data;
  const events = fulfillment?.events?.length ? fulfillment.events : [raw];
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
            observations: [observation],
          },
        ],
      },
    ];
  });
}
