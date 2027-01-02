import { expect, it } from "vite-plus/test";

import { cookIngredientPath } from "./recipe-cook-spread";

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

it("rejects partial-word substring matches in loose fallback", () => {
  const garlic = { linePath: "base/garlic", resolved: { name: "garlic" } };
  const oil = {
    linePath: "base/oil",
    resolved: { name: "extra virgin olive oil" },
  };
  const all = [garlic, oil];
  expect(cookIngredientPath("gar", all, all)).toBeUndefined();
  expect(cookIngredientPath("oli", all, all)).toBeUndefined();
  expect(cookIngredientPath("olive oil", all, all)).toBe(oil.linePath);
});
