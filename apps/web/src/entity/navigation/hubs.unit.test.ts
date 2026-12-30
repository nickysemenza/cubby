import { describe, expect, it } from "vite-plus/test";

import { HUBS, hubTabForPath } from "./hubs";

const tabsOf = (id: string) =>
  HUBS.find((hub) => hub.id === id)?.tabs.map((tab) => tab.name);

describe("hub tab rows", () => {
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
    for (const tab of hub?.tabs ?? [])
      expect(hubTabForPath(String(tab.to))?.tab).toBe(tab);
  });

  it("gives Work, Plan and Explore every page they own", () => {
    expect(tabsOf("work")).toEqual([
      "Needs you",
      "Research",
      "Changes",
      "Standing rules",
      "Suggested categories",
      "Transaction imports",
      "Finance triage",
      "Sources",
    ]);
    expect(tabsOf("plan")).toEqual([
      "Calendar",
      "Meals",
      "What can I make?",
      "Shopping list",
      "Outings",
      "Garden year",
      "Projects",
      "Tasks",
      "Maintenance",
    ]);
    expect(tabsOf("explore")).toEqual([
      "Explore",
      "Rankings",
      "Shipment insights",
      "Spending",
      "Cash flow",
      "Contributions",
      "Points",
    ]);
  });

  it("shows a list's own tabs over the root that links to it", () => {
    expect(hubTabForPath("/projects")?.hub.id).toBe("projects");
    expect(hubTabForPath("/meals/shopping-list")?.hub.id).toBe("meals");
    expect(hubTabForPath("/shipments/insights")?.hub.id).toBe("shipments");
    expect(hubTabForPath("/tasks")?.hub.id).toBe("plan");
    expect(hubTabForPath("/categories/suggested")?.hub.id).toBe("work");
    expect(hubTabForPath("/system/sources/")?.hub.id).toBe("work");
  });

  it("tells Tasks from Maintenance by search and ignores record pages", () => {
    expect(hubTabForPath("/tasks", { status: "todo" })?.tab.name).toBe("Tasks");
    expect(
      hubTabForPath("/tasks", {
        maintenanceProjectSearch: "maintenance",
        view: "maintenance",
        maintenanceYear: "2026",
      })?.tab.name,
    ).toBe("Maintenance");
    expect(hubTabForPath("/projects/PRJ-4K7M")).toBeUndefined();
  });
});
