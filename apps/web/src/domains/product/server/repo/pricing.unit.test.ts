import { describe, expect, it } from "vite-plus/test";

import { MAX_KIT_PROJECTION_DEPTH } from "./kit-projection";
import { effectiveProductPriceSql, resolveProductPricing } from "./pricing";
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
      effectivePrice: null,
      source: "none",
      knownExpenseCount: 0,
      unknownExpenseCount: 3,
      knownUnitCount: 0,
      partial: false,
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
