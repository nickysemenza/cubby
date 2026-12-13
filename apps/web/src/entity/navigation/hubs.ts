import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { BasketIcon } from "@phosphor-icons/react/dist/csr/Basket";
import { BookOpenTextIcon } from "@phosphor-icons/react/dist/csr/BookOpenText";
import { ChartLineIcon } from "@phosphor-icons/react/dist/csr/ChartLine";
import { ChartPieSliceIcon } from "@phosphor-icons/react/dist/csr/ChartPieSlice";
import { CpuIcon } from "@phosphor-icons/react/dist/csr/Cpu";
import { FlowArrowIcon } from "@phosphor-icons/react/dist/csr/FlowArrow";
import { GraphIcon } from "@phosphor-icons/react/dist/csr/Graph";
import { LightbulbIcon } from "@phosphor-icons/react/dist/csr/Lightbulb";
import { PlantIcon } from "@phosphor-icons/react/dist/csr/Plant";
import { PulseIcon } from "@phosphor-icons/react/dist/csr/Pulse";
import { ReceiptIcon } from "@phosphor-icons/react/dist/csr/Receipt";
import { ScalesIcon } from "@phosphor-icons/react/dist/csr/Scales";
import { SealCheckIcon } from "@phosphor-icons/react/dist/csr/SealCheck";
import { ShoppingCartIcon } from "@phosphor-icons/react/dist/csr/ShoppingCart";
import { SwatchesIcon } from "@phosphor-icons/react/dist/csr/Swatches";
import { TrayArrowDownIcon } from "@phosphor-icons/react/dist/csr/TrayArrowDown";
import { TreeStructureIcon } from "@phosphor-icons/react/dist/csr/TreeStructure";
import { UsersThreeIcon } from "@phosphor-icons/react/dist/csr/UsersThree";
import type { Icon } from "@phosphor-icons/react/lib";
import type { LinkProps } from "@tanstack/react-router";

import { entityIdentity } from "~/entity/entity-identity";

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
    icon: entityIdentity[entity].phosphorIcon,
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
      { to: "/work", label: "Needs you", name: "Needs you", icon: PulseIcon },
      {
        to: "/work/handled",
        label: "Handled",
        name: "Handled",
        icon: ReceiptIcon,
      },
      {
        to: "/work/standing-rules",
        label: "Rules",
        name: "Standing rules",
        icon: ScalesIcon,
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
        icon: ChartPieSliceIcon,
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
        icon: BasketIcon,
      },
      {
        to: "/meals/shopping-list",
        label: "Shopping list",
        name: "Shopping list",
        icon: ShoppingCartIcon,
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
        icon: BookOpenTextIcon,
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
        icon: ChartPieSliceIcon,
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
      { to: "/garden", label: "Overview", name: "Garden", icon: PlantIcon },
      entityList("planting", "/garden/plantings", "Plantings"),
      entityList("plant", "/garden/plants", "Plants"),
      entityList("gardenEntry", "/garden/log", "Log"),
    ],
  },
  {
    id: "finance",
    label: "Finance",
    prefix: "/finance",
    tabs: [
      entityList("expense", "/finance/expenses", "Expenses"),
      {
        to: "/finance/cash-flow",
        label: "Cash flow",
        name: "Cash flow",
        icon: ChartLineIcon,
      },
      {
        to: "/finance/contributions",
        label: "Contributions",
        name: "Contributions",
        icon: UsersThreeIcon,
      },
      {
        to: "/finance/insights",
        label: "Insights",
        name: "Insights",
        icon: LightbulbIcon,
      },
      {
        to: "/finance/triage",
        label: "Triage",
        name: "Finance triage",
        icon: ScalesIcon,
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
        icon: TrayArrowDownIcon,
      },
      {
        to: "/system/pipelines",
        label: "Pipelines",
        name: "Pipelines",
        icon: FlowArrowIcon,
      },
      entityList("run", "/system/runs", "Runs"),
      {
        to: "/system/quality",
        label: "Quality",
        name: "Data quality",
        icon: SealCheckIcon,
      },
      {
        to: "/system/infra",
        label: "Infra",
        name: "Infra",
        icon: CpuIcon,
        aliases: ["Web fetches", "AI usage", "AI decisions", "Database"],
      },
      {
        to: "/system/schema",
        label: "Schema",
        name: "Schema",
        icon: TreeStructureIcon,
      },
      {
        to: "/system/ui",
        label: "UI",
        name: "Kitchen Sink",
        icon: SwatchesIcon,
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
  return HUBS.find((hub) => segmentMatches(path, hub.prefix));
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
