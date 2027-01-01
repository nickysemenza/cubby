import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import {
  type CatalogueDestination,
  type NavRootId,
  navDestinationsIn,
} from "@cubby/schemas/sidebar-manifest";
import type { LinkProps } from "@tanstack/react-router";

import { entityIdentity } from "~/entity/entity-identity";
import { navIcons } from "~/entity/navigation/nav-icons";
import type { Icon } from "~/ui/icon";
import { AppearanceIcon } from "~/ui/icons/appearance.gen";
import { CardsIcon } from "~/ui/icons/cards.gen";
import { DesignSystemIcon } from "~/ui/icons/design-system.gen";
import { EmailIcon } from "~/ui/icons/email.gen";
import { FileImportIcon } from "~/ui/icons/file-import.gen";
import { GardenIcon } from "~/ui/icons/garden.gen";
import { GraphIcon } from "~/ui/icons/graph.gen";
import { GridIcon } from "~/ui/icons/grid.gen";
import { HandledIcon } from "~/ui/icons/handled.gen";
import { HierarchyIcon } from "~/ui/icons/hierarchy.gen";
import { HouseIcon } from "~/ui/icons/house.gen";
import { InfrastructureIcon } from "~/ui/icons/infrastructure.gen";
import { InsightsIcon } from "~/ui/icons/insights.gen";
import { IntegrationIcon } from "~/ui/icons/integration.gen";
import { MaintenanceIcon } from "~/ui/icons/maintenance.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { PipelinesIcon } from "~/ui/icons/pipelines.gen";
import { QualityIcon } from "~/ui/icons/quality.gen";
import { SchemaIcon } from "~/ui/icons/schema.gen";
import { SecurityIcon } from "~/ui/icons/security.gen";
import { ShoppingListIcon } from "~/ui/icons/shopping-list.gen";
import { TableIcon } from "~/ui/icons/table.gen";
import { WhatCanIMakeIcon } from "~/ui/icons/what-can-i-make.gen";

/**
 * One page of a hub. `label` is the short tab text; `name` is how the page is
 * found from search and named on phones when it is not the hub's first tab.
 */
type HubTab = {
  to: NonNullable<LinkProps["to"]>;
  search?: Readonly<Record<string, string>>;
  label: string;
  name: string;
  icon: Icon;
  entity?: BrowserRoutedEntity;
  /** Other names search matches for this page. */
  aliases?: readonly string[];
};

/** Sibling pages shown as one row of URL tabs, on an exact tab path only. */
export type Hub = {
  id: string;
  label: string;
  tabs: readonly [HubTab, ...HubTab[]];
};

function entityList(
  entity: BrowserRoutedEntity,
  to: NonNullable<LinkProps["to"]>,
  label = "List",
): HubTab {
  return {
    to,
    label,
    name: entityIdentity[entity].pluralLabel,
    icon: entityIdentity[entity].icon,
    entity,
  };
}

function destinationTab(destination: CatalogueDestination): HubTab {
  const { label, route, search, entity, icon, aliases } = destination;
  return {
    to: route,
    label,
    name: label,
    icon: entity ? entityIdentity[entity].icon : navIcons[icon],
    ...(search ? { search } : {}),
    ...(entity ? { entity } : {}),
    ...(aliases ? { aliases } : {}),
  };
}

/** A root's tabs: its own page, then the rest of its catalogue. */
function rootTabs(root: NavRootId): Hub["tabs"] {
  const [first, ...rest] = navDestinationsIn(root).map(destinationTab);
  if (!first) throw new Error(`${root} has no destinations`);
  return [first, ...rest];
}

const [workTab, ...workDestinationTabs] = rootTabs("work");

/**
 * Web-only tab rows. Work, Plan and Explore list their manifest destinations;
 * the others group one list with its views. A route in two hubs shows the
 * first one's tabs, so a list's own hub comes before the root that links to it.
 */
