import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { describe, expect, it } from "vite-plus/test";

import {
  paymentProofAnchor,
  orderOnStatement,
  shipmentCharge,
  shipmentInvoiceDate,
} from "~/domains/purchase-money/server/policy/partial-settlement";
import {
  matchesPaymentCharge,
  type ChargeMatchRead,
} from "~/domains/purchase-money/server/policy/payment-match";

const baseShipped = (
  overrides: Partial<ExtractedOrderCandidate> = {},
): ExtractedOrderCandidate => ({
  orderId: "SYN-SHIP-9001",
  orderedAt: "2026-09-01",
  merchant: "Synthetic Depot",
  currency: "USD",
  printedGrandTotal: 40,
  sourceEvent: "shipped",
  lines: [{ title: "Widget pack", amount: 40, lineKind: "principal" }],
  payments: [
    {
      amount: 40,
      tender: "card",
      cardLastFour: "4242",
    },
  ],
  shipments: [
    {
      trackingNumber: "SYN-TRK-001",
      shipmentId: null,
      sourceShipmentKey: null,
      distinctPackageEvidence: null,
      carrierId: null,
      carrierName: null,
      extraTrackingNumbers: [],
      purpose: "incoming",
      observations: [
        {
          kind: "vendor_shipped",
          time: { kind: "date", value: "2026-09-13" }, // Day 12 after 2026-09-01
          timeBasis: "stated_event",
          sourceEventKey: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: "SYN-TRK-001",
          rawStatus: "Shipped",
          location: null,
        },
      ],
    },
  ],
  ...overrides,
});

const chargeOn = (isoDay: string): ChargeMatchRead => ({
  id: `tx-${isoDay}`,
  amountMinor: 4_000n,
  occurredAt: new Date(`${isoDay}T12:00:00.000Z`),
  cardLastFours: ["4242"],
  storedValue: false,
});

describe("shipmentInvoiceDate & paymentProofAnchor", () => {
  it("extracts only stated_event vendor_shipped dates, rejecting estimate, notification_received, and absent timeBasis (P1 #7)", () => {
    const shipped = baseShipped();
    expect(shipmentInvoiceDate(shipped)?.toISOString()).toBe(
      "2026-09-13T12:00:00.000Z",
    );

    const estimated = baseShipped({
      shipments: [
        {
          ...shipped.shipments![0]!,
          observations: [
            {
              ...shipped.shipments![0]!.observations[0]!,
              timeBasis: "estimate",
            },
          ],
        },
      ],
    });
    expect(shipmentInvoiceDate(estimated)).toBeNull();

    const notificationReceived = baseShipped({
      shipments: [
        {
          ...shipped.shipments![0]!,
          observations: [
            {
              ...shipped.shipments![0]!.observations[0]!,
              timeBasis: "notification_received",
            },
          ],
        },
      ],
    });
    expect(shipmentInvoiceDate(notificationReceived)).toBeNull();

    const absentTimeBasis = baseShipped({
      shipments: [
        {
          ...shipped.shipments![0]!,
          observations: [
            {
              ...shipped.shipments![0]!.observations[0]!,
              timeBasis: undefined,
            },
          ],
        },
      ],
    });
    expect(shipmentInvoiceDate(absentTimeBasis)).toBeNull();

    // Offset-bearing instants normalize to UTC calendar day consistently with SQL.
    const offsetInstants = baseShipped({
      shipments: [
        {
          ...shipped.shipments![0]!,
          observations: [
            {
              ...shipped.shipments![0]!.observations[0]!,
              time: { kind: "instant", value: "2026-09-13T23:30:00-07:00" },
              timeBasis: "stated_event",
            },
            {
              ...shipped.shipments![0]!.observations[0]!,
              time: { kind: "date", value: "2026-09-14" },
              timeBasis: "stated_event",
            },
          ],
        },
      ],
    });
    expect(
      shipmentInvoiceDate(offsetInstants)?.toISOString().slice(0, 10),
    ).toBe("2026-09-14");

    const conflicting = baseShipped({
      shipments: [
        {
          ...shipped.shipments![0]!,
          observations: [
            shipped.shipments![0]!.observations[0]!,
            {
              ...shipped.shipments![0]!.observations[0]!,
              time: { kind: "date", value: "2026-09-14" },
            },
          ],
        },
      ],
    });
    expect(shipmentInvoiceDate(conflicting)).toBeNull();
  });

  it("prefers explicit chargedAt, then proved shipment invoice date, then unproved order date", () => {
    const shipped = baseShipped();
    expect(
      paymentProofAnchor(
        { chargedAt: "2026-09-14T15:00:00.000Z" },
        shipped,
        "2026-09-01",
      ),
    ).toEqual({
      date: new Date("2026-09-14T15:00:00.000Z"),
      proved: true,
    });
    expect(paymentProofAnchor({}, shipped, "2026-09-01")).toEqual({
      date: new Date("2026-09-13T12:00:00.000Z"),
      proved: true,
    });
    expect(
      paymentProofAnchor(
        {},
        { shipments: [], sourceEvent: "confirmation" },
        "2026-09-01",
      ),
    ).toEqual({
      date: new Date("2026-09-01T12:00:00.000Z"),
      proved: false,
    });
  });
});

