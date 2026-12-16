import type { ShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { loadCalendarShipmentDates } from "~/domains/shipment/server/repo/delivery-state";
import { datedDeliveryEstimate } from "~/domains/shipment/server/repo/estimate";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";

describe("shipment calendar date selection", () => {
  const ctx = withTestDb();

  it.each([
    ["missing", "out_for_delivery", "stated_event", null, 0],
    ["elapsed", "out_for_delivery", "stated_event", -1, 0],
    ["current", "out_for_delivery", "stated_event", 0, 0],
    ["future", "out_for_delivery", "stated_event", 1, 1],
    ["notification only", "out_for_delivery", "notification_received", null, 0],
    ["in transit", "in_transit", "stated_event", null, null],
    ["delivered", "delivered", "stated_event", 1, 0],
  ] as const)("%s", async (_, kind, timeBasis, etaOffset, calendarOffset) => {
    const today = householdLocalDate();
    const trackingNumber = "SYNTHETIC-001";
    const scan = {
      sourceEventKey: "synthetic-scan",
      kind,
      timeBasis,
      time: { kind: "date", value: today },
      rawStatus: "Synthetic tracking update",
      location: null,
      carrierId: null,
      carrierName: "Synthetic Carrier",
      trackingNumber,
    } satisfies ShipmentEvidence["observations"][number];
    const etaDay = etaOffset === null ? null : shiftPlainDate(today, etaOffset);
    const observations = etaDay
      ? [
          scan,
          {
            ...scan,
            ...datedDeliveryEstimate(null, etaDay)!,
            rawStatus: "Estimated delivery by 8 PM",
          },
        ]
      : [scan];
    const result = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          ...(timeBasis === "notification_received"
            ? {
                kind: "sms_message",
                sender: "Synthetic Carrier",
                sentAt: { kind: "date", value: today },
              }
            : {
                kind: "tracking_page",
                url: "https://tracking.example/package",
              }),
          externalKey: "synthetic-calendar-tracking",
          capturedAt: new Date().toISOString(),
          content: "Synthetic calendar tracking",
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: trackingNumber,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: scan.carrierName,
            trackingNumber,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations,
          },
        ],
      },
      ctx.actor,
    );
    expect(result.shipmentIds).toHaveLength(1);
    const shortcode = result.shipmentIds[0];
    const calendarDay =
      calendarOffset === null ? null : shiftPlainDate(today, calendarOffset);
    for (const offset of [-1, 0, 1]) {
      const day = shiftPlainDate(today, offset);
      const rows = await loadCalendarShipmentDates(ctx.db, day, day);
      const hasEstimate = kind !== "delivered" && day === etaDay;
      const window = expect.stringContaining("by 8:00 PM");
      const expected = expect.objectContaining({
        shortcode,
        date: day,
        endDate: day,
        stage: kind === "delivered" ? "delivered" : "eta",
        status: kind,
        reportOnly: kind === "out_for_delivery" && !hasEstimate,
        etaWindow: hasEstimate ? window : null,
        etaBounds: hasEstimate ? { from: null, until: day } : null,
      });
      expect(rows).toEqual(day === calendarDay ? [expected] : []);
    }
  });
});
