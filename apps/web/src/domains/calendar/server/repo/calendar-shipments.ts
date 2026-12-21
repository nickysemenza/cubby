import type { CalendarRangeInput } from "@cubby/schemas/calendar";
import type { RawCalendarItem } from "@cubby/schemas/calendar-raw-read";
import { shipmentRawOut as rawShipmentOut } from "@cubby/schemas/entity-contracts/shipment";
import {
  type LedgerPartyShortcode,
  parseShortcodeFor,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";

import {
  type CalendarShipmentDateRow,
  loadCalendarShipmentDates,
} from "~/domains/shipment/server/repo/delivery-state";
import { shipmentScaffold } from "~/domains/shipment/server/repo/entity-repository";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, purchase, vendorAccount } from "~/server/db/schema";

const calendarShipmentRead = rawShipmentOut.pick({
  id: true,
  displayName: true,
  vendorName: true,
  carrierId: true,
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

type ShipmentCalendarPurchaser = {
  id: LedgerPartyShortcode;
  name: string;
  inherited: boolean;
};

async function loadPurchasersByPurchaseShortcode(
  db: Database,
  purchaseIds: readonly PurchaseShortcode[],
): Promise<Map<PurchaseShortcode, ShipmentCalendarPurchaser>> {
  const unique = [...new Set(purchaseIds)];
  if (unique.length === 0) return new Map();
  const rows = await getDb(db)
    .select({
      purchaseShortcode: purchase.shortcode,
      partyShortcode: ledgerParty.shortcode,
      partyName: ledgerParty.name,
    })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .innerJoin(
      ledgerParty,
      and(
        eq(
          ledgerParty.id,
          sql`coalesce(${purchase.purchaserOverrideId}, ${vendorAccount.ledgerPartyId})`,
        ),
        notDeleted(ledgerParty),
      ),
    )
    .where(and(inArray(purchase.shortcode, unique), notDeleted(purchase)));
  return new Map(
    rows.map((row) => [
      parseShortcodeFor("purchase", row.purchaseShortcode),
      {
        id: parseShortcodeFor("ledgerParty", row.partyShortcode),
        name: row.partyName,
        inherited: true,
      },
    ]),
  );
}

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
  const parsed = read.data.map((raw) => calendarShipmentRead.parse(raw));
  const purchasers = await loadPurchasersByPurchaseShortcode(
    db,
    parsed.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
  );
  return parsed.flatMap((row): RawCalendarItem[] => {
    const meta = byCode.get(row.id);
    if (!meta) return [];
    const productNames = row.products.map((product) => product.name);
    return [
      {
        kind: "shipment",
        id: parseShortcodeFor("shipment", row.id),
        title: row.displayName,
        stage: meta.stage,
        status: meta.status,
        ...(meta.reportOnly && { reportOnly: true }),
        carrierId: row.carrierId,
        carrierName: row.carrierName,
        carrierImage: null,
        vendorName: row.vendorName,
        trackingNumber: row.trackingNumber,
        purchaseId: row.purchaseId,
        purchaser: row.purchaseId
          ? (purchasers.get(row.purchaseId) ?? null)
          : null,
        productNames,
        statusLabel: meta.deliveryReported
          ? "Delivery reported"
          : STATUS_LABELS[meta.status],
        etaWindow: meta.etaWindow,
        etaBounds: meta.etaBounds,
        startDate: meta.date,
        endDateExclusive: shiftPlainDate(meta.endDate, 1),
        interaction: "read-only",
        displayImages: [],
      },
    ];
  });
}
