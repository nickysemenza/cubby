import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import type { BrowserRoutedEntity } from "./entity-manifest";
import type { WayfindingDomain } from "./entity-definitions/definition/primitives";

/** Entity rows draw their entity's icon; specialist routes name theirs. */
type SidebarDestination = {
  readonly label: string;
  readonly route: string;
  /**
   * Native keeps this row; the web sidebar leaves it out because System, record
   * links and Cmd+K reach it there.
   */
  readonly nativeOnly?: true;
} & (
  | { readonly entity: BrowserRoutedEntity; readonly icon?: never }
  | { readonly entity?: never; readonly icon: CrossPlatformIconName }
);
export type SidebarSection = {
  readonly id: string;
  /** Empty only for the unheaded top block. */
  readonly label: string;
  readonly domain: WayfindingDomain | null;
  readonly defaultFolded: boolean;
  readonly destinations: readonly SidebarDestination[];
};

/** The ordered sidebar information architecture shared by web and generated Swift. */
export const SIDEBAR_SECTIONS = [
  {
    id: "top",
    label: "",
    domain: null,
    defaultFolded: false,
    destinations: [
      {
        label: "Today",
        route: "/",
        icon: "today",
      },
      {
        label: "Work",
        route: "/work",
        icon: "work",
      },
    ],
  },
  {
    id: "plan",
    label: "Plan",
    domain: "plan",
    defaultFolded: false,
    destinations: [
      {
        label: "Calendar",
        route: "/calendar",
        icon: "calendar",
      },
      {
        label: "Meals",
        route: "/meals",
        entity: "meal",
      },
      {
        label: "What can I make?",
        route: "/meals/suggestions",
        icon: "whatCanIMake",
      },
      {
        label: "Shopping list",
        route: "/meals/shopping-list",
        icon: "shoppingList",
      },
      {
        label: "Outings",
        route: "/outings",
        entity: "outing",
      },
      {
        label: "Artists",
        route: "/artists",
        entity: "artist",
      },
      {
        label: "Places",
        route: "/places",
        entity: "place",
      },
      {
        label: "Rankings",
        route: "/rankings",
        icon: "rankings",
      },
    ],
  },
  {
    id: "cook",
    label: "Cook",
    domain: "cook",
    defaultFolded: false,
    destinations: [
      {
        label: "Recipes",
        route: "/recipes",
        entity: "recipe",
      },
      {
        label: "Cookbooks",
        route: "/cookbooks",
        entity: "cookbook",
      },
      {
        label: "Ingredients",
        route: "/ingredients",
        entity: "ingredient",
      },
      {
        label: "Import recipes",
        route: "/recipes/import",
        icon: "fileImport",
      },
      {
        label: "USDA foods",
        route: "/usda",
        entity: "usda-food",
      },
    ],
  },
  {
    id: "pantry",
    label: "Inventory",
    domain: "pantry",
    defaultFolded: false,
    destinations: [
      {
        label: "Inventory",
        route: "/inventory",
        entity: "inventory",
      },
      {
        label: "Products",
        route: "/products",
        entity: "product",
      },
      {
        label: "Locations",
        route: "/locations",
        entity: "location",
      },
      {
        label: "Item categories",
        route: "/product-categories",
        entity: "productCategory",
      },
      {
        label: "Print labels",
        route: "/labels",
        icon: "labels",
      },
    ],
  },
  {
    id: "garden",
    label: "Garden",
    domain: "garden",
    defaultFolded: false,
    destinations: [
      {
        label: "Overview",
        route: "/garden",
        icon: "garden",
      },
      {
        label: "Plantings",
        route: "/garden/plantings",
        entity: "planting",
      },
      {
        label: "Plants",
        route: "/garden/plants",
        entity: "plant",
      },
      {
        label: "Garden log",
        route: "/garden/log",
        entity: "gardenEntry",
      },
    ],
  },
  {
    id: "house",
    label: "House",
    domain: "house",
    defaultFolded: false,
    destinations: [
      {
        label: "Projects",
        route: "/projects",
        entity: "project",
      },
      {
        label: "Tasks",
        route: "/tasks",
        entity: "task",
      },
    ],
  },
  {
    id: "purchases",
    label: "Purchases",
    domain: "purchases",
    defaultFolded: false,
    destinations: [
      {
        label: "Purchases",
        route: "/purchases",
        entity: "purchase",
      },
      {
        label: "Wishlist",
        route: "/wishlist",
        entity: "wishlistItem",
      },
      {
        label: "Shop orders",
        route: "/shop-orders",
        entity: "shopOrder",
      },
      {
        label: "Shipments",
        route: "/shipments",
        entity: "shipment",
      },
      {
        label: "Emails",
        route: "/emails",
        entity: "email",
      },
      {
        label: "Vendors",
        route: "/vendors",
        entity: "vendor",
      },
      {
        label: "Vendor accounts",
        route: "/vendor-accounts",
        entity: "vendorAccount",
      },
    ],
  },
  {
    id: "finance",
    label: "Finance",
    domain: "finance",
    defaultFolded: false,
    destinations: [
      {
        label: "Expenses",
        route: "/finance/expenses",
        entity: "expense",
      },
      {
        label: "Cash flow",
        route: "/finance/cash-flow",
        icon: "cashFlow",
      },
      {
        label: "Contributions",
        route: "/finance/contributions",
        icon: "contributions",
      },
      {
        label: "Accounts",
        route: "/financial-accounts",
        entity: "financialAccount",
      },
      {
        label: "Transactions",
        route: "/financial-transactions",
        entity: "financialTransaction",
      },
      {
        label: "Spending categories",
        route: "/spending-categories",
        entity: "spendingCategory",
      },
      {
        label: "People",
        route: "/ledger-parties",
        entity: "ledgerParty",
      },
      {
        label: "Transfers",
        route: "/ledger-transfers",
        entity: "ledgerTransfer",
      },
    ],
  },
  {
    id: "records",
    label: "Records",
    domain: null,
    defaultFolded: false,
    destinations: [
      {
        label: "Images",
        route: "/images",
        entity: "image",
      },
      {
        label: "Runs",
        route: "/runs",
        entity: "run",
        nativeOnly: true,
      },
      {
        label: "Devices",
        route: "/devices",
        entity: "device",
        nativeOnly: true,
      },
      {
        label: "Graph",
        route: "/graph",
        icon: "graph",
        nativeOnly: true,
      },
    ],
  },
  {
    id: "system",
    label: "System",
    domain: null,
    defaultFolded: false,
    destinations: [
      {
        label: "System",
        route: "/system",
        icon: "system",
      },
    ],
  },
] as const satisfies readonly SidebarSection[];
