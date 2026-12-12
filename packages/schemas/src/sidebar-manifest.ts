import type { BrowserRoutedEntity } from "./entity-manifest";
import type { WayfindingDomain } from "./entity-definitions/definition/primitives";

/** Entity glyphs come from the catalog; specialist routes declare their Apple glyph. */
type SidebarDestination = {
  readonly label: string;
  readonly route: string;
  /**
   * Native keeps this row; the web sidebar leaves it out because System, record
   * links and Cmd+K reach it there.
   */
  readonly nativeOnly?: true;
} & (
  | { readonly entity: BrowserRoutedEntity; readonly sfSymbol?: never }
  | { readonly entity?: never; readonly sfSymbol: string }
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
        sfSymbol: "sun.horizon",
      },
      {
        label: "Work",
        route: "/work",
        sfSymbol: "waveform.path.ecg",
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
        sfSymbol: "calendar",
      },
      {
        label: "Meals",
        route: "/meals",
        entity: "meal",
      },
      {
        label: "What can I make?",
        route: "/meals/suggestions",
        sfSymbol: "sparkles",
      },
      {
        label: "Shopping list",
        route: "/meals/shopping-list",
        sfSymbol: "cart",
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
        sfSymbol: "book",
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
        sfSymbol: "qrcode",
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
        sfSymbol: "leaf",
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
        sfSymbol: "chart.xyaxis.line",
      },
      {
        label: "Contributions",
        route: "/finance/contributions",
        sfSymbol: "arrow.left.arrow.right",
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
        sfSymbol: "point.3.connected.trianglepath.dotted",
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
        sfSymbol: "gauge.with.dots.needle.33percent",
      },
    ],
  },
] as const satisfies readonly SidebarSection[];
