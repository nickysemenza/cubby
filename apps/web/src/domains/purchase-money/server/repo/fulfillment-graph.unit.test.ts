import {
  parseEntityId,
  type LedgerPartyId,
  type PurchaseId,
  type ShipmentId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import {
  carrierOnlyEmailTrackingRefBranchSql,
  chooseShipmentPurchase,
  emailTrackingRefCandidatesSql,
  extractShopPayloadOrderId,
  purchaseOwnerMatchesParty,
  purchaseOwnerMatchesPartySql,
  selectShopOrderBridgePurchase,
} from "~/domains/purchase-money/server/repo/fulfillment-graph";

const pgDialect = new PgDialect();

const PARTY_A: LedgerPartyId = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000000001",
);
const PARTY_B: LedgerPartyId = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000000002",
);
const VENDOR_1: VendorId = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000011",
);
const VENDOR_2: VendorId = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000012",
);
const PURCHASE_1: PurchaseId = parseEntityId(
  "purchase",
  "00000000-0000-4000-8000-000000000101",
);
const PURCHASE_2: PurchaseId = parseEntityId(
  "purchase",
  "00000000-0000-4000-8000-000000000102",
);
const SHIPMENT_1: ShipmentId = parseEntityId(
  "shipment",
  "00000000-0000-4000-8000-000000000201",
);
const SHIPMENT_2: ShipmentId = parseEntityId(
  "shipment",
  "00000000-0000-4000-8000-000000000202",
);

describe("purchaseOwnerMatchesParty / purchaseOwnerMatchesPartySql", () => {
  it("prioritizes purchaserOverrideId over accountPartyId and supports both modes", () => {
    // Override wins over account owner
    expect(
      purchaseOwnerMatchesParty({
        purchaserOverrideId: PARTY_A,
        accountPartyId: PARTY_B,
        partyId: PARTY_A,
      }),
    ).toBe(true);
    expect(
      purchaseOwnerMatchesParty({
        purchaserOverrideId: PARTY_A,
        accountPartyId: PARTY_B,
        partyId: PARTY_B,
      }),
    ).toBe(false);

    // Override set with no VendorAccount blocks another member
    expect(
      purchaseOwnerMatchesParty({
        purchaserOverrideId: PARTY_B,
        accountPartyId: null,
        partyId: PARTY_A,
      }),
    ).toBe(false);

    // Unowned purchase passes allowUnowned but fails requireKnownOwner
    expect(
      purchaseOwnerMatchesParty({
        purchaserOverrideId: null,
        accountPartyId: null,
        partyId: PARTY_A,
        mode: "allowUnowned",
      }),
    ).toBe(true);
    expect(
      purchaseOwnerMatchesParty({
        purchaserOverrideId: null,
        accountPartyId: null,
        partyId: PARTY_A,
        mode: "requireKnownOwner",
      }),
    ).toBe(false);
  });

  it("renders canonical coalesce SQL predicates for allowUnowned and requireKnownOwner", () => {
    const allowSql = pgDialect.sqlToQuery(
      purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`"Email"."ledgerPartyId"`,
      }),
    ).sql;
    expect(allowSql).toBe(
      '(coalesce(p."purchaserOverrideId", account."ledgerPartyId") IS NULL OR coalesce(p."purchaserOverrideId", account."ledgerPartyId") = "Email"."ledgerPartyId")',
    );

    const strictSql = pgDialect.sqlToQuery(
      purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`"Email"."ledgerPartyId"`,
        mode: "requireKnownOwner",
      }),
    ).sql;
    expect(strictSql).toBe(
      '(coalesce(p."purchaserOverrideId", account."ledgerPartyId") = "Email"."ledgerPartyId")',
    );
  });
});

