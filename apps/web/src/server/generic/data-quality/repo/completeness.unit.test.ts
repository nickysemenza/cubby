import {
  completenessScore,
  qualityCompleteness,
  qualityScoreBand,
  qualityStatusOf,
  type QualityTerm,
} from "@cubby/schemas/data-quality";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { buildQualityBreakdown } from "./hydrate";
import { evaluateRow } from "./presentation";

const pass: QualityTerm = { assessed: true, defect: false, state: "satisfied" };
const gap: QualityTerm = { ...pass, state: "gap" };
const exempt: QualityTerm = { ...pass, state: "excepted" };
const essentialPass: QualityTerm = { ...pass, essential: true };
const essentialGap: QualityTerm = { ...gap, essential: true };
const essentialExempt: QualityTerm = { ...exempt, essential: true };
const essentialNotApplicable: QualityTerm = {
  ...pass,
  essential: true,
  state: "not_applicable",
};

describe("record completeness", () => {
  it("excludes exemptions and diagnostics and reserves 100 for a closed denominator", () => {
    const six = Array.from({ length: 6 }, () => pass);
    expect(
      qualityCompleteness([
        ...six,
        gap,
        gap,
        exempt,
        { ...gap, assessed: false },
      ]),
    ).toEqual({ score: 75, passed: 6, missing: 2, exempt: 1 });
    expect(qualityCompleteness([...six, pass, gap, exempt]).score).toBe(88);
    expect(qualityCompleteness([...six, pass, exempt, exempt]).score).toBe(100);
    expect(qualityCompleteness([exempt]).score).toBeNull();
    expect(qualityCompleteness([]).score).toBeNull();
    expect(
      qualityCompleteness([...Array.from({ length: 200 }, () => pass), gap])
        .score,
    ).toBe(99);
  });

  it("halves the score once from raw counts when an essential assessed check is an open gap", () => {
    const nine = Array.from({ length: 9 }, () => pass);
    // 9 passed, 2 missing (including essential): round(50 * 9 / 11) = 41 (not 82).
    expect(qualityCompleteness([...nine, gap, essentialGap])).toEqual({
      score: 41,
      passed: 9,
      missing: 2,
      exempt: 0,
    });
    // Computed once from raw counts, not rounded twice:
    // 1 passed, 5 missing -> round(100/6)=17, round(17/2)=9 vs round(50/6)=8.
    expect(
      qualityCompleteness([pass, gap, gap, gap, gap, essentialGap]).score,
    ).toBe(8);
    expect(completenessScore(1, 5, true)).toBe(8);
    // Always under 60 (low band) even with many passing checks.
    const twoHundred = Array.from({ length: 200 }, () => pass);
    const highWithEssentialGap = qualityCompleteness([
      ...twoHundred,
      essentialGap,
    ]);
    expect(highWithEssentialGap.score).toBe(50);
    expect(
      qualityScoreBand(
        qualityStatusOf([...twoHundred, essentialGap]),
        highWithEssentialGap.score,
      ),
    ).toBe("low");
    // Multiple essential gaps still halve once, never quarter.
    expect(
      qualityCompleteness([...nine, essentialGap, essentialGap]).score,
    ).toBe(41);
    // Satisfied, waived/excepted, and not_applicable essential checks keep normal score.
    expect(qualityCompleteness([...nine, essentialPass, gap]).score).toBe(91);
    expect(qualityCompleteness([...nine, essentialExempt, gap]).score).toBe(90);
    expect(
      qualityCompleteness([...nine, essentialNotApplicable, gap]).score,
    ).toBe(90);
    // Unscored (diagnostic) essential gaps do not halve the score.
    expect(
      qualityCompleteness([...nine, gap, { ...essentialGap, assessed: false }])
        .score,
    ).toBe(90);
    // Zero counted checks stay null even with essential non-counted terms.
    expect(
      qualityCompleteness([essentialExempt, essentialNotApplicable]).score,
    ).toBeNull();
    // Status and defect ranking are unchanged.
    const defectWithEssential = [
      ...nine,
      essentialGap,
      { assessed: true, defect: true, state: "gap" as const },
    ];
    expect(qualityStatusOf(defectWithEssential)).toBe("defect");
    expect(
      qualityScoreBand(
        qualityStatusOf(defectWithEssential),
        qualityCompleteness(defectWithEssential).score,
      ),
    ).toBe("defect");
  });

  it("halves Purchase and Expense scores in evaluateRow and buildQualityBreakdown when itemization is open", () => {
    const purchaseRow = evaluateRow("purchase", {
      shortcode: testShortcode("purchase", "unitemized"),
      checks: {
        purchase_vendor_account: "pass",
        purchase_date: "pass",
        order_id: "pass",
        stated_total: "pass",
        empty_expenses: "pass",
        purchase_itemization_expectation: "pass",
        purchase_itemization: "gap",
        unpriced_expense: "pass",
        paperwork_mismatch: "pass",
        settlement_reference: "pass",
        settlement_mismatch: "pass",
      },
      exceptions: [],
    });
    expect(purchaseRow).toMatchObject({
      status: "needs_data",
      passed: 10,
      missing: 1,
      score: completenessScore(10, 1, true),
    });
    expect(purchaseRow.score).toBe(45);
    expect(qualityScoreBand(purchaseRow.status, purchaseRow.score)).toBe("low");

    const purchaseBreakdown = buildQualityBreakdown(
      [
        "purchase_vendor_account",
        "purchase_date",
        "order_id",
        "stated_total",
        "empty_expenses",
        "purchase_itemization_expectation",
        "purchase_itemization",
        "unpriced_expense",
        "paperwork_mismatch",
        "settlement_reference",
        "settlement_mismatch",
      ],
      ["purchase_itemization"],
      [],
    );
    expect(purchaseBreakdown).toMatchObject({
      score: 45,
      scoreHalved: true,
      passed: 10,
      missing: 1,
    });

    const expenseRow = evaluateRow("expense", {
      shortcode: testShortcode("expense", "unitemized"),
      checks: {
        expense_label: "pass",
        expense_receipt_role: "pass",
        expense_cost: "pass",
        expense_spending_category: "pass",
        expense_itemization: "gap",
      },
      exceptions: [],
    });
    expect(expenseRow).toMatchObject({
      status: "needs_data",
      passed: 4,
      missing: 1,
      score: 40,
    });
    expect(qualityScoreBand(expenseRow.status, expenseRow.score)).toBe("low");
  });
  it("keeps a research wait open in both the record and its explanation", () => {
    const row = evaluateRow("product", {
      shortcode: testShortcode("product", "waiting"),
      checks: {
        product_name: "pass",
        product_brand: "waived",
        product_external_id: "waived",
      },
      exceptions: [
        {
          check: "product_brand",
          reason: "research_no_public_source",
          note: "No catalog match",
        },
        {
          check: "product_external_id",
          reason: "not_issued",
          note: "No code issued",
        },
      ],
    });
    const breakdown = buildQualityBreakdown(
      ["product_name", "product_brand", "product_external_id"],
      [],
      ["product_brand", "product_external_id"],
      row.exceptions,
    );
    for (const result of [row, breakdown])
      expect(result).toMatchObject({
        status: "needs_data",
        score: 50,
        passed: 1,
        missing: 1,
        exempt: 1,
      });
    expect(
      breakdown.checks.find((c) => c.check === "product_brand")?.stateLabel,
    ).toBe("Waiting for evidence");
    expect(
      breakdown.checks.find((c) => c.check === "product_external_id")
        ?.stateLabel,
    ).toBe("Confirmed absent");
  });
  it("keeps evidence waits, accepted exemptions and stale absence distinct", () => {
    const exceptions = [
      "not_applicable",
      "not_issued",
      "history_expired",
    ] as const;
    const checks = [
      "settlement_reference",
      "order_id",
      "purchase_itemization",
    ] as const;
    const breakdown = buildQualityBreakdown(
      checks,
      ["order_id"],
      ["settlement_reference", "purchase_itemization"],
      checks.map((check, index) => ({
        check,
        reason: exceptions[index]!,
        note: "Synthetic evidence",
        state: check === "order_id" ? "stale" : "active",
        targetId: "PUR-AAAAA",
        targetType: "purchase",
      })),
    );
    expect(breakdown.checks.map((c) => c.stateLabel)).toEqual([
      "Not applicable",
      "Missing data",
      "Waiting for evidence",
    ]);
  });
  it("does not hide an unresolved diagnostic defect at full completeness", () => {
    expect(
      buildQualityBreakdown(
        ["product_name", "product_orphaned"],
        ["product_orphaned"],
        [],
      ),
    ).toMatchObject({ status: "defect", score: 100, missing: 0 });
  });
});
