import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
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
  | "shoppingList"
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
      {
        id: "meals",
        label: "Meals",
        route: "/meals",
        entity: "meal",
        root: "plan",
      },
      {
        id: "what-can-i-make",
        label: "What can I make?",
        route: "/meals/suggestions",
        icon: "whatCanIMake",
        root: "plan",
      },
      {
        id: "shopping-list",
        label: "Shopping list",
        route: "/meals/shopping-list",
        icon: "shoppingList",
        root: "plan",
      },
      {
        id: "outings",
        label: "Outings",
        route: "/outings",
        entity: "outing",
        root: "plan",
      },
      {
        id: "artists",
        label: "Artists",
        route: "/artists",
        entity: "artist",
        root: "records",
      },
      {
        id: "places",
        label: "Places",
        route: "/places",
        entity: "place",
        root: "records",
      },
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
      {
        id: "recipes",
        label: "Recipes",
        route: "/recipes",
        entity: "recipe",
        root: "records",
      },
      {
        id: "cookbooks",
        label: "Cookbooks",
        route: "/cookbooks",
        entity: "cookbook",
        root: "records",
      },
      {
        id: "ingredients",
        label: "Ingredients",
        route: "/ingredients",
        entity: "ingredient",
        root: "records",
      },
      {
        id: "import-recipes",
        label: "Import recipes",
        route: "/recipes/import",
        icon: "fileImport",
        root: "records",
        actionOf: "recipes",
      },
      {
        id: "usda-foods",
        label: "USDA foods",
        route: "/usda",
        entity: "usda-food",
        root: "records",
      },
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
      {
        id: "inventory",
        label: "Inventory",
        route: "/inventory",
        entity: "inventory",
        root: "records",
      },
      {
        id: "products",
        label: "Products",
        route: "/products",
        entity: "product",
        root: "records",
      },
      {
        id: "locations",
        label: "Locations",
        route: "/locations",
        entity: "location",
        root: "records",
      },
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
      {
        id: "item-categories",
        label: "Item categories",
        route: "/product-categories",
        entity: "productCategory",
        root: "records",
      },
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
      {
        id: "plantings",
        label: "Plantings",
        route: "/garden/plantings",
        entity: "planting",
        root: "records",
      },
      {
        id: "plants",
        label: "Plants",
        route: "/garden/plants",
        entity: "plant",
        root: "records",
      },
      {
        id: "garden-log",
        label: "Garden log",
        route: "/garden/log",
        entity: "gardenEntry",
        root: "records",
      },
    ],
  },
  {
    id: "house",
    label: "House",
    domain: "house",
    destinations: [
      {
        id: "projects",
        label: "Projects",
        route: "/projects",
        entity: "project",
        root: "plan",
      },
      {
        id: "tasks",
        label: "Tasks",
        route: "/tasks",
        entity: "task",
        root: "plan",
      },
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
      {
        id: "purchases",
        label: "Purchases",
        route: "/purchases",
        entity: "purchase",
        root: "records",
      },
      {
        id: "wishlist",
        label: "Wishlist",
        route: "/wishlist",
        entity: "wishlistItem",
        root: "records",
      },
      {
        id: "prices",
        label: "Prices",
        route: "/prices",
        entity: "price",
        root: "records",
      },
      {
        id: "shop-orders",
        label: "Shop orders",
        route: "/shop-orders",
        entity: "shopOrder",
        root: "records",
      },
      {
        id: "shipments",
        label: "Shipments",
        route: "/shipments",
        entity: "shipment",
        root: "records",
      },
      {
        id: "shipment-insights",
        label: "Shipment insights",
        route: "/shipments/insights",
        icon: "insights",
        root: "explore",
        aliases: ["Carrier volume", "Transit time", "Delivery speed"],
      },
      {
        id: "emails",
        label: "Emails",
        route: "/emails",
        entity: "email",
        root: "records",
      },
      {
        id: "vendors",
        label: "Vendors",
        route: "/vendors",
        entity: "vendor",
        root: "records",
      },
      {
        id: "vendor-accounts",
        label: "Vendor accounts",
        route: "/vendor-accounts",
        entity: "vendorAccount",
        root: "records",
      },
    ],
  },
  {
    id: "finance",
    label: "Finance",
    domain: "finance",
    destinations: [
      {
        id: "expenses",
        label: "Expenses",
        route: "/finance/expenses",
        entity: "expense",
        root: "records",
        aliases: ["Finance"],
      },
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
      {
        id: "accounts",
        label: "Accounts",
        route: "/financial-accounts",
        entity: "financialAccount",
        root: "records",
      },
      {
        id: "transactions",
        label: "Transactions",
        route: "/financial-transactions",
        entity: "financialTransaction",
        root: "records",
      },
      {
        id: "transaction-imports",
        label: "Transaction imports",
        route: "/transaction-imports",
        entity: "transactionImport",
        root: "work",
        aliases: ["Statement imports"],
      },
      {
        id: "finance-triage",
        label: "Finance triage",
        route: "/finance/triage",
        icon: "rules",
        root: "work",
      },
      {
        id: "spending-categories",
        label: "Spending categories",
        route: "/spending-categories",
        entity: "spendingCategory",
        root: "records",
      },
      {
        id: "people",
        label: "People",
        route: "/ledger-parties",
        entity: "ledgerParty",
        root: "records",
      },
      {
        id: "transfers",
        label: "Transfers",
        route: "/ledger-transfers",
        entity: "ledgerTransfer",
        root: "records",
      },
    ],
  },
  {
    id: "records",
    label: "Records",
    domain: null,
    destinations: [
      {
        id: "images",
        label: "Images",
        route: "/images",
        entity: "image",
        root: "records",
      },
      {
        id: "runs",
        label: "Runs",
        route: "/system/runs",
        entity: "run",
      },
      {
        id: "devices",
        label: "Devices",
        route: "/devices",
        entity: "device",
      },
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
  plan: [
    ...NAV_VISIBLE.plan,
    "maintenance",
    "what-can-i-make",
    "shopping-list",
    "outings",
  ],
  explore: [
    ...NAV_VISIBLE.explore,
    "contributions",
    "points",
    "shipment-insights",
    "rankings",
  ],
};
