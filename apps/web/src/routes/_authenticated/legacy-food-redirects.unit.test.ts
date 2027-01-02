import { isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { Route as shoppingListRoute } from "./meals.shopping-list";
import { Route as recipeInsightsRoute } from "./recipes.insights";

function captureRedirect(beforeLoad: unknown) {
  if (typeof beforeLoad !== "function") {
    throw new Error("Expected a route beforeLoad handler");
  }
  try {
    beforeLoad({});
  } catch (thrown) {
    return thrown;
  }
  return undefined;
}

describe("legacy food console redirects", () => {
  it("redirects /meals/shopping-list to /meals", () => {
    const thrown = captureRedirect(shoppingListRoute.options.beforeLoad);
    expect(isRedirect(thrown)).toBe(true);
    if (!isRedirect(thrown)) return;
    expect(thrown.options).toMatchObject({
      to: "/meals",
      replace: true,
    });
  });

  it("redirects /recipes/insights to /recipes with the Insights view selected", () => {
    const thrown = captureRedirect(recipeInsightsRoute.options.beforeLoad);
    expect(isRedirect(thrown)).toBe(true);
    if (!isRedirect(thrown)) return;
    expect(thrown.options).toMatchObject({
      to: "/recipes",
      search: { view: "insights" },
      replace: true,
    });
  });
});
