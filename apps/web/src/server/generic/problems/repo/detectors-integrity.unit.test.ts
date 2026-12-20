import { problemQueryDeclarations } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import { describe, expect, it } from "vite-plus/test";

import { diagnosticModules } from "../service/problem-diagnostics.service";
import { evaluateCookbookSourceCoverage } from "./detectors-integrity";
import { validateCompleteProblemRegistry } from "./problem-registry-validation";

describe("recurring integrity detectors", () => {
  it("registers recurring integrity detectors in the problem registry and diagnostic adapters", () => {
    const definitions = problemQueryDeclarations();
    expect(() => validateCompleteProblemRegistry(definitions)).not.toThrow();

    const expected = [
      ["duplicateSettledMoney", "duplicate-settled-money"],
      ["duplicateIssuerOrderIds", "duplicate-issuer-order-ids"],
      ["shipmentFulfillmentAnomalies", "shipment-fulfillment-anomalies"],
      [
        "cancellationConservationViolations",
        "cancellation-conservation-violations",
      ],
      ["conflictingOrderLineDecisions", "conflicting-order-line-decisions"],
      ["unappliedOrderCancellation", "unapplied-order-cancellation"],
      ["cookbookSourceCoverageGaps", "cookbook-source-coverage-gaps"],
    ] as const;

    for (const [key, diagnostic] of expected) {
      const def = definitions.find((entry) => entry.key === key);
      expect(def).toBeDefined();
      expect(def?.executionLane).toBe("fast");
      expect(def?.source).toMatchObject({ kind: "derived", diagnostic });
      expect(diagnosticModules.has(diagnostic)).toBe(true);
    }
  });

  it("evaluates cookbook source-recipe ID coverage across renames, duplicates, orphans, and legacy rows", () => {
    const source = [
      { id: "src-1", name: "Roasted Carrots" },
      { id: "src-2", name: "Herb Butter" },
      { id: "src-3", name: "Flatbread" },
    ];

    // Rename-safe: persisted source IDs match even after recipe renames.
    expect(
      evaluateCookbookSourceCoverage(source, [
        { name: "Charred Carrots (edited)", cookbookSourceRecipeId: "src-1" },
        { name: "Compound Herb Butter", cookbookSourceRecipeId: "src-2" },
        { name: "Skillet Flatbread", cookbookSourceRecipeId: "src-3" },
      ]),
    ).toEqual({
      totalSourceRecipes: 3,
      missingSourceIdCount: 0,
      duplicateSourceIds: [],
      orphanedSourceIds: [],
      uncoveredSourceCount: 0,
    });

    // Two copies of src-1 must NOT mask missing src-2; orphaned src-99 and
    // legacy null-ID row (even with extra internal whitespace) are reported cleanly.
    expect(
      evaluateCookbookSourceCoverage(
        [...source, { id: "src-4", name: "Brown Butter\n  Cookies" }],
        [
          { name: "Roasted Carrots", cookbookSourceRecipeId: "src-1" },
          { name: "Roasted Carrots Copy", cookbookSourceRecipeId: "src-1" },
          { name: "Flatbread", cookbookSourceRecipeId: null },
          { name: "  Brown   Butter\tCookies ", cookbookSourceRecipeId: null },
          { name: "Deleted Entry", cookbookSourceRecipeId: "src-99" },
        ],
      ),
    ).toEqual({
      totalSourceRecipes: 4,
      missingSourceIdCount: 2,
      duplicateSourceIds: ["src-1"],
      orphanedSourceIds: ["src-99"],
      uncoveredSourceCount: 1,
    });
  });
});
