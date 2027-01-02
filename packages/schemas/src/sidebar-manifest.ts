import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { ENTITY_IDENTITIES } from "@cubby/schemas/values/entity-identities";
import type { BrowserRoutedEntity } from "./entity-manifest";
import type { WayfindingDomain } from "./entity-definitions/definition/primitives";

export type NavRootId = "today" | "work" | "plan" | "records" | "explore";

/** Icons a destination or root draws. Each client maps every one of them. */
export type NavIconName = Extract<
  CrossPlatformIconName,
  | "activity"
  | "apparel"
  | "calendar"
  | "cashFlow"
  | "contributions"
  | "fileImport"
  | "garden"
  | "graph"
  | "handled"
  | "insights"
  | "labels"
  | "maintenance"
  | "plan"
  | "points"
  | "rankings"
  | "records"
  | "rules"
  | "sources"
  | "spendingCategory"
  | "system"
  | "table"
  | "today"
  | "whatCanIMake"
  | "work"
>;

/** Entity rows draw their entity's icon; specialist routes name theirs. */
export type NavDestination = {
  /** Stable across label and route changes. */
  readonly id: string;
  readonly label: string;
  readonly route: string;
  /** Search the destination opens with. */
  readonly search?: Readonly<Record<string, string>>;
  /** The one root that owns it. Without one, search and System tools reach it. */
  readonly root?: NavRootId;
  /** Other names search matches. */
  readonly aliases?: readonly string[];
  /** The list this acts on. The Records chooser shows it beside that list. */
  readonly actionOf?: string;
  /** Set when only the web has it; every other destination is on Apple too. */
  readonly webOnly?: true;
} & (
  | { readonly entity: BrowserRoutedEntity; readonly icon?: never }
  | { readonly entity?: never; readonly icon: NavIconName }
);
type SidebarSection = {
  readonly id: string;
  /** Empty only for the unheaded top block. */
  readonly label: string;
  readonly domain: WayfindingDomain | null;
  readonly destinations: readonly NavDestination[];
};

type IdentityByKey = {
  readonly [E in (typeof ENTITY_IDENTITIES)[number] as E["key"]]: E;
};
type LastPathSegment<S extends string> = S extends `${string}/${infer Rest}`
  ? LastPathSegment<Rest>
  : S;
type DefaultDestinationId<E extends BrowserRoutedEntity> = LastPathSegment<
  IdentityByKey[E]["basePath"]
>;
type DefaultDestinationRoute<E extends BrowserRoutedEntity> =
  `/${IdentityByKey[E]["basePath"]}`;

const BASE_PATH_BY_ENTITY = Object.fromEntries(
  ENTITY_IDENTITIES.map((entry) => [entry.key, entry.basePath]),
) as { readonly [K in keyof IdentityByKey]: IdentityByKey[K]["basePath"] };

type EntityDestinationOptions = {
  readonly id?: string;
  readonly label?: string;
  readonly route?: string;
  readonly root?: NavRootId;
  readonly aliases?: readonly string[];
};

function entityDestination<
  const E extends BrowserRoutedEntity,
  const Opts extends EntityDestinationOptions = Record<never, never>,
>(
  entity: E,
  options?: Opts,
): {
  readonly id: Opts extends { readonly id: infer Id extends string }
    ? Id
    : DefaultDestinationId<E>;
  readonly label: string;
  readonly route: Opts extends { readonly route: infer Route extends string }
    ? Route
    : DefaultDestinationRoute<E>;
  readonly entity: E;
  readonly root?: NavRootId;
  readonly aliases?: readonly string[];
} {
  const basePath = BASE_PATH_BY_ENTITY[entity];
  const id = options?.id ?? basePath.slice(basePath.lastIndexOf("/") + 1);
  const rawLabel = id.replaceAll("-", " ");
  const label =
    options?.label ?? rawLabel[0]!.toUpperCase() + rawLabel.slice(1);
  const route = options?.route ?? `/${basePath}`;
  return {
    id,
    label,
    route,
    entity,
    ...(options?.root ? { root: options.root } : {}),
    ...(options?.aliases ? { aliases: options.aliases } : {}),
  } as never;
}

/**
 * Every stable destination by topic, shared by web and generated Swift. Roots,
 * contextual links, search and the Records chooser all select from this catalogue.
 */