export const HUBS: readonly Hub[] = [
  {
    id: "work",
    label: "Work",
    tabs: [
      { ...workTab, label: "Ledger", name: "Work ledger" },
      {
        ...workTab,
        search: { tab: "decide" },
        label: "Decide",
        name: "Needs you",
      },
      {
        ...workTab,
        search: { tab: "laptop" },
        label: "Chrome",
        name: "Chrome capture",
        icon: IntegrationIcon,
      },
      {
        ...workTab,
        search: { tab: "engineering" },
        label: "Engineering",
        name: "Extraction review",
        icon: InfrastructureIcon,
      },
      {
        to: "/work/research",
        label: "Research",
        name: "Research",
        icon: QualityIcon,
      },
      {
        to: "/work/handled",
        label: "Changes",
        name: "Changes",
        icon: HandledIcon,
      },
      ...workDestinationTabs,
    ],
  },
  {
    id: "inventory",
    label: "Inventory",
    tabs: [
      entityList("inventory", "/inventory"),
      {
        to: "/inventory/insights",
        label: "Insights",
        name: "Inventory insights",
        icon: InsightsIcon,
        aliases: ["Products by category", "Inventory by location"],
      },
    ],
  },
  {
    id: "meals",
    label: "Meals",
    tabs: [
      entityList("meal", "/meals"),
      {
        to: "/meals/suggestions",
        label: "What can I make?",
        name: "What can I make?",
        icon: WhatCanIMakeIcon,
      },
      {
        to: "/meals/shopping-list",
        label: "Shopping list",
        name: "Shopping list",
        icon: ShoppingListIcon,
      },
    ],
  },
  {
    id: "recipes",
    label: "Recipes",
    tabs: [
      entityList("recipe", "/recipes"),
      {
        to: "/recipes/import",
        label: "Import",
        name: "Import recipes",
        icon: FileImportIcon,
      },
      {
        to: "/recipes/graph",
        label: "Graph",
        name: "Recipe graph",
        icon: GraphIcon,
      },
      {
        to: "/recipes/insights",
        label: "Insights",
        name: "Recipe insights",
        icon: InsightsIcon,
        aliases: ["Ingredient co-occurrence", "Ingredients by recipe"],
      },
    ],
  },
  {
    id: "projects",
    label: "Projects",
    tabs: [
      entityList("project", "/projects"),
      {
        to: "/projects/matrix",
        label: "Matrix",
        name: "Project matrix",
        icon: GridIcon,
        aliases: ["Projects by trade", "Projects by vendor", "Project pivot"],
      },
      {
        to: "/projects/graph",
        label: "Graph",
        name: "Projects & tasks graph",
        icon: GraphIcon,
      },
    ],
  },
  {
    id: "garden",
    label: "Garden",
    tabs: [
      { to: "/garden", label: "Overview", name: "Garden", icon: GardenIcon },
      entityList("planting", "/garden/plantings", "Plantings"),
      entityList("plant", "/garden/plants", "Plants"),
      entityList("gardenEntry", "/garden/log", "Log"),
    ],
  },
  {
    id: "shipments",
    label: "Shipments",
    tabs: [
      entityList("shipment", "/shipments"),
      {
        to: "/shipments/insights",
        label: "Insights",
        name: "Shipment insights",
        icon: InsightsIcon,
        aliases: ["Carrier volume", "Transit time", "Delivery speed"],
      },
      {
        to: "/shipments/sales",
        label: "Sales",
        name: "Sales ledger",
        icon: MoneyIcon,
        aliases: ["Sold items", "Sale gain and loss"],
      },
    ],
  },
  {
    id: "categories",
    label: "Categories",
    tabs: [
      {
        to: "/categories",
        label: "Sheet",
        name: "Categories",
        icon: TableIcon,
        aliases: [
          "Category hierarchy",
          "Category sheet",
          "Taxonomies",
          "Item and spending categories",
        ],
      },
      {
        to: "/categories/catalog",
        label: "Catalog",
        name: "Catalog",
        icon: CardsIcon,
        aliases: ["Product catalog", "Catalog tables"],
      },
      {
        to: "/categories/colors",
        label: "Colors",
        name: "Colors",
        icon: AppearanceIcon,
        aliases: ["Color families", "Brand colors", "Shades"],
      },
      {
        to: "/categories/chart",
        label: "Chart",
        name: "Category chart",
        icon: HierarchyIcon,
        aliases: ["Sunburst", "Category breakdown"],
      },
      {
        to: "/categories/matrix",
        label: "Matrix",
        name: "Category matrix",
        icon: GridIcon,
        aliases: ["Category allocation matrix", "Category pivot"],
      },
      entityList("productCategory", "/product-categories", "Item categories"),
      entityList(
        "spendingCategory",
        "/spending-categories",
        "Spending categories",
      ),
    ],
  },
  {
    id: "settings",
    label: "Settings",
    tabs: [
      {
        to: "/settings/account",
        label: "Account",
        name: "Account settings",
        icon: PersonIcon,
      },
      {
        to: "/settings/access",
        label: "Access",
        name: "Access settings",
        icon: SecurityIcon,
      },
      {
        to: "/settings/appearance",
        label: "Appearance",
        name: "Appearance settings",
        icon: AppearanceIcon,
      },
      {
        to: "/settings/connections",
        label: "Connections",
        name: "Connection settings",
        icon: IntegrationIcon,
      },
      {
        to: "/settings/purchases",
        label: "Mail & purchases",
        name: "Mail & purchases settings",
        icon: EmailIcon,
      },
      {
        to: "/settings/household",
        label: "Household",
        name: "Household settings",
        icon: HouseIcon,
      },
      {
        to: "/settings/maintenance",
        label: "Maintenance",
        name: "Maintenance settings",
        icon: MaintenanceIcon,
      },
    ],
  },
  {
    id: "system",
    label: "System tools",
    tabs: [
      {
        to: "/system/background",
        label: "Background work",
        name: "Background work",
        icon: PipelinesIcon,
        aliases: ["Pipelines", "Sources", "Scheduled jobs", "Queue"],
      },
      entityList("run", "/system/runs", "Runs"),
      {
        to: "/system/quality",
        label: "Quality",
        name: "Data quality",
        icon: QualityIcon,
      },
      {
        to: "/system/infra",
        label: "Infra",
        name: "Infra",
        icon: InfrastructureIcon,
        aliases: [
          "Web fetches",
          "AI usage",
          "AI models",
          "Model pricing",
          "AI decisions",
          "Database",
        ],
      },
      {
        to: "/system/schema",
        label: "Schema",
        name: "Schema",
        icon: SchemaIcon,
      },
      {
        to: "/system/corpus",
        label: "Capture corpus",
        name: "Capture corpus",
        icon: FileImportIcon,
        aliases: ["Page fixtures", "Extraction expectations"],
      },
      {
        to: "/system/ui",
        label: "UI",
        name: "Kitchen Sink",
        icon: DesignSystemIcon,
        aliases: ["Design system", "UI kitchen sink", "Components"],
      },
    ],
  },
  { id: "plan", label: "Plan", tabs: rootTabs("plan") },
  { id: "explore", label: "Explore", tabs: rootTabs("explore") },
];

