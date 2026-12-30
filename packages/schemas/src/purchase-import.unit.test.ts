import { describe, expect, it } from "vite-plus/test";
import {
  shipmentEvidence,
  retainedShipmentEvidence,
} from "./shipment-evidence";
import { mailResolveInput } from "./mailbox-research";

import {
  extractedPurchaseLine,
  extractedOrderCandidate,
  importExtractionOutcome,
  importSourceIdentity,
  preparePurchaseImportInput,
  storedImportFix,
} from "./purchase-import";

describe("purchase import contracts", () => {
  const packet = shipmentEvidence.parse({
    shipmentId: null,
    sourceShipmentKey: "parcel-1",
    distinctPackageEvidence: "Package 1 of 2: replacement filter",
    carrierId: null,
    carrierName: "Synthetic Courier",
    trackingNumber: "SYN-TRACK-101",
    extraTrackingNumbers: [],
    purpose: "incoming",
    observations: [
      {
        sourceEventKey: null,
        kind: "vendor_shipped",
        timeBasis: "stated_event",
        time: { kind: "local", value: "2026-10-20T10:30", timezone: null },
        rawStatus: "Your first package has shipped",
        location: null,
        carrierId: null,
        carrierName: "Synthetic Courier",
        trackingNumber: "SYN-TRACK-101",
      },
    ],
  });
  const order = {
    orderId: "SYN-ORDER-101",
    orderedAt: null,
    merchant: "Synthetic Supplies",
    currency: "USD",
    printedGrandTotal: null,
    lines: [],
    payments: [],
  };

  it("retains historical booleans verbatim without inventing package evidence", () => {
    const legacy = { ...order, allShipmentsDelivered: true };
    expect(extractedOrderCandidate.parse(legacy)).toEqual(legacy);
    expect(extractedOrderCandidate.parse(legacy)).not.toHaveProperty(
      "shipments",
    );
  });

  it("preserves historical purpose text in retained extraction but refuses it as a live direction", () => {
    const retained = {
      ...order,
      shipments: [{ ...packet, purpose: "replacement" }],
    };
    expect(extractedOrderCandidate.parse(retained)).toEqual(retained);
    expect(shipmentEvidence.safeParse(retained.shipments[0]).success).toBe(
      false,
    );
  });

  it("keeps historical observation JSON literal while requiring provenance for fresh packets", () => {
    const historical = {
      ...packet,
      observations: packet.observations.map(
        ({ timeBasis: _basis, ...event }) => event,
      ),
    };
    expect(retainedShipmentEvidence.parse(historical)).toEqual(historical);
    expect(shipmentEvidence.safeParse(historical).success).toBe(false);
  });

  it.each([
    { kind: "unknown" },
    { kind: "local", value: "2026-02-30T10:30", timezone: null },
  ])(
    "rejects undated new shipment observations while retaining evidence: %j",
    (time) => {
      const candidate = {
        ...packet,
        observations: packet.observations.map((observation) => ({
          ...observation,
          time,
        })),
      };
      expect(shipmentEvidence.safeParse(candidate).success).toBe(false);
      expect(retainedShipmentEvidence.parse(candidate)).toEqual(candidate);
      const result =
        preparePurchaseImportInput.shape.orders.element.shape.extraction.safeParse(
          {
            status: "ready",
            candidate: { ...order, shipments: [candidate] },
          },
        );
      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({
          path: ["candidate", "shipments", 0, "observations", 0, "time"],
          message: expect.stringContaining("needs a calendar date"),
        }),
      );
    },
  );

  it("refuses an unidentified trackingless package but retains a distinct source package", () => {
    expect(() =>
      extractedOrderCandidate.parse({
        ...order,
        shipments: [
          {
            ...packet,
            trackingNumber: null,
            sourceShipmentKey: null,
          },
        ],
      }),
    ).toThrow("stable source shipment key");
    expect(
      extractedOrderCandidate.parse({
        ...order,
        shipments: [
          {
            ...packet,
            trackingNumber: null,
          },
        ],
      }).shipments?.[0]?.distinctPackageEvidence,
    ).toBe(packet.distinctPackageEvidence);
  });

  it("requires linked shipment packets to name a selected Purchase", () => {
    const input = {
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-shipping",
      checksum: "a".repeat(64),
      disposition: {
        kind: "linked",
        event: "shipped",
        purchaseIds: ["PUR-ABCDE"],
        shipments: [{ purchaseId: "PUR-ABCDF", shipments: [packet] }],
      },
    };
    expect(() => mailResolveInput.parse(input)).toThrow("linked Purchase");
    expect(
      mailResolveInput.parse({
        ...input,
        disposition: {
          ...input.disposition,
          shipments: [{ purchaseId: "PUR-ABCDE", shipments: [packet] }],
        },
      }).disposition.kind,
    ).toBe("linked");
  });

  it("retains a typed candidate when an extraction needs review", () => {
    const outcome = importExtractionOutcome.parse({
      status: "needs_review",
      reason: "sum_mismatch",
      detail: "Printed total differs from the extracted lines.",
      candidate: {
        orderId: "ORDER-100",
        orderedAt: "2026-09-19T12:00:00.000Z",
        merchant: "Example Supply",
        currency: "USD",
        printedGrandTotal: 24,
        lines: [{ title: "Replacement filter", amount: 20 }],
        payments: [],
        allShipmentsDelivered: null,
      },
    });

    expect(outcome).toMatchObject({ status: "needs_review" });
    if (outcome.status !== "needs_review")
      throw new Error("Expected review outcome");
    expect(outcome.candidate.lines).toHaveLength(1);
  });

  it("decodes a historical extraction line with its stored default role", () => {
    expect(
      extractedPurchaseLine.parse({ title: "Replacement filter", amount: 24 })
        .lineKind,
    ).toBe("principal");
  });

  it("requires stable source identity for orderless receipts", () => {
    expect(() =>
      importSourceIdentity.parse({
        kind: "receipt_photo",
        externalKey: "",
        checksum: "not-a-checksum",
      }),
    ).toThrow("Too small");
  });

  it("reads a finished review's old fix as no fix, and refuses an unknown one", () => {
    for (const kind of ["receive_purchase", "relink_product"])
      expect(storedImportFix.parse({ kind, purchaseId: "synthetic" })).toBe(
        null,
      );
    expect(() => storedImportFix.parse({ kind: "synthetic_unknown" })).toThrow(
      "reconcile_source_order",
    );
  });
});
