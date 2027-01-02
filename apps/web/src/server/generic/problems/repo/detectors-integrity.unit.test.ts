import { describe, expect, it } from "vite-plus/test";

import { evaluateCookbookSourceCoverage } from "./detectors-integrity";

describe("recurring integrity detectors", () => {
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
