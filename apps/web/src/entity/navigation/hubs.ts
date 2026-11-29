import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { ArrowsLeftRightIcon } from "@phosphor-icons/react/dist/csr/ArrowsLeftRight";
import { BookOpenTextIcon } from "@phosphor-icons/react/dist/csr/BookOpenText";
import { ChartBarIcon } from "@phosphor-icons/react/dist/csr/ChartBar";
import { ChartLineIcon } from "@phosphor-icons/react/dist/csr/ChartLine";
import { ClockCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ClockCounterClockwise";
import { ColumnsIcon } from "@phosphor-icons/react/dist/csr/Columns";
import { CubeFocusIcon } from "@phosphor-icons/react/dist/csr/CubeFocus";
import { DatabaseIcon } from "@phosphor-icons/react/dist/csr/Database";
import { GearIcon } from "@phosphor-icons/react/dist/csr/Gear";
import { LightbulbIcon } from "@phosphor-icons/react/dist/csr/Lightbulb";
import { ListChecksIcon } from "@phosphor-icons/react/dist/csr/ListChecks";
import { PlantIcon } from "@phosphor-icons/react/dist/csr/Plant";
import { PulseIcon } from "@phosphor-icons/react/dist/csr/Pulse";
import { QuestionIcon } from "@phosphor-icons/react/dist/csr/Question";
import { RobotIcon } from "@phosphor-icons/react/dist/csr/Robot";
import { ShoppingCartIcon } from "@phosphor-icons/react/dist/csr/ShoppingCart";
import { SparkleIcon } from "@phosphor-icons/react/dist/csr/Sparkle";
import { UsersThreeIcon } from "@phosphor-icons/react/dist/csr/UsersThree";
import { WarehouseIcon } from "@phosphor-icons/react/dist/csr/Warehouse";
import type { Icon } from "@phosphor-icons/react/lib";
import type { LinkProps } from "@tanstack/react-router";

import { entities } from "~/entity/entities";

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
    name: entities[entity].pluralLabel,
    icon: entities[entity].phosphorIcon,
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
      { to: "/work", label: "Overview", name: "Work", icon: PulseIcon },
      {
        to: "/work/background",
        label: "Background",
        name: "Background work",
        icon: GearIcon,
      },
      {
        to: "/work/queue",
        label: "Queue",
        name: "Work queue",
        icon: ListChecksIcon,
      },
      {
        to: "/work/agent-backlog",
        label: "Agent backlog",
        name: "Agent backlog",
        icon: RobotIcon,
      },
      {
        to: "/work/missing-facts",
        label: "Missing facts",
        name: "Missing facts",
        icon: QuestionIcon,
      },
      {
        to: "/work/suggestions",
        label: "Suggestions",
        name: "Suggestions",
        icon: LightbulbIcon,
      },
      {
        to: "/work/history",
        label: "History",
        name: "History",
        icon: ClockCounterClockwiseIcon,
      },
      {
        to: "/work/storage",
        label: "Storage",
        name: "Storage",
        icon: DatabaseIcon,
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
        icon: SparkleIcon,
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
        to: "/recipes/compare",
        label: "Compare",
        name: "Compare recipes",
        icon: ColumnsIcon,
      },
      {
        to: "/recipes/import",
        label: "Import",
        name: "Import recipes",
        icon: BookOpenTextIcon,
      },
    ],
  },
  {
    id: "ingredients",
    label: "Ingredients",
    prefix: "/ingredients",
    tabs: [
      entityList("ingredient", "/ingredients"),
      {
        to: "/ingredients/workbench",
        label: "Workbench",
        name: "Ingredient workbench",
        icon: ListChecksIcon,
      },
      {
        to: "/ingredients/equivalences",
        label: "Equivalences",
        name: "Equivalences",
        icon: ArrowsLeftRightIcon,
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
        to: "/inventory/triage",
        label: "Triage",
        name: "Shelf triage",
        icon: ListChecksIcon,
      },
      {
        to: "/inventory/pantry-view",
        label: "Pantry view",
        name: "Pantry view",
        icon: CubeFocusIcon,
      },
    ],
  },
  {
    id: "locations",
    label: "Locations",
    prefix: "/locations",
    tabs: [
      entityList("location", "/locations"),
      {
        to: "/locations/arrange",
        label: "Arrange",
        name: "Arrange locations",
        icon: WarehouseIcon,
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
    id: "emails",
    label: "Emails",
    prefix: "/emails",
    tabs: [
      entityList("email", "/emails"),
      {
        to: "/emails/coverage",
        label: "Coverage",
        name: "Email coverage",
        icon: ChartBarIcon,
      },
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
