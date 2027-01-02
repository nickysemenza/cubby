import { shortcode } from "@cubby/schemas/identifiers";
import {
  MAX_SPLIT_EXPENSE_PARTS,
  purchaseSplitCheckInput,
  type SplitPartDraft,
} from "@cubby/schemas/purchase";
import { describe, expect, it } from "vite-plus/test";

import {
  checkSplitDraft,
  startSplitDraft,
  type SplitOriginal,
} from "./purchase-split-draft";

const original = (overrides: Partial<SplitOriginal> = {}): SplitOriginal => ({
  name: "Sample combo kit",
  cost: 30,
  costType: "materials",
  trade: "other",
  spendingCategoryId: null,
  projectId: null,
  productId: null,
  productName: null,
  productQuantity: null,
  purchaseId: shortcode("PUR-4K7M"),
  unitemized: false,
  hasAttribution: false,
  imported: false,
  ...overrides,
});

const part = (overrides: Partial<SplitPartDraft> = {}): SplitPartDraft => ({
  name: "Part",
  cost: "10.00",
  costType: "materials",
  trade: "other",
  projectId: "",
  keepProduct: false,
  productQuantity: "",
  ...overrides,
});

const check = (
  parts: SplitPartDraft[],
  base: SplitOriginal = original(),
  attributionPolicy?: "inherit" | "clear",
) =>
  checkSplitDraft(base, {
    expenseId: shortcode("EXP-4K7M"),
    attributionPolicy,
    parts,
  });

describe("checkSplitDraft", () => {
  it("accepts parts that conserve the original cost and returns the exact body", () => {
    const result = check([
      part({ name: " Saw ", cost: "10" }),
      part({ name: "Blade", cost: "20.00", trade: null }),
    ]);
    expect(result.reason).toBeNull();
    expect(result.delta).toBe(0);
    expect(result.split).toMatchObject({
      expenseId: shortcode("EXP-4K7M"),
      parts: [
        { name: "Saw", cost: 10, productId: null, projectId: null },
        { name: "Blade", cost: 20, trade: null },
      ],
    });
  });

  it("refuses a one-cent mismatch and says which way", () => {
    const over = check([part({ cost: "10.01" }), part({ cost: "20" })]);
    expect(over.split).toBeNull();
    expect(over.delta).toBe(0.01);
    expect(over.reason).toMatch(/exactly/);
    expect(over.note).toMatch(/\$0\.01 over/);
    const under = check([part({ cost: "10" }), part({ cost: "19.99" })]);
    expect(under.delta).toBe(-0.01);
    expect(under.note).toMatch(/\$0\.01 under/);
  });

  it("reads a blank cost as zero, as the form always has", () => {
    const result = check([part({ cost: "30" }), part({ cost: "" })]);
    expect(result.reason).toBeNull();
    expect(result.split?.parts[1]?.cost).toBe(0);
  });

  it("does not reconcile against an original with no cost", () => {
    const result = check(
      [part({ cost: "5" }), part({ cost: "7" })],
      original({ cost: null }),
    );
    expect(result.reason).toBeNull();
    expect(result.delta).toBeNull();
    expect(result.note).toMatch(/no cost recorded/);
  });

  it("refuses a blank part cost when the original has none, never inventing $0", () => {
    const result = check(
      [part({ cost: "5" }), part({ cost: "" })],
      original({ cost: null }),
    );
    expect(result.split).toBeNull();
    expect(result.reason).toMatch(/Part 2: enter a cost/);
    expect(result.reason).toMatch(/no cost recorded/);
  });

  it("allows a negative part for a credit line", () => {
    const result = check([part({ cost: "35" }), part({ cost: "-5" })]);
    expect(result.reason).toBeNull();
  });

  it.each(["abc", "1.234"])(
    "refuses %s as a cost rather than guessing",
    (cost) => {
      const result = check([part({ cost }), part({ cost: "30" })]);
      expect(result.split).toBeNull();
      expect(result.reason).toMatch(/Part 1: cost/);
    },
  );

  it("needs a name on every part", () => {
    const result = check([part({ name: "  " }), part({ cost: "20" })]);
    expect(result.reason).toBe("Part 1 needs a name.");
  });

  it("needs at least two parts", () => {
    expect(check([part({ cost: "30" })]).reason).toMatch(/at least 2/);
  });

  it("rejects too many parts at the operation input boundary", () => {
    const parts = Array.from({ length: MAX_SPLIT_EXPENSE_PARTS + 1 }, () =>
      part({ cost: "0" }),
    );
    const result = purchaseSplitCheckInput.safeParse({
      expenseId: shortcode("EXP-4K7M"),
      parts,
    });
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({ code: "too_big", path: ["parts"] }),
    );
  });

  it("refuses an expense with no purchase, with the same words the verb uses", () => {
    const result = check(
      [part({ cost: "10" }), part({ cost: "20" })],
      original({ purchaseId: null }),
    );
    expect(result.reason).toMatch(/Record this expense's vendor first/);
  });

  it("refuses an imported expense", () => {
    const result = check(
      [part({ cost: "10" }), part({ cost: "20" })],
      original({ imported: true }),
    );
    expect(result.reason).toMatch(/Imported/);
  });

  describe("product link", () => {
    const linked = original({
      productId: shortcode("PRD-4K7M"),
      productName: "Sample saw",
    });

    it("hands the product to exactly one part", () => {
      const result = check(
        [
          part({ cost: "10", keepProduct: true, productQuantity: "2" }),
          part({ cost: "20" }),
        ],
        linked,
      );
      expect(result.reason).toBeNull();
      expect(result.split?.parts[0]).toMatchObject({
        productId: "PRD-4K7M",
        productQuantity: 2,
      });
      expect(result.split?.parts[1]).toMatchObject({
        productId: null,
        productQuantity: null,
      });
    });

    it("refuses two parts keeping the product", () => {
      const result = check(
        [
          part({ cost: "10", keepProduct: true }),
          part({ cost: "20", keepProduct: true }),
        ],
        linked,
      );
      expect(result.reason).toMatch(/Only one part/);
    });

    it("rejects keepProduct when the original has no product", () => {
      const result = check([
        part({ cost: "10", keepProduct: true }),
        part({ cost: "20" }),
      ]);
      expect(result.reason).toMatch(/no product/);
    });

    it("refuses a quantity that contradicts the part's cost sign", () => {
      const result = check(
        [
          part({ cost: "10", keepProduct: true, productQuantity: "-1" }),
          part({ cost: "20" }),
        ],
        linked,
      );
      expect(result.reason).toMatch(/Part 1:/);
      expect(result.reason).toMatch(/acquisition/);
    });

    it("refuses a non-numeric quantity", () => {
      const result = check(
        [
          part({ cost: "10", keepProduct: true, productQuantity: "two" }),
          part({ cost: "20" }),
        ],
        linked,
      );
      expect(result.reason).toMatch(/Part 1: quantity/);
    });

    it("refuses a product on an unitemized allocation", () => {
      const result = check(
        [part({ cost: "10", keepProduct: true }), part({ cost: "20" })],
        { ...linked, unitemized: true },
      );
      expect(result.reason).toMatch(/Unitemized/);
    });
  });

  describe("household attribution", () => {
    const attributed = original({ hasAttribution: true });

    it("asks for a policy rather than defaulting one", () => {
      const result = check(
        [part({ cost: "10" }), part({ cost: "20" })],
        attributed,
      );
      expect(result.needsAttributionPolicy).toBe(true);
      expect(result.split).toBeNull();
      expect(result.reason).toMatch(/inherit or clear/);
    });

    it("carries the chosen policy into the body", () => {
      const result = check(
        [part({ cost: "10" }), part({ cost: "20" })],
        attributed,
        "clear",
      );
      expect(result.needsAttributionPolicy).toBe(true);
      expect(result.reason).toBeNull();
      expect(result.split?.attributionPolicy).toBe("clear");
    });

    it("never sends a policy for an unattributed expense", () => {
      const result = check(
        [part({ cost: "10" }), part({ cost: "20" })],
        original(),
        "inherit",
      );
      expect(result.needsAttributionPolicy).toBe(false);
      expect(result.split).not.toBeNull();
      expect(result.split?.attributionPolicy).toBeUndefined();
    });
  });

  it("refuses an invalid project code", () => {
    const result = check([
      part({ cost: "10", projectId: "nope" }),
      part({ cost: "20" }),
    ]);
    expect(result.reason).toMatch(/Part 1: project/);
  });
});

