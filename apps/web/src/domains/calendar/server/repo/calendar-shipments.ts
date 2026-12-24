import type { CalendarRangeInput } from "@cubby/schemas/calendar";
import type { RawCalendarItem } from "@cubby/schemas/calendar-raw-read";
import { entityRefKey } from "@cubby/schemas/entity";
import { shipmentRawOut as rawShipmentOut } from "@cubby/schemas/entity-contracts/shipment";
import {
  type LedgerPartyShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { SHIPMENT_STATUS_LABELS } from "@cubby/schemas/shipment-fields";
import { and, inArray, type SQL } from "drizzle-orm";

import { loadRecordParties } from "~/domains/ledger-party/server/repo/record-party";
import { loadCalendarShipmentDates } from "~/domains/shipment/server/repo/delivery-state";
import { shipmentScaffold } from "~/domains/shipment/server/repo/entity-repository";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";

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

type ShipmentCalendarPurchaser = {
  id: LedgerPartyShortcode;
  name: string;
  inherited: boolean;
};

async function loadShipmentPurchasers(
  db: Database,
  shipmentIds: readonly string[],
): Promise<Map<string, ShipmentCalendarPurchaser>> {
  if (shipmentIds.length === 0) return new Map();
  const parties = await loadRecordParties(
    db,
    shipmentIds.map((entityId) => ({
      entityKind: "shipment" as const,
      entityId,
    })),
  );
  const shortcodes = [
    ...new Set(
      [...parties.values()].filter(
        (code): code is LedgerPartyShortcode => code !== null,
      ),
    ),
  ];
  if (shortcodes.length === 0) return new Map();
  const rows = await getDb(db)
    .select({
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
    })
    .from(ledgerParty)
    .where(
      and(inArray(ledgerParty.shortcode, shortcodes), notDeleted(ledgerParty)),
    );
  const names = new Map(rows.map((row) => [row.shortcode, row.name]));
  const result = new Map<string, ShipmentCalendarPurchaser>();
  for (const shipmentId of shipmentIds) {
    const code = parties.get(entityRefKey("shipment", shipmentId));
    const name = code ? names.get(code) : undefined;
    if (code && name)
      result.set(shipmentId, { id: code, name, inherited: true });
  }
  return result;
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
  const [read, purchasers] = await Promise.all([
    shipmentScaffold.get(
      db,
      dated.map((row) => row.shortcode),
      Object.keys(calendarShipmentRead.shape),
    ),
    loadShipmentPurchasers(
      db,
      dated.map((row) => row.id),
    ),
  ]);
  const parsed = read.data.map((raw) => calendarShipmentRead.parse(raw));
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
        purchaser: purchasers.get(meta.id) ?? null,
        productNames,
        statusLabel: meta.deliveryReported
          ? "Delivery reported"
          : SHIPMENT_STATUS_LABELS[meta.status],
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
