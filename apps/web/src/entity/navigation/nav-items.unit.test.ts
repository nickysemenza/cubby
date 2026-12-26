import { describe, expect, it } from "vite-plus/test";

import { resolveMobileRoute } from "./mobile-route-descriptor";
import {
  completeNavLeaves,
  currentRailItem,
  navRootForPath,
  navRoots,
  navShortcuts,
  recordTopics,
} from "./nav-items";

describe("roots and shortcuts", () => {
  it("offers five roots and seven shortcuts", () => {
    expect(navRoots.map(({ label, to }) => [label, to])).toEqual([
      ["Today", "/"],
      ["Work", "/work"],
      ["Plan", "/calendar"],
      ["Records", "/records"],
      ["Explore", "/explore"],
    ]);
    expect(navShortcuts.map((item) => item.label)).toEqual([
      "Inventory",
      "Transactions",
      "Sources",
      "Cookbooks",
      "Tasks",
      "Accounts",
      "Recipes",
    ]);
  });

  it.each([
    ["/", "today"],
    ["/work/handled", "work"],
    ["/transaction-imports/TIM-1234", "work"],
    ["/categories/suggested", "work"],
    ["/projects/matrix", "plan"],
    ["/meals/MEA-1234", "plan"],
    ["/categories/catalog", "records"],
    ["/garden/plantings/PLT-1234", "records"],
    ["/shipments/insights", "explore"],
    ["/finance/points", "explore"],
    ["/system/pipelines", undefined],
    ["/settings/account", undefined],
    ["/transaction-imports-other", undefined],
  ])("%s belongs to %s", (path, root) => {
    expect(navRootForPath(path)).toBe(root);
  });

  it("marks one current row: the shortcut, else the root", () => {
    expect(currentRailItem("/inventory/insights")?.label).toBe("Inventory");
    expect(currentRailItem("/system/sources")?.label).toBe("Sources");
    expect(currentRailItem("/products/PRD-1234")?.label).toBe("Records");
    expect(currentRailItem("/projects")?.label).toBe("Plan");
    expect(currentRailItem("/settings/access")?.label).toBe("Settings");
    expect(currentRailItem("/system/runs")).toBeUndefined();
  });
});

describe("Records chooser", () => {
  it("lists every record list once, with actions beside their list", () => {
    const lists = recordTopics.flatMap((topic) => topic.lists);
    const names = lists.map(({ item }) => item.label);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      completeNavLeaves
        .filter((item) => item.root === "records" && names.includes(item.label))
        .map((item) => item.label),
    );
    expect(names).toEqual(
      expect.arrayContaining(["Images", "Wishlist", "Health", "Plantings"]),
    );
    const actions = lists.flatMap(({ item, actions: beside }) =>
      beside.map((action) => [item.label, action.label]),
    );
    expect(actions).toEqual([
      ["Recipes", "Import recipes"],
      ["Inventory", "Print labels"],
    ]);
  });
});

describe("phone route bar", () => {
  it("has no Back on a root and climbs to the root elsewhere", () => {
    expect(resolveMobileRoute("/calendar")).toEqual({
      label: "Plan",
      parentTo: null,
      root: "plan",
    });
    expect(resolveMobileRoute("/work/handled")).toEqual({
      label: "Work",
      parentTo: "/work",
      root: "work",
    });
    expect(resolveMobileRoute("/cookbooks")).toEqual({
      label: "Cookbooks",
      parentTo: "/records",
      root: "records",
    });
    expect(resolveMobileRoute("/cookbooks/CBK-1234")).toEqual({
      label: "Cookbooks",
      parentTo: "/cookbooks",
      root: "records",
    });
    expect(resolveMobileRoute("/search")).toEqual({
      label: "Search",
      parentTo: "/",
      root: undefined,
    });
  });
});
