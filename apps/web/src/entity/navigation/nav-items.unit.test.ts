import { readFileSync } from "node:fs";

import { browserRoutedEntities } from "@cubby/schemas/entity-manifest";
import { SIDEBAR_SECTIONS } from "@cubby/schemas/sidebar-manifest";
import { describe, expect, it } from "vitest";

import { entities } from "~/entity/entities";

import { domainForRoute } from "../../ui/navigation/domain-wayfinding";
import { HUBS } from "./hubs";
import {
  completeNavLeaves,
  findActiveTo,
  getEntityNavGroup,
  sidebarSections,
} from "./nav-items";

const manifestRoutes = SIDEBAR_SECTIONS.flatMap((section) =>
  section.destinations.map((destination) => destination.route),
);
const routeTree = readFileSync(
  new URL("../../routeTree.gen.ts", import.meta.url),
  "utf8",
);
const authenticatedRoutes = [
  ...new Set(
    [...routeTree.matchAll(/['"]\/_authenticated(\/[^'"]*)['"]: typeof/g)].map(
      (match) => (match[1] ?? "/").replace(/\/$/, "") || "/",
    ),
  ),
];
// These routes are contextual, global controls, account pages or redirects from moved paths.
const contextualRoutes = new Set([
  "/connections",
  "/search",
  "/settings",
  "/account",
  "/jobs",
  "/finance",
  "/activity",
  "/automatic-decisions",
  "/background-work",
  "/cash-flow",
  "/expenses",
  "/garden-entries",
  "/garden-workbench",
  "/history",
  "/household-contribution",
  "/pantry-view",
  "/plantings",
  "/plants",
  "/suggestions",
  "/work-queue",
  "/work/agent-backlog",
  "/work/missing-facts",
]);
const hubRoutes = HUBS.flatMap((hub) => hub.tabs.map((tab) => String(tab.to)));

describe("workspace navigation contract", () => {
  it("contains no duplicate routes", () => {
    expect(new Set(manifestRoutes).size).toBe(manifestRoutes.length);
  });
  it.each(browserRoutedEntities)(
    "gives %s exactly one canonical list destination",
    (entity) => {
      const entries = completeNavLeaves.filter(
        (item) => item.entity === entity,
      );
      expect(entries.map((item) => item.to)).toEqual([
        entities[entity].routes.list,
      ]);
      expect(getEntityNavGroup(entity)).toBeDefined();
    },
  );
  it.each(
    authenticatedRoutes.filter(
      (route) =>
        !route.includes("$") &&
        !route.endsWith("/new") &&
        !contextualRoutes.has(route),
    ),
  )("gives static authenticated page %s a navigation home", (route) => {
    expect([...manifestRoutes, ...hubRoutes]).toContain(route);
  });
  it.each(hubRoutes)(
    "uses an existing authenticated route for tab %s",
    (route) => {
      expect(authenticatedRoutes).toContain(route);
    },
  );
  it("shows each hub as one sidebar row", () => {
    const rows = sidebarSections.flatMap((section) => section.children);
    for (const hub of HUBS)
      expect(rows.filter((item) => item.hub === hub.id)).toHaveLength(1);
  });
  it.each(manifestRoutes.filter((route) => route !== "/"))(
    "uses an existing authenticated route for %s",
    (route) => {
      expect(authenticatedRoutes).toContain(route);
    },
  );
  it("keeps each section in its route-level domain", () => {
    for (const section of sidebarSections) {
      if (!section.domain) continue;
      for (const item of section.children)
        expect(domainForRoute(String(item.to))).toBe(section.domain);
    }
  });
  it.each([
    ["/", "/"],
    ["/finance/expenses", "/finance/expenses"],
    ["/finance/expenses/EXP-42", "/finance/expenses"],
    ["/finance/cash-flow", "/finance/expenses"],
    ["/ingredients/workbench", "/ingredients"],
    ["/ingredients/ING-42", "/ingredients"],
    ["/work/history", "/work"],
    ["/garden/plantings/PLT-42", "/garden"],
    ["/financial-accounts", "/financial-accounts"],
    ["/products-extra", undefined],
  ])("matches %s to its longest navigation target", (pathname, expected) => {
    expect(findActiveTo(pathname)).toBe(expected);
  });
});
