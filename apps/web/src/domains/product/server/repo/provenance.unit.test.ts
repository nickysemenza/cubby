import { describe, expect, it } from "vite-plus/test";

import {
  type DecisionRow,
  type PurchaserResolution,
  opaqueRef,
} from "~/server/generic/field-explanation/repo/provenance-kit";

import {
  buildProductApparelFacts,
  buildProductOwnerRoleAndFact,
  buildProductPurchaserRole,
  productAttributionSource,
} from "./provenance";

const product = { entityKind: "product", entityId: "p-synthetic" } as const;
const ownerEntry = (id: string, amountValue: number, amountUnit = "each") => ({
  id,
  shortcode: id,
  amountValue,
  amountUnit,
  ownershipMode: "explicit",
  ownerLedgerPartyId: id,
  ownerShortcode: id,
  ownerName: id,
});

describe("product provenance", () => {
  it("lists distinct purchasers without inventing a split across Orders", () => {
    const purchases = new Map<string, PurchaserResolution>();
    for (let index = 0; index < 10; index++) {
      const name = index < 9 ? "Alex" : "Sam";
      const id = `order-${index}`;
      purchases.set(id, {
        purchaserShortcode: name,
        purchaserName: name,
        overrideShortcode: null,
        overrideName: null,
        sourceLayer: "order",
        sourceLabel: "Order purchaser",
        sourceRef: { entityKind: "purchase", entityId: id },
      });
    }
    expect(
      buildProductPurchaserRole([...purchases.keys()], purchases),
    ).toMatchObject({
      summary: "Alex · Sam",
      state: "mixed",
      sourceRef: null,
      shares: [],
    });
    expect(buildProductPurchaserRole(["order-0"], purchases)).toMatchObject({
      summary: "Alex",
      state: "resolved",
      sourceRef: { entityKind: "purchase", entityId: "order-0" },
      shares: [{ sharePercent: 100 }],
    });
  });

  it("links the single contributing Expense and omits a link for aggregates", () => {
    const codes = new Map([
      ["latest", "e-latest"],
      ["contributing", "e-contributing"],
    ]);
    const contributor = { expenseId: "contributing", weight: 1 };
    expect(productAttributionSource([contributor, contributor], codes)).toEqual(
      {
        entityKind: "expense",
        entityId: "e-contributing",
      },
    );
    expect(
      productAttributionSource(
        [contributor, { expenseId: "latest", weight: 1 }],
        codes,
      ),
    ).toBeNull();
  });

  it("uses each apparel field's own decision and identifies stored values", () => {
    const at = new Date("2026-01-01");
    const decisions = new Map<string, DecisionRow>([
      [
        "fit",
        { id: "fit-edit", field: "fit", actorKind: "member", kind: "set", at },
      ],
      [
        "color",
        {
          id: "color-fill",
          field: "color",
          actorKind: "system",
          kind: "set",
          at,
        },
      ],
    ]);
    const facts = buildProductApparelFacts(
      product.entityId,
      product,
      { sizeSystem: "US", size: "10", color: "Blue", fit: "Regular" },
      decisions,
    );
    expect(
      facts.map((fact) => ({
        field: fact.whyField,
        value: fact.effectiveValue,
        layer: fact.winningLayer,
        ref: fact.candidates[0]?.entityRef,
        evidence: fact.candidates[0]?.evidenceRef,
      })),
    ).toEqual([
      {
        field: "size",
        value: "10",
        layer: "policy",
        ref: product,
        evidence: null,
      },
      {
        field: "sizeSystem",
        value: "US",
        layer: "policy",
        ref: product,
        evidence: null,
      },
      {
        field: "color",
        value: "Blue",
        layer: "policy",
        ref: product,
        evidence: opaqueRef("dec", "color-fill"),
      },
      {
        field: "fit",
        value: "Regular",
        layer: "manual",
        ref: product,
        evidence: opaqueRef("dec", "fit-edit"),
      },
    ]);
  });

  it("uses fractional stock amounts and omits shares for incomparable units", () => {
    const read = (amountUnit: string) =>
      buildProductOwnerRoleAndFact(
        product.entityId,
        [ownerEntry("Alex", 0.5), ownerEntry("Sam", 1, amountUnit)],
        new Map(),
      ).role;
    expect(read("each").shares.map((share) => share.sharePercent)).toEqual([
      33.3, 66.7,
    ]);
    expect(read("lb")).toMatchObject({
      summary: "Alex · Sam",
      state: "mixed",
      shares: [],
    });
  });

  it("keeps an unknown inherited owner unset and an explicit household resolved as household", () => {
    const row = {
      ...ownerEntry("stock", 1),
      ownerLedgerPartyId: null,
      ownerShortcode: null,
      ownerName: null,
    };
    const read = (ownershipMode: string) =>
      buildProductOwnerRoleAndFact(
        product.entityId,
        [{ ...row, ownershipMode }],
        new Map(),
      );
    expect(read("inherit")).toMatchObject({
      role: { summary: "Unknown", state: "unset", shares: [] },
      fact: { effectiveValue: null, state: "unset" },
    });
    expect(read("explicit").role).toMatchObject({
      summary: "Household",
      state: "household",
      shares: [{ sharePercent: 100 }],
    });
  });
});
