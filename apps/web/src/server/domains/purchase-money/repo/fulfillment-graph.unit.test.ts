import {
  parseEntityId,
  parseShortcodeFor,
  type EmailId,
  type LedgerPartyId,
  type PurchaseId,
  type ShipmentId,
  type ShopOrderId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { emailState } from "~/server/domains/email/repo/email-state";
import {
  extractShopPayloadOrderId,
  purchaseOwnerMatchesParty,
  purchaseOwnerMatchesPartySql,
  selectShopOrderBridgePurchase,
} from "~/server/domains/purchase-money/repo/fulfillment-graph";
import type { Pure } from "~/server/kernel/declare";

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
const EMAIL_1: EmailId = parseEntityId(
  "email",
  "00000000-0000-4000-8000-000000000301",
);
const SHOP_ORDER_1: ShopOrderId = parseEntityId(
  "shopOrder",
  "00000000-0000-4000-8000-000000000401",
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

describe("emailState reconciliation with shipment-bridged links", () => {
  const runEmailState = (overrides: {
    purchaserOverrideId?: LedgerPartyId | null;
    links?: Parameters<typeof emailState.reconcile>[0]["links"];
    suggestions?: Parameters<typeof emailState.reconcile>[0]["suggestions"];
  }) => {
    const patches: Array<{
      target: unknown;
      id: string;
      values: Record<string, unknown>;
    }> = [];
    const gaps: string[] = [];
    const pure = fromPartial<Pure>({
      assignments: () => new Map(),
      existingBindings: () => [],
      decision: () => null,
      reference: (_entity: unknown, ref: string) => ref,
      patch: (target: unknown, id: string, values: Record<string, unknown>) => {
        patches.push({ target, id, values });
      },
      gap: {
        agent: (input: string) => gaps.push(`agent:${input}`),
        evidence: (input: string) => gaps.push(`evidence:${input}`),
        hold: (input: string) => gaps.push(`hold:${input}`),
        answer: (input: string) => gaps.push(`answer:${input}`),
      },
      done: () => fromPartial({}),
    });

    const now = new Date("2026-06-15T12:00:00Z");
    emailState.reconcile(
      fromPartial({
        key: EMAIL_1,
        row: {
          id: EMAIL_1,
          shortcode: parseShortcodeFor("email", "EML-SYN2"),
          checksum: "a".repeat(64),
          status: "unsettled",
          classification: "related",
          classificationStage: "rule",
          classificationReason: null,
          classificationVersion: null,
          ledgerPartyId: PARTY_A,
          orderMailId: null,
          runId: null,
          executionPolicy: "import",
          importAttempts: null,
          createdAt: now,
          deletedAt: null,
        },
        predictions: [],
        observations: [],
        events: [],
        purchases: [
          {
            id: PURCHASE_1,
            shortcode: parseShortcodeFor("purchase", "PUR-SYN2"),
            vendorId: VENDOR_1,
            orderId: "SYN-ORDER-1",
            vendorAccountId: null,
            purchaserOverrideId: overrides.purchaserOverrideId ?? null,
            statedTotal: 2500n,
            date: "2026-06-14",
            deletedAt: null,
          },
        ],
        accounts: [],
        owners: [],
        bindings: [],
        links: overrides.links ?? [],
        groups: new Map(),
        standingLinks: [],
        suggestions: overrides.suggestions ?? [],
        shipmentLinks: [
          {
            emailId: EMAIL_1,
            purchaseId: PURCHASE_1,
            shipmentId: SHIPMENT_1,
            shopOrderId: SHOP_ORDER_1,
          },
        ],
        snapshot: undefined,
        importQuestion: undefined,
        at: now,
        operations: [],
        runs: [],
      }),
      pure,
    );

    const snapshotPatch = patches.find((p) => "relationshipFacts" in p.values);
    return { snapshotPatch, gaps };
  };

  it("converges an unsettled shipping email to linked with zero gaps via shipmentLinks", () => {
    const { snapshotPatch, gaps } = runEmailState({
      suggestions: [
        {
          emailId: EMAIL_1,
          purchaseId: PURCHASE_1,
          eventId: "00000000-0000-4000-8000-000000000901",
          automatic: false,
        },
      ],
    });
    expect(gaps).toEqual([]);
    expect(snapshotPatch?.values.relationshipFacts).toMatchObject({
      linked: true,
      linkState: "linked",
      outcome: { outcome: "linked" },
    });
  });

  it("refuses shipmentLinks when Purchase purchaserOverrideId belongs to another member", () => {
    const { snapshotPatch } = runEmailState({
      purchaserOverrideId: PARTY_B,
    });
    expect(snapshotPatch?.values.relationshipFacts).toMatchObject({
      linked: false,
      linkState: "none",
    });
  });

  it("never overrides an explicit member distinct decision with shipmentLinks", () => {
    const { snapshotPatch } = runEmailState({
      links: [
        fromPartial({
          id: "00000000-0000-4000-8000-000000000999",
          eventId: "00000000-0000-4000-8000-000000000901",
          emailId: EMAIL_1,
          purchaseId: PURCHASE_1,
          decision: "distinct",
          evidenceChecksum: "a".repeat(64),
          proposedBy: "member",
          active: true,
        }),
      ],
    });
    expect(snapshotPatch?.values.relationshipFacts).toMatchObject({
      linked: false,
      linkState: "distinct",
    });
  });
});
