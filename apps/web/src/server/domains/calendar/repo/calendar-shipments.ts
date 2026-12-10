import type { CalendarRangeInput } from "@cubby/schemas/calendar";
import type { RawCalendarItem } from "@cubby/schemas/calendar-raw-read";
import { shipmentRawOut as rawShipmentOut } from "@cubby/schemas/entity-contracts/shipment";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { SQL } from "drizzle-orm";

import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  type CalendarShipmentDateRow,
  loadCalendarShipmentDates,
} from "~/server/domains/shipment/repo/delivery-state";
import { shipmentScaffold } from "~/server/domains/shipment/repo/entity-repository";

const calendarShipmentRead = rawShipmentOut.pick({
  id: true,
  name: true,
  vendorName: true,
  carrierName: true,
  trackingNumber: true,
  purchaseId: true,
  products: true,
});

const STATUS_LABELS = {
  delivered: "Delivered",
  out_for_delivery: "Out for delivery",
  in_transit: "In transit",
  delayed: "Delayed",
  exception: "Delivery exception",
  pending: "Label created",
} as const satisfies Record<CalendarShipmentDateRow["status"], string>;

export async function loadCalendarShipmentItems(
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  sourceCondition?: SQL,
): Promise<RawCalendarItem[]> {
  const dated = await loadCalendarShipmentDates(
    db,
    input.startDate,
    endInclusive,
    sourceCondition,
  );
  if (dated.length === 0) return [];
  const byCode = new Map(dated.map((row) => [row.shortcode, row]));
  const read = await shipmentScaffold.get(
    db,
    dated.map((row) => row.shortcode),
    Object.keys(calendarShipmentRead.shape),
  );
  return read.data.flatMap((raw): RawCalendarItem[] => {
    const row = calendarShipmentRead.parse(raw);
    const meta = byCode.get(row.id);
    if (!meta) return [];
    const productNames = row.products.map((product) => product.name);
    const title =
      row.vendorName && productNames.length > 0
        ? productNames.length === 1
          ? `${row.vendorName} · ${productNames[0]}`
          : `${row.vendorName} · ${productNames.length} items`
        : row.vendorName || row.name;
    return [
      {
        kind: "shipment",
        id: parseShortcodeFor("shipment", row.id),
        title,
        stage: meta.stage,
        carrierName: row.carrierName,
        vendorName: row.vendorName,
        trackingNumber: row.trackingNumber,
        purchaseId: row.purchaseId,
        productNames,
        statusLabel: STATUS_LABELS[meta.status],
        startDate: meta.date,
        endDateExclusive: shiftPlainDate(meta.date, 1),
        interaction: "read-only",
        displayImages: [],
      },
    ];
  });
}