describe("checkSplitDraft in a source currency", () => {
  /** A synthetic USD aggregate line itemized from a two-item EUR invoice. */
  const aggregate = original({
    name: "Synthetic boutique order",
    cost: 2811.37,
  });

  it("pro-rates the USD cost exactly across EUR parts and keeps their source amounts", () => {
    const result = checkSplitDraft(aggregate, {
      expenseId: shortcode("EXP-4K7M"),
      sourceCurrency: "EUR",
      parts: [
        part({ name: "Bag", cost: "", sourceCost: "1,650.00" }),
        part({ name: "Belt", cost: "", sourceCost: "750" }),
      ],
    });
    expect(result.reason).toBeNull();
    expect(result.delta).toBe(0);
    expect(result.sourceCurrency).toBe("EUR");
    expect(result.sourcePartsTotalMinor).toBe(240_000);
    const parts = result.split?.parts ?? [];
    expect(result.split?.sourceCurrency).toBe("EUR");
    expect(parts.map((row) => row.sourceCostMinor)).toEqual([165_000, 75_000]);
    expect(parts.map((row) => row.sourceCurrency)).toEqual(["EUR", "EUR"]);
    // 281137 × 1650/2400 = 193281.69 → 193282; the remainder lands on the belt.
    expect(parts.map((row) => row.cost)).toEqual([1932.82, 878.55]);
    expect(
      parts.reduce((sum, row) => sum + Math.round(row.cost * 100), 0),
    ).toBe(281_137);
  });

  it("splits JPY in whole yen and refuses a fractional yen", () => {
    const yen = original({
      cost: 85.4,
      sourceCurrency: "JPY",
      sourceCostMinor: 12_800,
    });
    const ok = checkSplitDraft(yen, {
      expenseId: shortcode("EXP-4K7M"),
      parts: [
        part({ cost: "", sourceCost: "9800" }),
        part({ cost: "", sourceCost: "3000" }),
      ],
    });
    expect(ok.reason).toBeNull();
    expect(ok.split?.parts.map((row) => row.sourceCostMinor)).toEqual([
      9_800, 3_000,
    ]);
    expect(
      ok.split?.parts.reduce((sum, row) => sum + Math.round(row.cost * 100), 0),
    ).toBe(8_540);

    const fractional = checkSplitDraft(yen, {
      expenseId: shortcode("EXP-4K7M"),
      parts: [
        part({ cost: "", sourceCost: "9800.5" }),
        part({ cost: "", sourceCost: "2999.5" }),
      ],
    });
    expect(fractional.split).toBeNull();
    expect(fractional.reason).toMatch(/whole units/);

    const short = checkSplitDraft(yen, {
      expenseId: shortcode("EXP-4K7M"),
      parts: [
        part({ cost: "", sourceCost: "9800" }),
        part({ cost: "", sourceCost: "2999" }),
      ],
    });
    expect(short.split).toBeNull();
    expect(short.reason).toMatch(/¥1 under/);
  });

  it("refuses a non-positive foreign part", () => {
    const result = checkSplitDraft(aggregate, {
      expenseId: shortcode("EXP-4K7M"),
      sourceCurrency: "EUR",
      parts: [part({ sourceCost: "2400" }), part({ sourceCost: "0" })],
    });
    expect(result.split).toBeNull();
    expect(result.reason).toMatch(/positive/);
  });

  it("reports missing USD cost instead of a wrong sign error for an unpriced negative foreign line", () => {
    const unpricedRefund = original({
      cost: null,
      sourceCurrency: "EUR",
      sourceCostMinor: -2_000,
    });
    const result = checkSplitDraft(unpricedRefund, {
      expenseId: shortcode("EXP-4K7M"),
      sourceCurrency: "EUR",
      parts: [part({ sourceCost: "-12" }), part({ sourceCost: "-8" })],
    });
    expect(result.split).toBeNull();
    expect(result.reason).toMatch(/no USD cost yet/);
  });
});

