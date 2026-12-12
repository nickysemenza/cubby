/**
 * Failures: a Mail import Run's package is refused without naming what to
 * change, so the agent repeats the same call.
 */
import { shipmentShortcode, vendorShortcode } from "@cubby/schemas/identifiers";
import type { RetainedShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { describe, expect, it } from "vite-plus/test";

import {
  verifyClaimedPackages,
  verifyCommitExistingProductCandidate,
  verifyKeyedLineProduct,
  verifyPrintedLineIdentity,
} from "./pi-write-scope";

const packet = (
  overrides: Partial<RetainedShipmentEvidence> = {},
): RetainedShipmentEvidence => ({
  shipmentId: null,
  sourceShipmentKey: null,
  distinctPackageEvidence: null,
  carrierId: null,
  carrierName: "Synthetic Parcel",
  trackingNumber: "1Z999AA10000000001",
  extraTrackingNumbers: [],
  purpose: "incoming",
  observations: [
    {
      sourceEventKey: null,
      kind: "in_transit",
      time: { kind: "date", value: "2026-03-04" },
      timeBasis: "stated_event",
      rawStatus: "In transit",
      location: null,
      carrierId: null,
      carrierName: null,
      trackingNumber: null,
    },
  ],
  ...overrides,
});

const retained = [{ number: "1Z999AA10000000001" }];

describe("Mail import Run package gate", () => {
  it("accepts a package the claimed Email prints", () => {
    expect(() => verifyClaimedPackages([packet()], retained)).not.toThrow();
  });

  it("names the field to clear for a supplied Shipment or carrier reference", () => {
    expect(() =>
      verifyClaimedPackages(
        [packet({ shipmentId: shipmentShortcode.parse("SHIP-AAAA") })],
        retained,
      ),
    ).toThrow(/omit shipmentId/u);
    expect(() =>
      verifyClaimedPackages(
        [packet({ carrierId: vendorShortcode.parse("VEN-AAAA") })],
        retained,
      ),
    ).toThrow(/set every carrierId to null/u);
  });

  it("lists the retained tracking numbers for an unprinted one", () => {
    expect(() =>
      verifyClaimedPackages(
        [packet({ trackingNumber: "1Z999AA10000000002" })],
        retained,
      ),
    ).toThrow(
      /1Z999AA10000000002 is not printed in the claimed Email; the claimed Email's retained tracking numbers are 1Z999AA10000000001/u,
    );
    expect(() => verifyClaimedPackages([packet()], [])).toThrow(
      /no retained tracking number at this checksum/u,
    );
  });
});

describe("Mail import Run commit product candidate gate", () => {
  it("accepts a Product returned on the prepared line even when claim candidates are empty", () => {
    expect(() =>
      verifyCommitExistingProductCandidate({
        productId: "PRD-SYN1",
        stableLineId: "line-1",
        claimCandidates: new Set(),
        preparedCandidates: [{ productId: "PRD-SYN1" }],
      }),
    ).not.toThrow();
  });

  it("accepts a Product from the claim candidates", () => {
    expect(() =>
      verifyCommitExistingProductCandidate({
        productId: "PRD-SYN2",
        stableLineId: "line-2",
        claimCandidates: new Set(["PRD-SYN2"]),
        preparedCandidates: [],
      }),
    ).not.toThrow();
  });

  it("names the line and Product when refusing an unoffered Product", () => {
    expect(() =>
      verifyCommitExistingProductCandidate({
        productId: "PRD-SYN9",
        stableLineId: "line-9",
        claimCandidates: new Set(["PRD-SYN1"]),
        preparedCandidates: [{ productId: "PRD-SYN2" }],
      }),
    ).toThrow(/product PRD-SYN9 for line line-9 is not among/u);
  });
});

describe("Mail import Run printed brand and model gate", () => {
  const printed =
    "Your order\nSynthetic Alpine Co RIDGE-AR Shell Jacket\nColor: Slate  Size: M";

  it("accepts a brand and model printed in any case", () => {
    expect(() =>
      verifyPrintedLineIdentity(
        {
          title: "Ridge Shell Jacket",
          brand: "synthetic alpine co",
          model: "ridge-ar",
        },
        printed,
      ),
    ).not.toThrow();
    expect(() =>
      verifyPrintedLineIdentity({ title: "Ridge Shell Jacket" }, null),
    ).not.toThrow();
  });

  it("refuses a brand the claimed Email does not print", () => {
    expect(() =>
      verifyPrintedLineIdentity(
        { title: "Ridge Shell Jacket", brand: "Synthetic Fjord Works" },
        printed,
      ),
    ).toThrow(/brand "Synthetic Fjord Works" is not printed/u);
  });

  it("refuses a model fragment, unprinted apparel proof fields, or an unread Email", () => {
    expect(() =>
      verifyPrintedLineIdentity(
        { title: "Ridge Shell Jacket", model: "RIDGE-ARX" },
        printed,
      ),
    ).toThrow(/model "RIDGE-ARX" is not printed/u);
    expect(() =>
      verifyPrintedLineIdentity(
        { title: "Ridge Shell Jacket", color: "Crimson" },
        printed,
      ),
    ).toThrow(/color "Crimson" is not printed/u);
    expect(() =>
      verifyPrintedLineIdentity(
        { title: "Ridge Shell Jacket", size: "XL" },
        printed,
      ),
    ).toThrow(/size "XL" is not printed/u);
    expect(() =>
      verifyPrintedLineIdentity(
        { title: "Ridge Shell Jacket", fit: "Relaxed" },
        printed,
      ),
    ).toThrow(/fit "Relaxed" is not printed/u);
    expect(() =>
      verifyPrintedLineIdentity(
        { title: "Ridge Shell Jacket", model: "RIDGE-AR" },
        null,
      ),
    ).toThrow(/model "RIDGE-AR" is not printed/u);
  });
});

describe("Mail import Run keyed line Product gate", () => {
  it("accepts the one Product owning the line's identifier", () => {
    expect(() =>
      verifyKeyedLineProduct({
        productId: "PRD-SYN1",
        identifierOwners: new Set(["PRD-SYN1"]),
        provenWinner: null,
        identifierSource: "synthetic-shop",
      }),
    ).not.toThrow();
  });

  it("accepts a live proven winner when no Product owns the identifier", () => {
    expect(() =>
      verifyKeyedLineProduct({
        productId: "PRD-SYN2",
        identifierOwners: new Set(),
        provenWinner: "PRD-SYN2",
        identifierSource: null,
      }),
    ).not.toThrow();
  });

  it("refuses live proof when another Product owns the identifier", () => {
    expect(() =>
      verifyKeyedLineProduct({
        productId: "PRD-SYN2",
        identifierOwners: new Set(["PRD-SYN3"]),
        provenWinner: "PRD-SYN2",
        identifierSource: "synthetic-shop",
      }),
    ).toThrow(/PRD-SYN3 already own it/u);
  });

  it("names the Product live proof chose instead, or the missing proof", () => {
    expect(() =>
      verifyKeyedLineProduct({
        productId: "PRD-SYN2",
        identifierOwners: new Set(),
        provenWinner: "PRD-SYN4",
        identifierSource: "synthetic-shop",
      }),
    ).toThrow(/prove PRD-SYN4 instead/u);
    expect(() =>
      verifyKeyedLineProduct({
        productId: "PRD-SYN2",
        identifierOwners: new Set(),
        provenWinner: null,
        identifierSource: null,
      }),
    ).toThrow(/no configured product identifier source/u);
  });
});
