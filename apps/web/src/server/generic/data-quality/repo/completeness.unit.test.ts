import {
  qualityCompleteness,
  type QualityTerm,
} from "@cubby/schemas/data-quality";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { buildQualityBreakdown } from "./hydrate";
import { evaluateRow } from "./presentation";

const pass: QualityTerm = { assessed: true, defect: false, state: "satisfied" };
const gap: QualityTerm = { ...pass, state: "gap" };
const exempt: QualityTerm = { ...pass, state: "excepted" };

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