describe("lineBasis promotion and per-part product linking", () => {
  it("exposes unitemized on startSplitDraft and promotes allocation to item_line", () => {
    const lump = original({
      cost: 100,
      unitemized: true,
      productId: null,
      productName: null,
    });
    expect(startSplitDraft(lump).unitemized).toBe(true);
    expect(startSplitDraft(original({ unitemized: false })).unitemized).toBe(
      false,
    );

    const stayAllocation = checkSplitDraft(lump, {
      expenseId: shortcode("EXP-4K7M"),
      parts: [
        part({ name: "Share A", cost: "60" }),
        part({ name: "Share B", cost: "40" }),
      ],
    });
    expect(stayAllocation.lineBasis).toBe("allocation");
    expect(stayAllocation.split).not.toBeNull();
    expect(stayAllocation.split?.lineBasis).toBeUndefined();

    const promoted = checkSplitDraft(lump, {
      expenseId: shortcode("EXP-4K7M"),
      lineBasis: "item_line",
      parts: [
        part({
          name: "Bolt pack",
          cost: "60",
          productId: "PRD-4K7M",
          productQuantity: "2",
        }),
        part({ name: "Sales tax", cost: "40", lineKind: "tax" }),
      ],
    });
    expect(promoted.reason).toBeNull();
    expect(promoted.lineBasis).toBe("item_line");
    expect(promoted.split?.lineBasis).toBe("item_line");
    expect(promoted.split?.parts[0]?.productId).toBe("PRD-4K7M");
    expect(promoted.split?.parts[0]?.productQuantity).toBe(2);
    expect(promoted.split?.parts[1]?.productId).toBeNull();
  });

  it("refuses per-part products on allocations and downgrading item_line to allocation", () => {
    const lump = original({
      unitemized: true,
      productId: null,
      productName: null,
    });
    const productOnAllocation = checkSplitDraft(lump, {
      expenseId: shortcode("EXP-4K7M"),
      parts: [
        part({ name: "Bolt pack", cost: "60", productId: "PRD-4K7M" }),
        part({ name: "Sales tax", cost: "40" }),
      ],
    });
    expect(productOnAllocation.split).toBeNull();
    expect(productOnAllocation.reason).toMatch(/Receipt lines/i);

    const itemized = original({ unitemized: false });
    const downgraded = checkSplitDraft(itemized, {
      expenseId: shortcode("EXP-4K7M"),
      lineBasis: "allocation",
      parts: [
        part({ name: "Part A", cost: "60" }),
        part({ name: "Part B", cost: "40" }),
      ],
    });
    expect(downgraded.split).toBeNull();
    expect(downgraded.reason).toMatch(/cannot be downgraded/i);
  });
});
