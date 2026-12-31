import { describe, expect, it } from "vite-plus/test";

import { resolveMobileRoute } from "./mobile-route-descriptor";
import {
  completeNavLeaves,
  currentSidebarItem,
  hubRowVisibility,
  navRootForPath,
  navRoots,
  navSections,
  recordTopics,
} from "./nav-items";

describe("roots and their sections", () => {
  it("offers five roots", () => {
    expect(navRoots.map(({ label, to }) => [label, to])).toEqual([
      ["Today", "/"],
      ["Work", "/work"],
      ["Plan", "/calendar"],
      ["Records", "/records"],
      ["Explore", "/explore"],
    ]);
  });

  it("lists every page of Work, Plan and Explore in an open section", () => {
    for (const { root, visible, more } of navSections) {
      if (root.root === "records") continue;
      const listed = [root, ...visible, ...more].map((item) => item.to);
      const owned = completeNavLeaves
        .filter((item) => item.root === root.root)
        // A list's views stay in that list's own tab row.
        .filter((item) => hubRowVisibility(String(item.to)) !== "always")
        .map((item) => item.to);
      expect(listed).toEqual(expect.arrayContaining(owned));
    }
  });

  it("drops the tab row only where the open section lists every tab", () => {
    for (const path of ["/tasks", "/work/handled", "/finance/points", "/meals"])
      expect(hubRowVisibility(path)).toBe("unlabelled");
    for (const path of [
      "/inventory",
      "/projects",
      "/garden",
      "/shipments/insights",
      "/settings/access",
      "/system/runs",
    ])
      expect(hubRowVisibility(path)).toBe("always");
    for (const path of ["/", "/products", "/tasks/TSK-1234"])
      expect(hubRowVisibility(path)).toBe("never");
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
    ["/system/background", "work"],
    ["/settings/account", undefined],
    ["/transaction-imports-other", undefined],
  ])("%s belongs to %s", (path, root) => {
    expect(navRootForPath(path)).toBe(root);
  });

  it.each([
    ["/inventory/insights", "Inventory"],
    ["/system/background", "Background work"],
    ["/work", "Work"],
    ["/work/handled", "Changes"],
    ["/calendar", "Calendar"],
    ["/tasks/TSK-1234", "Tasks"],
    ["/vendors/VND-1234", "Records"],
    // Garden sits in Plan, but Plantings belongs to Records.
    ["/garden/plantings", "Records"],
    ["/settings/access", "Settings"],
    ["/system/runs", undefined],
  ])("%s marks %s", (path, label) => {
    expect(currentSidebarItem(path)?.label).toBe(label);
  });

  it("tells Maintenance from Tasks by search", () => {
    const maintenance = {
      maintenanceProjectSearch: "maintenance",
      view: "maintenance",
    };
    expect(currentSidebarItem("/tasks", maintenance)?.label).toBe(
      "Maintenance",
    );
    expect(currentSidebarItem("/tasks", { status: "todo" })?.label).toBe(
      "Tasks",
    );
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