export const SIDEBAR_SECTIONS = [
  {
    id: "top",
    label: "",
    domain: null,
    destinations: [
      {
        id: "today",
        label: "Today",
        route: "/",
        icon: "today",
        root: "today",
        aliases: ["Home"],
      },
      {
        id: "work",
        label: "Work",
        route: "/work",
        icon: "work",
        root: "work",
        aliases: ["Needs you"],
      },
      {
        id: "records",
        label: "Records",
        route: "/records",
        icon: "records",
        root: "records",
        aliases: ["All lists", "Browse"],
        webOnly: true,
      },
      {
        id: "explore",
        label: "Explore",
        route: "/explore",
        icon: "insights",
        root: "explore",
        aliases: ["Plot", "Charts", "Analytics", "Compare"],
      },
    ],
  },
  {
    id: "plan",
    label: "Plan",
    domain: "plan",
    destinations: [
      {
        id: "calendar",
        label: "Calendar",
        route: "/calendar",
        icon: "calendar",
        root: "plan",
      },
      entityDestination("meal", { root: "plan" }),
      {
        id: "what-can-i-make",
        label: "What can I make?",
        route: "/meals/suggestions",
        icon: "whatCanIMake",
        root: "plan",
      },
      entityDestination("outing", { root: "plan" }),
      entityDestination("artist", { root: "records" }),
      entityDestination("place", { root: "records" }),
      {
        id: "health",
        label: "Health",
        route: "/health",
        icon: "activity",
        root: "records",
        aliases: ["Apple Health", "Measurements", "Nutrition trends", "Sleep"],
      },
      {
        id: "rankings",
        label: "Rankings",
        route: "/rankings",
        icon: "rankings",
        root: "explore",
      },
    ],
  },
  {
    id: "cook",
    label: "Cook",
    domain: "cook",
    destinations: [
      entityDestination("recipe", { root: "records" }),
      entityDestination("cookbook", { root: "records" }),
      entityDestination("ingredient", { root: "records" }),
      {
        id: "import-recipes",
        label: "Import recipes",
        route: "/recipes/import",
        icon: "fileImport",
        root: "records",
        actionOf: "recipes",
      },
      entityDestination("usda-food", {
        id: "usda-foods",
        label: "USDA foods",
        root: "records",
      }),
    ],
  },
  {
    id: "pantry",
    label: "Inventory",
    domain: "pantry",
    destinations: [
      {
        id: "wardrobe",
        label: "Wardrobe",
        route: "/wardrobe",
        icon: "apparel",
        root: "records",
        aliases: ["Closet", "Clothes"],
      },
      entityDestination("inventory", { root: "records" }),
      entityDestination("product", { root: "records" }),
      entityDestination("location", { root: "records" }),
      {
        id: "categories",
        label: "Categories",
        route: "/categories",
        icon: "table",
        root: "records",
        aliases: [
          "Category hierarchy",
          "Category sheet",
          "Taxonomies",
          "Item and spending categories",
        ],
      },
      {
        id: "suggested-categories",
        label: "Suggested categories",
        route: "/categories/suggested",
        icon: "handled",
        root: "work",
        aliases: ["Uncategorized expenses", "Review categories by seller"],
      },
      entityDestination("productCategory", {
        id: "item-categories",
        root: "records",
      }),
      {
        id: "labels",
        label: "Print labels",
        route: "/labels",
        icon: "labels",
        root: "records",
        actionOf: "inventory",
      },
    ],
  },
  {
    id: "garden",
    label: "Garden",
    domain: "garden",
    destinations: [
      {
        id: "garden",
        label: "Garden year",
        route: "/garden",
        search: { mode: "plan" },
        icon: "garden",
        root: "plan",
        aliases: ["Garden", "Garden plan", "Timing", "Practice"],
      },
      entityDestination("planting", { root: "records" }),
      entityDestination("plant", { root: "records" }),
      entityDestination("gardenEntry", {
        id: "garden-log",
        root: "records",
      }),
    ],
  },
  {
    id: "house",
    label: "House",
    domain: "house",
    destinations: [
      entityDestination("project", { root: "plan" }),
      entityDestination("task", { root: "plan" }),
      {
        id: "maintenance",
        label: "Maintenance",
        route: "/tasks",
        search: {
          maintenanceProjectSearch: "maintenance",
          view: "maintenance",
        },
        icon: "maintenance",
        root: "plan",
        aliases: ["Upkeep"],
      },
    ],
  },
  {
    id: "purchases",
    label: "Purchases",
    domain: "purchases",
    destinations: [
      entityDestination("purchase", { root: "records" }),
      entityDestination("wishlistItem", { root: "records" }),
      entityDestination("price", { root: "records" }),
      entityDestination("shopOrder", { root: "records" }),
      entityDestination("shipment", { root: "records" }),
      {
        id: "shipment-insights",
        label: "Shipment insights",
        route: "/shipments/insights",
        icon: "insights",
        root: "explore",
        aliases: ["Carrier volume", "Transit time", "Delivery speed"],
      },
      entityDestination("email", { root: "records" }),
      entityDestination("vendor", { root: "records" }),
      entityDestination("vendorAccount", { root: "records" }),
    ],
  },
  {
    id: "finance",
    label: "Finance",
    domain: "finance",
    destinations: [
      entityDestination("expense", {
        root: "records",
        aliases: ["Finance"],
      }),
      {
        id: "spending",
        label: "Spending",
        route: "/finance/spending",
        icon: "spendingCategory",
        root: "explore",
        aliases: ["Insights", "Spending by category", "Spending analytics"],
      },
      {
        id: "cash-flow",
        label: "Cash flow",
        route: "/finance/cash-flow",
        icon: "cashFlow",
        root: "explore",
      },
      {
        id: "contributions",
        label: "Contributions",
        route: "/finance/contributions",
        icon: "contributions",
        root: "explore",
      },
      {
        id: "points",
        label: "Points",
        route: "/finance/points",
        icon: "points",
        root: "explore",
        aliases: ["Points and miles", "Miles used", "Points by program"],
      },
      entityDestination("financialAccount", {
        id: "accounts",
        root: "records",
      }),
      entityDestination("financialTransaction", {
        id: "transactions",
        root: "records",
      }),
      entityDestination("transactionImport", {
        root: "work",
        aliases: ["Statement imports"],
      }),
      {
        id: "finance-triage",
        label: "Finance triage",
        route: "/finance/triage",
        icon: "rules",
        root: "work",
      },
      entityDestination("spendingCategory", { root: "records" }),
      entityDestination("ledgerParty", { id: "people", root: "records" }),
      entityDestination("ledgerTransfer", {
        id: "transfers",
        root: "records",
      }),
    ],
  },
  {
    id: "records",
    label: "Records",
    domain: null,
    destinations: [
      entityDestination("image", { root: "records" }),
      entityDestination("run", { route: "/system/runs" }),
      entityDestination("device"),
      {
        id: "graph",
        label: "Graph",
        route: "/graph",
        icon: "graph",
      },
    ],
  },
  {
    id: "system",
    label: "System",
    domain: null,
    destinations: [
      {
        id: "sources",
        label: "Background work",
        route: "/system/background",
        icon: "sources",
        root: "work",
        aliases: ["Sources", "Pipelines", "Scheduled jobs", "Queue"],
      },
      {
        id: "system",
        label: "System tools",
        route: "/system",
        icon: "system",
      },
    ],
  },
] as const satisfies readonly SidebarSection[];