describe("selectShopOrderBridgePurchase", () => {
  it("matches when both vendorIds are non-null and equal (guard a)", () => {
    const result = selectShopOrderBridgePurchase({
      shopOrderVendorId: VENDOR_1,
      candidates: [
        {
          shipmentId: SHIPMENT_1,
          purchaseId: PURCHASE_1,
          purchaseVendorId: VENDOR_1,
          trackingNumber: "1Z999AA10123456784",
        },
      ],
    });
    expect(result.matchedPurchaseId).toBe(PURCHASE_1);
    expect(result.unconfirmedVendorMismatches).toEqual([]);
  });

  it("matches when either vendorId is null (guard b)", () => {
    expect(
      selectShopOrderBridgePurchase({
        shopOrderVendorId: null,
        candidates: [
          {
            shipmentId: SHIPMENT_1,
            purchaseId: PURCHASE_1,
            purchaseVendorId: VENDOR_1,
            trackingNumber: null,
          },
        ],
      }).matchedPurchaseId,
    ).toBe(PURCHASE_1);

    expect(
      selectShopOrderBridgePurchase({
        shopOrderVendorId: VENDOR_1,
        candidates: [
          {
            shipmentId: SHIPMENT_1,
            purchaseId: PURCHASE_1,
            purchaseVendorId: null,
            trackingNumber: null,
          },
        ],
      }).matchedPurchaseId,
    ).toBe(PURCHASE_1);
  });

  it("rejects vendor mismatch unless confirmed by a shared Email pair (guard c)", () => {
    const unconfirmed = selectShopOrderBridgePurchase({
      shopOrderVendorId: VENDOR_1,
      candidates: [
        {
          shipmentId: SHIPMENT_1,
          purchaseId: PURCHASE_1,
          purchaseVendorId: VENDOR_2,
          trackingNumber: "1Z-999-AA10-1234-56784",
        },
      ],
    });
    expect(unconfirmed.matchedPurchaseId).toBeNull();
    expect(unconfirmed.unconfirmedVendorMismatches).toEqual([
      {
        shipmentId: SHIPMENT_1,
        purchaseId: PURCHASE_1,
        normalizedTracking: "1Z999AA10123456784",
      },
    ]);

    const confirmed = selectShopOrderBridgePurchase({
      shopOrderVendorId: VENDOR_1,
      candidates: [
        {
          shipmentId: SHIPMENT_1,
          purchaseId: PURCHASE_1,
          purchaseVendorId: VENDOR_2,
          trackingNumber: "1Z-999-AA10-1234-56784",
        },
      ],
      confirmedShipmentPurchasePairs: new Set([`${SHIPMENT_1}:${PURCHASE_1}`]),
    });
    expect(confirmed.matchedPurchaseId).toBe(PURCHASE_1);
    expect(confirmed.unconfirmedVendorMismatches).toEqual([]);
  });

  it("returns null on ambiguity across distinct Purchases, and deduplicates multiple Shipments for one Purchase", () => {
    expect(
      selectShopOrderBridgePurchase({
        shopOrderVendorId: VENDOR_1,
        candidates: [
          {
            shipmentId: SHIPMENT_1,
            purchaseId: PURCHASE_1,
            purchaseVendorId: VENDOR_1,
            trackingNumber: null,
          },
          {
            shipmentId: SHIPMENT_2,
            purchaseId: PURCHASE_1,
            purchaseVendorId: VENDOR_1,
            trackingNumber: null,
          },
        ],
      }).matchedPurchaseId,
    ).toBe(PURCHASE_1);

    expect(
      selectShopOrderBridgePurchase({
        shopOrderVendorId: VENDOR_1,
        candidates: [
          {
            shipmentId: SHIPMENT_1,
            purchaseId: PURCHASE_1,
            purchaseVendorId: VENDOR_1,
            trackingNumber: null,
          },
          {
            shipmentId: SHIPMENT_2,
            purchaseId: PURCHASE_2,
            purchaseVendorId: VENDOR_1,
            trackingNumber: null,
          },
        ],
      }).matchedPurchaseId,
    ).toBeNull();
  });
});

describe("extractShopPayloadOrderId", () => {
  it("extracts merchant_order_id or order_number and ignores blank values", () => {
    expect(extractShopPayloadOrderId({ merchant_order_id: "SYN-42001" })).toBe(
      "SYN-42001",
    );
    expect(extractShopPayloadOrderId({ order_number: 88219 })).toBe("88219");
    expect(extractShopPayloadOrderId({ merchant_order_id: "   " })).toBeNull();
    expect(extractShopPayloadOrderId(null)).toBeNull();
  });
});

