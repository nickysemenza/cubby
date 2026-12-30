import { importRecipeSchema } from "@cubby/schemas/import-recipe";
import { expect, it } from "vite-plus/test";

import { buildImportRecipeParseReport, buildParseReport } from "./parse-report";

it("copies the preview name and its authored range without reparsing", () => {
  const recipe = importRecipeSchema.parse({
    meta: { title: "Synthetic broth", recipe_yield: "2 bowls" },
    sections: [{ ingredients: ["1 cup water"], instructions: [] }],
  });
  const report = buildImportRecipeParseReport(recipe, [
    [
      {
        raw: "1 cup water",
        parsed: {
          name: "Cookbook broth",
          amounts: [{ value: 1, upper_value: 2, unit: "cup" }],
        },
      },
    ],
  ]);
  expect(report).toContain("yield:    2 bowls");
  expect(report).toContain("name:     Cookbook broth");
  expect(report).toContain('"upperValue":2');
});

it("retains the range from a saved recipe amount", () => {
  expect(
    buildParseReport({
      rawLine: "1–2 cups",
      name: "Broth",
      amounts: [{ value: 1, upperValue: 2, unit: "cup" }],
    }),
  ).toContain('"upperValue":2');
});