type CatalogueRow = (typeof SIDEBAR_SECTIONS)[number]["destinations"][number];
type NavDestinationId = CatalogueRow["id"];
/** A row read back from the catalogue; the web router checks its route. */
export type CatalogueDestination = NavDestination & {
  readonly id: NavDestinationId;
  readonly route: CatalogueRow["route"];
};

/** Each root's name, and the destination it opens. */
export const NAV_ROOTS = [
  { id: "today", label: "Today", icon: "today", opens: "today" },
  { id: "work", label: "Work", icon: "work", opens: "work" },
  { id: "plan", label: "Plan", icon: "plan", opens: "calendar" },
  { id: "records", label: "Records", icon: "records", opens: "records" },
  { id: "explore", label: "Explore", icon: "insights", opens: "explore" },
] as const satisfies readonly {
  readonly id: NavRootId;
  readonly label: string;
  readonly icon: NavIconName;
  readonly opens: NavDestinationId;
}[];

const destinations = SIDEBAR_SECTIONS.flatMap(
  (section): readonly CatalogueDestination[] => section.destinations,
);

export function navDestination(id: NavDestinationId): CatalogueDestination {
  const found = destinations.find((destination) => destination.id === id);
  if (!found) throw new Error(`No navigation destination ${id}`);
  return found;
}

/** A root's destinations in catalogue order. */
export const navDestinationsIn = (
  root: NavRootId,
): readonly CatalogueDestination[] =>
  destinations.filter((destination) => destination.root === root);

type DesktopLinks = Readonly<Record<NavRootId, readonly NavDestinationId[]>>;

/** These links stay visible while the user works in another section. */
export const NAV_VISIBLE: DesktopLinks = {
  today: [],
  work: ["sources", "transaction-imports"],
  plan: ["calendar", "tasks", "projects", "meals", "garden"],
  records: [
    "wardrobe",
    "inventory",
    "products",
    "transactions",
    "accounts",
    "recipes",
    "cookbooks",
    "images",
  ],
  explore: ["spending", "cash-flow"],
};

/** The active section adds its related pages. Records opens the full chooser. */
export const NAV_CONTEXT: DesktopLinks = {
  ...NAV_VISIBLE,
  work: [...NAV_VISIBLE.work, "suggested-categories", "finance-triage"],
  plan: [...NAV_VISIBLE.plan, "maintenance", "what-can-i-make", "outings"],
  explore: [
    ...NAV_VISIBLE.explore,
    "contributions",
    "points",
    "shipment-insights",
    "rankings",
  ],
};
