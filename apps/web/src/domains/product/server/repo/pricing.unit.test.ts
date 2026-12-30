import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { MAX_KIT_PROJECTION_DEPTH } from "./kit-projection";
import {
  effectiveProductPriceSql,
  resolveProductPriceField,
  resolveProductPricing,
} from "./pricing";
import { expectedQuantitySql } from "./quantity-ledger";

describe("resolveProductPricing", () => {
  it("uses a weighted all-history unit cost", () => {
    expect(
      resolveProductPricing(null, {
        knownCost: 34,
        knownExpenseCount: 2,
        unknownExpenseCount: 0,
        knownUnitCount: 5,
      }),
    ).toMatchObject({
      derivedPrice: 6.8,
      effectivePrice: 6.8,
      source: "derived",
      knownExpenseCount: 2,
      unknownExpenseCount: 0,
      knownUnitCount: 5,
      partial: false,
    });
  });

  it("keeps the manual override while exposing partial derivation", () => {
    expect(
      resolveProductPricing(9.99, {
        knownCost: 10,
        knownExpenseCount: 1,
        unknownExpenseCount: 2,
        knownUnitCount: 3,
      }),
    ).toMatchObject({
      derivedPrice: 3.33,
      effectivePrice: 9.99,
      source: "explicit",
      knownExpenseCount: 1,
      unknownExpenseCount: 2,
      knownUnitCount: 3,
      partial: true,
    });
  });

  it("does not invent a price when every quantity is unknown", () => {
    expect(
      resolveProductPricing(null, {
        knownCost: 0,
        knownExpenseCount: 0,
        unknownExpenseCount: 3,
        knownUnitCount: 0,
      }),
    ).toMatchObject({
      derivedPrice: null,
      recordedPrice: null,
      effectivePrice: null,
      source: "none",
      knownExpenseCount: 0,
      unknownExpenseCount: 3,
      knownUnitCount: 0,
      partial: false,
    });
  });

  it("falls back to a saved Price (including $0) only when explicit and derived are absent, and ignores it for services", () => {
    const saved = {
      id: testShortcode("price", "PRC-SAVED"),
      price: 14.5,
      estimated: false,
      seller: "Synthetic Depot",
    };
    const fallback = resolveProductPricing(null, undefined, saved);
    expect(fallback).toMatchObject({
      derivedPrice: null,
      recordedPrice: saved,
      effectivePrice: 14.5,
      source: "derived",
    });
    expect(resolveProductPriceField(null, fallback)).toEqual({
      mode: "inherit",
      storedValue: null,
      value: 14.5,
      assignmentAllowed: true,
      fallbackValue: 14.5,
      source: "saved price",
      sourceEntity: {
        entityKind: "price",
        entityId: saved.id,
        name: "Synthetic Depot",
      },
      fallbackSource: {
        entityKind: "price",
        entityId: saved.id,
        name: "Synthetic Depot",
      },
      matchesFallback: false,
      canReset: false,
    });

    const free = resolveProductPricing(null, undefined, {
      ...saved,
      price: 0,
      estimated: true,
      seller: null,
    });
    expect(free).toMatchObject({
      effectivePrice: 0,
      source: "derived",
    });
    expect(resolveProductPriceField(null, free)).toMatchObject({
      value: 0,
      fallbackValue: 0,
      source: "saved price estimate",
      sourceEntity: { entityKind: "price", entityId: saved.id, name: null },
    });

    const bought = resolveProductPricing(
      null,
      {
        knownCost: 20,
        knownExpenseCount: 1,
        unknownExpenseCount: 0,
        knownUnitCount: 2,
      },
      saved,
    );
    expect(bought).toMatchObject({
      derivedPrice: 10,
      recordedPrice: saved,
      effectivePrice: 10,
      source: "derived",
    });
    expect(resolveProductPriceField(null, bought)).toMatchObject({
      value: 10,
      fallbackValue: 10,
      source: "expense-derived unit price",
      sourceEntity: null,
      fallbackSource: null,
    });

    const manual = resolveProductPricing(19, undefined, saved);
    expect(manual).toMatchObject({
      effectivePrice: 19,
      source: "explicit",
    });
    expect(resolveProductPriceField(19, manual)).toMatchObject({
      mode: "explicit",
      value: 19,
      fallbackValue: 14.5,
      sourceEntity: null,
      fallbackSource: {
        entityKind: "price",
        entityId: saved.id,
        name: "Synthetic Depot",
      },
    });

    const service = resolveProductPricing(
      null,
      {
        service: true,
        knownCost: 0,
        knownExpenseCount: 0,
        unknownExpenseCount: 0,
        knownUnitCount: 0,
      },
      saved,
    );
    expect(service).toMatchObject({
      derivedPrice: null,
      recordedPrice: null,
      effectivePrice: null,
      source: "none",
    });
    expect(resolveProductPriceField(null, service, true)).toMatchObject({
      value: null,
      emptyReason: "not_applicable",
      source: "not applicable to services",
      sourceEntity: null,
      fallbackSource: null,
    });
  });
});

/**
 * Kit-share rounding boundary: real recursive kit shares and counts live in
 * `list.integration.test.ts`; here we pin cent rounding of a fractional share
 * with zero own expenses.
 */
describe("resolveProductPricing over a projected kit share", () => {
  it("prices a nine-part kit at its rounded per-part share", () => {
    // $199 × 1/9 projected onto one unit.
    expect(
      resolveProductPricing(null, {
        knownCost: 199 / 9,
        knownExpenseCount: 0,
        unknownExpenseCount: 0,
        knownUnitCount: 1,
      }).derivedPrice,
    ).toBe(22.11);
  });
});

describe("effectiveProductPriceSql", () => {
  // Golden-SQL guard for the direct SQL helper used by field-reset source
  // reads (Product root-list sorting/filtering/aggregation reads stored
  // `productReadPriceSql`). Both must select on `lineKind = 'principal'` in
  // lockstep with `loadProductPricing` so tax/shipping/fee rows never
  // contribute to derived price.
  it("filters the derived-price subquery to principal Expense lines", () => {
    expect(effectiveProductPriceSql()).toContain(
      `kpe."lineKind" = 'principal'`,
    );
  });

  it("falls back to the best live each-unit saved Price without filtering out $0", () => {
    const generated = effectiveProductPriceSql();
    expect(generated).toContain(`FROM "Price" spr`);
    expect(generated).toContain(`spr."amountUnit" = 'each'`);
    expect(generated).toContain(
      `ORDER BY spr."estimated", spr."seenOn" DESC, spr."id" LIMIT 1`,
    );
    expect(generated).not.toContain(`spr."priceMinor" > 0`);
  });

  // Both correlated twins walk `ProductComponent` recursively, and the bound is
  // the only thing stopping a pre-existing cycle from spinning inside a
  // `WITH RECURSIVE` — a read path cannot assume the graph is acyclic. Deleting
  // it typechecks, passes every arithmetic test, and hangs the Product list.
  it.each([
    ["derived price", effectiveProductPriceSql()],
    ["expected quantity", expectedQuantitySql()],
  ])("caps the kit walk in the %s twin", (_label, generated) => {
    expect(generated).toContain(`ka.depth < ${MAX_KIT_PROJECTION_DEPTH}`);
  });
});