const hubByTab = new Map<string, Hub>();
for (const hub of HUBS)
  for (const tab of hub.tabs) {
    const to = String(tab.to);
    if (!hubByTab.has(to)) hubByTab.set(to, hub);
  }

/**
 * Of the pages sharing a path, the one whose own search is in the URL;
 * otherwise the first.
 */
export function pageForSearch<
  T extends { search?: Readonly<Record<string, string>> },
>(
  pages: readonly T[],
  search: Readonly<Record<string, unknown>>,
): T | undefined {
  return (
    pages.find(
      (page) =>
        page.search &&
        Object.entries(page.search).every(
          ([key, value]) => search[key] === value,
        ),
    ) ?? pages[0]
  );
}

/**
 * The hub and tab when the path is exactly one of its tabs; detail and create
 * pages are not.
 */
export function hubTabForPath(
  pathname: string,
  search: Readonly<Record<string, unknown>> = {},
): { hub: Hub; tab: HubTab } | undefined {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const hub = hubByTab.get(path);
  if (!hub) return undefined;
  const tabSearch =
    path === "/work" &&
    (search.question ||
      search.cluster ||
      search.piRecord ||
      search.piRun ||
      (!search.tab && search.domain))
      ? { ...search, tab: "decide" }
      : search;
  const tab = pageForSearch(
    hub.tabs.filter((entry) => entry.to === path),
    tabSearch,
  );
  return tab ? { hub, tab } : undefined;
}

/** The hub whose tab row shows on this route. */
export function hubForRoute(route: string): Hub | undefined {
  return hubByTab.get(route);
}
