import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type { LinkProps } from "@tanstack/react-router";

import { entityIdentity } from "~/entity/entity-identity";
import type { Icon } from "~/ui/icon";
import { AppearanceIcon } from "~/ui/icons/appearance.gen";
import { CardsIcon } from "~/ui/icons/cards.gen";
import { CashFlowIcon } from "~/ui/icons/cash-flow.gen";
import { ContributionsIcon } from "~/ui/icons/contributions.gen";
import { DesignSystemIcon } from "~/ui/icons/design-system.gen";
import { EmailIcon } from "~/ui/icons/email.gen";
import { FileImportIcon } from "~/ui/icons/file-import.gen";
import { GardenIcon } from "~/ui/icons/garden.gen";
import { GraphIcon } from "~/ui/icons/graph.gen";
import { GridIcon } from "~/ui/icons/grid.gen";
import { HandledIcon } from "~/ui/icons/handled.gen";
import { HouseIcon } from "~/ui/icons/house.gen";
import { InfrastructureIcon } from "~/ui/icons/infrastructure.gen";
import { InsightsIcon } from "~/ui/icons/insights.gen";
import { IntegrationIcon } from "~/ui/icons/integration.gen";
import { MaintenanceIcon } from "~/ui/icons/maintenance.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { PipelinesIcon } from "~/ui/icons/pipelines.gen";
import { PointsIcon } from "~/ui/icons/points.gen";
import { QualityIcon } from "~/ui/icons/quality.gen";
import { RulesIcon } from "~/ui/icons/rules.gen";
import { SchemaIcon } from "~/ui/icons/schema.gen";
import { SecurityIcon } from "~/ui/icons/security.gen";
import { ShoppingListIcon } from "~/ui/icons/shopping-list.gen";
import { SourcesIcon } from "~/ui/icons/sources.gen";
import { TableIcon } from "~/ui/icons/table.gen";
import { WhatCanIMakeIcon } from "~/ui/icons/what-can-i-make.gen";
import { WorkIcon } from "~/ui/icons/work.gen";

/**
 * One page of a hub. `label` is the short tab text; `name` is how the page is
 * found from search and named on phones when it is not the hub's first tab.
 */
export type HubTab = {
  to: NonNullable<LinkProps["to"]>;
  label: string;
  name: string;
  icon: Icon;
  entity?: BrowserRoutedEntity;
  /** Other names search matches for this page. */
  aliases?: readonly string[];
};

/**
 * Sibling pages shown as one sidebar row and one row of URL tabs. `prefix`
 * owns every path under it (detail and create pages included) for sidebar
 * highlighting; the tab row itself appears only on an exact tab path.
 */
export type Hub = {
  id: string;
  label: string;
  prefix: string;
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

/**
 * Web-only grouping over the shared sidebar manifest. Native clients keep the
 * manifest's individual destinations; the web sidebar collapses each hub's
 * destinations into its first tab's row.
 */
export const HUBS: readonly Hub[] = [
  {
    id: "work",
    label: "Work",
    prefix: "/work",
    tabs: [
      { to: "/work", label: "Needs you", name: "Needs you", icon: WorkIcon },
      {
        to: "/work/handled",
        label: "Changes",
        name: "Changes",
        icon: HandledIcon,
      },
      {
        to: "/work/standing-rules",
        label: "Rules",
        name: "Standing rules",
        icon: RulesIcon,
      },
    ],
  },
  {
    id: "inventory",
    label: "Inventory",
    prefix: "/inventory",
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
    prefix: "/meals",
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
    prefix: "/recipes",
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
    prefix: "/projects",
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
    prefix: "/garden",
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
    prefix: "/shipments",
    tabs: [
      entityList("shipment", "/shipments"),
      {
        to: "/shipments/insights",
        label: "Insights",
        name: "Shipment insights",
        icon: InsightsIcon,
        aliases: ["Carrier volume", "Transit time", "Delivery speed"],
      },
    ],
  },
  {
    id: "categories",
    label: "Categories",
    prefix: "/categories",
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
        to: "/categories/matrix",
        label: "Matrix",
        name: "Category matrix",
        icon: GridIcon,
        aliases: ["Category allocation matrix", "Category pivot"],
      },
      {
        to: "/categories/suggested",
        label: "Suggested",
        name: "Suggested categories",
        icon: HandledIcon,
        aliases: ["Uncategorized expenses", "Review categories by seller"],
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
    id: "finance",
    label: "Finance",
    prefix: "/finance",
    tabs: [
      entityList("expense", "/finance/expenses", "Expenses"),
      {
        to: "/finance/spending",
        label: "Spending",
        name: "Spending",
        icon: InsightsIcon,
        aliases: ["Insights", "Spending by category", "Spending analytics"],
      },
      {
        to: "/finance/points",
        label: "Points",
        name: "Points",
        icon: PointsIcon,
        aliases: ["Points and miles", "Miles used", "Points by program"],
      },
      entityList(
        "transactionImport",
        "/transaction-imports",
        "Transaction imports",
      ),
      {
        to: "/finance/cash-flow",
        label: "Cash flow",
        name: "Cash flow",
        icon: CashFlowIcon,
      },
      {
        to: "/finance/contributions",
        label: "Contributions",
        name: "Contributions",
        icon: ContributionsIcon,
      },
      {
        to: "/finance/triage",
        label: "Triage",
        name: "Finance triage",
        icon: RulesIcon,
      },
    ],
  },
  {
    id: "settings",
    label: "Settings",
    prefix: "/settings",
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
    label: "System",
    prefix: "/system",
    tabs: [
      {
        to: "/system/sources",
        label: "Sources",
        name: "Sources",
        icon: SourcesIcon,
      },
      {
        to: "/system/pipelines",
        label: "Pipelines",
        name: "Pipelines",
        icon: PipelinesIcon,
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
];

function segmentMatches(pathname: string, prefix: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function normalize(pathname: string) {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

const hubByTab = new Map<string, Hub>(
  HUBS.flatMap((hub) => hub.tabs.map((tab) => [String(tab.to), hub] as const)),
);

/** The hub whose prefix owns this path, at any depth. */
export function hubForPath(pathname: string): Hub | undefined {
  const path = normalize(pathname);
  return HUBS.find(
    (hub) =>
      segmentMatches(path, hub.prefix) ||
      hub.tabs.some((tab) => segmentMatches(path, String(tab.to))),
  );
}

/** The hub and tab when the path is exactly one of its tabs; detail and create pages are not. */
export function hubTabForPath(
  pathname: string,
): { hub: Hub; tab: HubTab } | undefined {
  const path = normalize(pathname);
  const hub = hubByTab.get(path);
  const tab = hub?.tabs.find((entry) => entry.to === path);
  return hub && tab ? { hub, tab } : undefined;
}

/** The deepest tab whose path owns this one: a planting record's tab is Plantings. */
export function owningHubTab(pathname: string): HubTab | undefined {
  const path = normalize(pathname);
  let best: HubTab | undefined;
  for (const hub of HUBS) {
    for (const tab of hub.tabs) {
      const to = String(tab.to);
      if (
        segmentMatches(path, to) &&
        (best === undefined || to.length > String(best.to).length)
      ) {
        best = tab;
      }
    }
  }
  return best;
}

export function hubForRoute(route: string): Hub | undefined {
  return hubByTab.get(route);
}