describe("shipmentCharge delayed ship-date anchoring (Days 3, 4, 13, 14, 15, 16)", () => {
  it("anchors narrow ±3 day payment window to shipment invoice date when chargedAt is omitted", () => {
    const proof = shipmentCharge(baseShipped());
    expect(proof).not.toBeNull();
    expect(proof!.payment.chargedAt.toISOString()).toBe(
      "2026-09-13T12:00:00.000Z",
    );

    // Order placed Day 0 (2026-09-01), shipped Day 12 (2026-09-13):
    expect(matchesPaymentCharge(proof!.payment, chargeOn("2026-09-04"))).toBe(
      false,
    ); // Day 3 from order (9 days before ship)
    expect(matchesPaymentCharge(proof!.payment, chargeOn("2026-09-05"))).toBe(
      false,
    ); // Day 4 from order
    expect(matchesPaymentCharge(proof!.payment, chargeOn("2026-09-14"))).toBe(
      true,
    ); // Day 13 (+1 from ship)
    expect(matchesPaymentCharge(proof!.payment, chargeOn("2026-09-15"))).toBe(
      true,
    ); // Day 14 (+2 from ship)
    expect(matchesPaymentCharge(proof!.payment, chargeOn("2026-09-16"))).toBe(
      true,
    ); // Day 15 (+3 from ship)
    expect(matchesPaymentCharge(proof!.payment, chargeOn("2026-09-17"))).toBe(
      false,
    ); // Day 16 (+4 from ship)
  });

  it("keeps narrow ±3 day window strict when anchored to Day 0 (Day 3 passes, Day 4 fails)", () => {
    const day0 = shipmentCharge(
      baseShipped({
        payments: [
          {
            amount: 40,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: "2026-09-01T12:00:00.000Z",
          },
        ],
      }),
    );
    expect(day0).not.toBeNull();
    expect(matchesPaymentCharge(day0!.payment, chargeOn("2026-09-04"))).toBe(
      true,
    ); // Day 3
    expect(matchesPaymentCharge(day0!.payment, chargeOn("2026-09-05"))).toBe(
      false,
    ); // Day 4
  });
});

describe("orderOnStatement", () => {
  it.each([
    ["SYNTHETIC INC700100200 SPRINGFIELD", "R700100200", "this"],
    ["SYNTHETIC R700100200-1", "R700100200-1", "this"],
    ["SYNTHETIC 113-1234567-7654321", "113-1234567-7654321", "this"],
    ["SYNTHETIC ORDER #SYN-1001", "SYN-1001", "this"],
    ["SYNTHETIC R700100200-2", "R700100200-1", "another"],
    ["SYNTHETIC ORDER #S900800700", "SYNTH-OPEN-1", "another"],
    ["SYNTHETIC ORDER #S700100200-1", "R700100200-1", "another"],
    ["SYNTHETIC ORDER #XYZ-42", "R700100200-1", "another"],
    ["SYNTHETIC ORDER NO. S700100200", "R700100200", "another"],
    ["ORDER #XYZ-42 ORDER #S900800700", "SYNTH-OPEN-1", "unclear"],
    ["ORDER #SYN-1001 ORDER ID: SYN-1001", "SYN-1001", "this"],
    ["SYNTHETIC ORDER #SYN-1001", "1001", "another"],
    ["SYNTHETIC INC700100999", "R700100200", "unclear"],
    ["SYNTHETIC R700100200", "R700100200-1", "unclear"],
    ["R700100200-1 R700100200-2", "R700100200-1", "unclear"],
    ["SYNTHETIC INC7001002009", "R700100200", null],
    ["SYNTHETIC 1001", "1001", null],
    [null, "R700100200", null],
  ])("%s beside %s: %s", (line, orderId, whose) => {
    expect(orderOnStatement(line, orderId)).toBe(whose);
  });
});