describe("chooseShipmentPurchase", () => {
  const linked = (
    purchaseId: PurchaseId,
    overrides: Partial<{
      vendorId: VendorId | null;
      purchaserOverrideId: string | null;
      accountPartyId: string | null;
    }> = {},
  ) => ({
    purchaseId,
    vendorId: VENDOR_1,
    purchaserOverrideId: null,
    accountPartyId: PARTY_A,
    ...overrides,
  });

  // The carrier notice prints `W…` while the Purchase holds `B…`: the order
  // number names nothing, and the tracking-linked order Email bridges.
  it("links through a tracking-linked Email when the order number names no Purchase", () => {
    expect(
      chooseShipmentPurchase({
        trackingLinked: [linked(PURCHASE_1), linked(PURCHASE_1)],
        orderPurchaseId: null,
        ownerIds: [PARTY_A],
        vendorIds: [],
      }),
    ).toEqual({ purchaseId: PURCHASE_1, via: "tracking" });
  });

  it("links when both identities agree and falls back to the order number alone", () => {
    expect(
      chooseShipmentPurchase({
        trackingLinked: [linked(PURCHASE_1)],
        orderPurchaseId: PURCHASE_1,
        ownerIds: [PARTY_A],
        vendorIds: [VENDOR_1],
      }),
    ).toEqual({ purchaseId: PURCHASE_1, via: "tracking" });
    expect(
      chooseShipmentPurchase({
        trackingLinked: [],
        orderPurchaseId: PURCHASE_2,
        ownerIds: [PARTY_A],
        vendorIds: [],
      }),
    ).toEqual({ purchaseId: PURCHASE_2, via: "order" });
  });

  it.each([
    [
      "tracking-linked Emails name two Purchases",
      {
        trackingLinked: [linked(PURCHASE_1), linked(PURCHASE_2)],
        orderPurchaseId: null,
      },
    ],
    [
      "the tracking bridge and the order number disagree",
      { trackingLinked: [linked(PURCHASE_1)], orderPurchaseId: PURCHASE_2 },
    ],
    [
      "another member owns the bridged Purchase",
      {
        trackingLinked: [linked(PURCHASE_1, { accountPartyId: PARTY_B })],
        orderPurchaseId: null,
      },
    ],
    [
      "a source owner the purchaser override excludes",
      {
        trackingLinked: [linked(PURCHASE_1, { purchaserOverrideId: PARTY_B })],
        orderPurchaseId: null,
      },
    ],
    [
      "an attributed Vendor contradicts the bridged Purchase",
      {
        trackingLinked: [linked(PURCHASE_1, { vendorId: VENDOR_2 })],
        orderPurchaseId: null,
        vendorIds: [VENDOR_1],
      },
    ],
  ])("abstains when %s", (_case, input) => {
    expect(
      chooseShipmentPurchase({
        ownerIds: [PARTY_A],
        vendorIds: [],
        ...input,
      }),
    ).toBeNull();
  });
});

describe("carrierOnlyEmailTrackingRefBranchSql", () => {
  it("uses a single exact EmailTrackingRef lookup for non-USPS numbers", () => {
    const branch = carrierOnlyEmailTrackingRefBranchSql("1Z999AA10123456789");
    expect(branch).not.toBeNull();
    const compiled = pgDialect.sqlToQuery(branch!);
    expect(compiled.sql).toContain('FROM "EmailTrackingRef" tr');
    expect(compiled.sql).toContain('tr."normalizedNumber" = $1::text');
    expect(compiled.sql).not.toContain("'420'");
    expect(compiled.params).toEqual(["1Z999AA10123456789"]);
  });

  it("unions exact and legacy 420-range EmailTrackingRef lookups for USPS numbers", () => {
    const usps = "9400109206094434000015";
    const branch = carrierOnlyEmailTrackingRefBranchSql(`42094110${usps}`);
    expect(branch).not.toBeNull();
    const compiled = pgDialect.sqlToQuery(branch!);
    expect(compiled.sql).toContain('tr."normalizedNumber" = $1::text');
    expect(compiled.sql).toContain("UNION");
    expect(compiled.sql).toContain("tr.\"normalizedNumber\" >= '420'");
    expect(compiled.sql).toContain("tr.\"normalizedNumber\" < '421'");
    expect(compiled.params).toEqual([usps, usps]);
  });

  it("strips punctuation to match EmailTrackingRef normalization when >= 8 alphanumerics", () => {
    const branch = carrierOnlyEmailTrackingRefBranchSql("AB-1234567");
    expect(branch).not.toBeNull();
    const compiled = pgDialect.sqlToQuery(branch!);
    expect(compiled.params).toEqual(["AB1234567"]);
  });

  it("returns null when fewer than 8 alphanumeric characters remain (not stored in EmailTrackingRef)", () => {
    expect(carrierOnlyEmailTrackingRefBranchSql("12-34-56")).toBeNull();
  });
});

describe("emailTrackingRefCandidatesSql", () => {
  it("uses a single exact ANY lookup when no USPS numbers are present", () => {
    const branch = emailTrackingRefCandidatesSql([
      "1Z999AA10123456789",
      "AB-1234567",
    ]);
    expect(branch).not.toBeNull();
    const compiled = pgDialect.sqlToQuery(branch!);
    expect(compiled.sql).toContain('FROM "EmailTrackingRef" tr');
    expect(compiled.sql).not.toContain("UNION");
    expect(compiled.sql).not.toContain("'420'");
  });

  it("unions exact and 420-range lookups when a USPS number is present", () => {
    const usps = "9400109206094434000015";
    const branch = emailTrackingRefCandidatesSql([
      "1Z999AA10123456789",
      `42094110${usps}`,
    ]);
    expect(branch).not.toBeNull();
    const compiled = pgDialect.sqlToQuery(branch!);
    expect(compiled.sql).toContain("UNION");
    expect(compiled.sql).toContain("tr.\"normalizedNumber\" >= '420'");
    expect(compiled.sql).toContain("tr.\"normalizedNumber\" < '421'");
  });

  it("returns null when all inputs are shorter than 8 alphanumerics", () => {
    expect(emailTrackingRefCandidatesSql(["12-34-56", ""])).toBeNull();
  });
});
