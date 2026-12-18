import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { describe, expect, it } from "vite-plus/test";

import {
  paymentProofAnchor,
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
  it("extracts a non-estimate vendor_shipped date and ignores estimates or conflicting dates", () => {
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
