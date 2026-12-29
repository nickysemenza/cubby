import { describe, expect, it } from "vite-plus/test";

import { recipeContract } from "./recipe.contract";

describe("recipe patchLine output", () => {
  it("returns the full saved amount range", () => {
    const amounts = [{ value: 2, upperValue: 3, unit: "cup" }];
    const result = recipeContract.ops.patchLine.output.parse({
      recipeId: "RCP-AAAA",
      lineCoverage: [],
      line: {
        type: "ingredient",
        ingredientId: "ING-AAAA",
        subRecipeId: null,
        amounts,
      },
    });

    expect(result.line.amounts).toEqual(amounts);
  });
});
