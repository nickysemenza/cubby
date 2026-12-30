import { describe, expect, it } from "vite-plus/test";

import { cookIngredientPath, parseStepDurations } from "./recipe-cook-spread";

describe("recipe step durations", () => {
  it("uses whole fractions and the upper end of a duration range", () => {
    expect(
      parseStepDurations("Rest 1/2 hour, then simmer 5–10 minutes."),
    ).toEqual([
      { label: "1/2 hour", seconds: 1800 },
      { label: "5–10 minutes", seconds: 600 },
    ]);
    expect(
      parseStepDurations("Cook 1½ hours, then cool 1 1/2 minutes."),
    ).toEqual([
      { label: "1½ hours", seconds: 5400 },
      { label: "1 1/2 minutes", seconds: 90 },
    ]);
    expect(parseStepDurations("Rest 1/0 hours.")).toEqual([]);
  });
});

it("prefers a section-local occurrence and leaves duplicate references ambiguous", () => {
  const stock = { linePath: "stock/onion", resolved: { name: "onion" } };
  const dressing = { linePath: "dressing/onion", resolved: { name: "onion" } };
  const pepper = {
    linePath: "dressing/pepper",
    resolved: { name: "white pepper" },
    authoredName: "black pepper",
  };
  const all = [stock, dressing, pepper];
  expect(cookIngredientPath("Onion", [dressing, pepper], all)).toBe(
    dressing.linePath,
  );
  expect(cookIngredientPath("onion", [], all)).toBeUndefined();
  expect(cookIngredientPath("black pepper", [pepper], all)).toBe(
    pepper.linePath,
  );
  expect(cookIngredientPath("pepper", [dressing, pepper], all)).toBe(
    pepper.linePath,
  );
});
