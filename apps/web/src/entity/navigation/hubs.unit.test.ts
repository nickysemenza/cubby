import { describe, expect, it } from "vite-plus/test";

import { HUBS, hubForPath, hubTabForPath, owningHubTab } from "./hubs";
import { findActiveTo, settingsNavItem } from "./nav-items";

describe("Settings, Finance, and Categories hubs", () => {
  it("exposes the seven distinct settings destinations", () => {
    const hub = HUBS.find((entry) => entry.id === "settings");
    expect(hub?.tabs.map((tab) => tab.to)).toEqual([
      "/settings/account",
      "/settings/access",
      "/settings/appearance",
      "/settings/connections",
      "/settings/purchases",
      "/settings/household",
      "/settings/maintenance",
    ]);
    for (const tab of hub?.tabs ?? []) {
      expect(hubTabForPath(String(tab.to))?.tab).toBe(tab);
      expect(findActiveTo(String(tab.to))).toBe(settingsNavItem.to);
    }
  });
  it("owns canonical transaction import pages under Finance", () => {
    expect(hubTabForPath("/transaction-imports")?.hub.id).toBe("finance");
    expect(hubForPath("/transaction-imports/TIM-1234")?.id).toBe("finance");
    expect(owningHubTab("/transaction-imports/TIM-1234")?.to).toBe(
      "/transaction-imports",
    );
    expect(findActiveTo("/transaction-imports/TIM-1234")).toBe(
      "/finance/expenses",
    );
    expect(hubForPath("/transaction-imports-other")).toBeUndefined();
  });
  it("unifies item and spending categories under the Categories hub", () => {
    const hub = HUBS.find((entry) => entry.id === "categories");
    expect(hub?.tabs.map((tab) => tab.to)).toEqual([
      "/categories",
      "/categories/catalog",
      "/categories/matrix",
      "/categories/suggested",
      "/product-categories",
      "/spending-categories",
    ]);
    expect(hubTabForPath("/categories")?.hub.id).toBe("categories");
    expect(hubTabForPath("/categories/catalog")?.hub.id).toBe("categories");
    expect(hubTabForPath("/categories/matrix")?.hub.id).toBe("categories");
    expect(hubTabForPath("/product-categories")?.hub.id).toBe("categories");
    expect(hubTabForPath("/spending-categories")?.hub.id).toBe("categories");
    expect(findActiveTo("/product-categories/CAT-4K7M")).toBe("/categories");
    expect(findActiveTo("/spending-categories/SPC-4K7M")).toBe("/categories");
  });
  it("exposes the Matrix tab under the Projects hub", () => {
    const hub = HUBS.find((entry) => entry.id === "projects");
    expect(hub?.tabs.map((tab) => tab.to)).toEqual([
      "/projects",
      "/projects/matrix",
      "/projects/graph",
    ]);
    expect(hubTabForPath("/projects/matrix")?.hub.id).toBe("projects");
  });
});
