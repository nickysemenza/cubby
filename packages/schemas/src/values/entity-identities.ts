import type { RecordKey } from "./record.ts";

export interface EntityIdentitySpec {
  readonly key: string;
  readonly shortcode: string | null;
  readonly basePath: string;
  readonly imageStorage: "gallery" | "cover" | "logo" | null;
}

/**
 * Canonical leaf registry of Cubby entity identities in declaration order.
 *
 * Kept dependency-free inside `@cubby/schemas` so shortcode schemas, Oxlint
 * rules, commit-message guards, and entity declarations share one source of
 * truth without an AST-scraping bootstrap stage. `pnpm generate` asserts exact
 * parity between this table and every loaded `*.entity.ts` declaration.
 */
export const ENTITY_IDENTITIES = [
  {
    key: "product",
    shortcode: "PRD-",
    basePath: "products",
    imageStorage: "gallery",
  },
  {
    key: "recipe",
    shortcode: "RCP-",
    basePath: "recipes",
    imageStorage: "gallery",
  },
  {
    key: "ingredient",
    shortcode: "ING-",
    basePath: "ingredients",
    imageStorage: null,
  },
  {
    key: "cookbook",
    shortcode: "CKB-",
    basePath: "cookbooks",
    imageStorage: "cover",
  },
  {
    key: "location",
    shortcode: "LOC-",
    basePath: "locations",
    imageStorage: "gallery",
  },
  {
    key: "inventory",
    shortcode: "INV-",
    basePath: "inventory",
    imageStorage: null,
  },
  {
    key: "meal",
    shortcode: "MEL-",
    basePath: "meals",
    imageStorage: "gallery",
  },
  {
    key: "ledgerParty",
    shortcode: "LPY-",
    basePath: "ledger-parties",
    imageStorage: null,
  },
  {
    key: "ledgerTransfer",
    shortcode: "LTR-",
    basePath: "ledger-transfers",
    imageStorage: null,
  },
  {
    key: "project",
    shortcode: "PRJ-",
    basePath: "projects",
    imageStorage: "gallery",
  },
  {
    key: "task",
    shortcode: "TSK-",
    basePath: "tasks",
    imageStorage: "gallery",
  },
  {
    key: "vendor",
    shortcode: "VEN-",
    basePath: "vendors",
    imageStorage: "logo",
  },
  {
    key: "purchase",
    shortcode: "PUR-",
    basePath: "purchases",
    imageStorage: "gallery",
  },
  {
    key: "financialAccount",
    shortcode: "FAC-",
    basePath: "financial-accounts",
    imageStorage: null,
  },
  {
    key: "financialTransaction",
    shortcode: "FTX-",
    basePath: "financial-transactions",
    imageStorage: null,
  },
  {
    key: "expense",
    shortcode: "EXP-",
    basePath: "finance/expenses",
    imageStorage: null,
  },
  { key: "usda-food", shortcode: null, basePath: "usda", imageStorage: null },
  { key: "image", shortcode: "IMG-", basePath: "images", imageStorage: null },
  {
    key: "planting",
    shortcode: "PLT-",
    basePath: "garden/plantings",
    imageStorage: null,
  },
  {
    key: "gardenEntry",
    shortcode: "GDE-",
    basePath: "garden/log",
    imageStorage: "gallery",
  },
  {
    key: "vendorAccount",
    shortcode: "VACCT-",
    basePath: "vendor-accounts",
    imageStorage: null,
  },
  {
    key: "productCategory",
    shortcode: "CAT-",
    basePath: "product-categories",
    imageStorage: null,
  },
  { key: "run", shortcode: "RUN-", basePath: "runs", imageStorage: null },
  { key: "device", shortcode: "DEV-", basePath: "devices", imageStorage: null },
  {
    key: "deviceInstall",
    shortcode: "DVI-",
    basePath: "device-installs",
    imageStorage: null,
  },
  {
    key: "plant",
    shortcode: "PLANT-",
    basePath: "garden/plants",
    imageStorage: "gallery",
  },
  {
    key: "spendingCategory",
    shortcode: "SPC-",
    basePath: "spending-categories",
    imageStorage: null,
  },
  { key: "email", shortcode: "EML-", basePath: "emails", imageStorage: null },
  {
    key: "imageJob",
    shortcode: "IPR-",
    basePath: "image-jobs",
    imageStorage: null,
  },
  {
    key: "sourceTransactionRecord",
    shortcode: "STR-",
    basePath: "source-transaction-records",
    imageStorage: null,
  },
  {
    key: "transactionImport",
    shortcode: "TIM-",
    basePath: "transaction-imports",
    imageStorage: null,
  },
  {
    key: "shipment",
    shortcode: "SHIP-",
    basePath: "shipments",
    imageStorage: null,
  },
  {
    key: "shopOrder",
    shortcode: "SHO-",
    basePath: "shop-orders",
    imageStorage: null,
  },
] as const satisfies readonly EntityIdentitySpec[];

export const ENTITY_KEYS = [
  "product",
  "recipe",
  "ingredient",
  "cookbook",
  "location",
  "inventory",
  "meal",
  "ledgerParty",
  "ledgerTransfer",
  "project",
  "task",
  "vendor",
  "purchase",
  "financialAccount",
  "financialTransaction",
  "expense",
  "usda-food",
  "image",
  "planting",
  "gardenEntry",
  "vendorAccount",
  "productCategory",
  "run",
  "device",
  "deviceInstall",
  "plant",
  "spendingCategory",
  "email",
  "imageJob",
  "sourceTransactionRecord",
  "transactionImport",
  "shipment",
  "shopOrder",
] as const;

export const SHORTCODE_PREFIX = {
  product: "PRD-",
  recipe: "RCP-",
  ingredient: "ING-",
  cookbook: "CKB-",
  location: "LOC-",
  inventory: "INV-",
  meal: "MEL-",
  ledgerParty: "LPY-",
  ledgerTransfer: "LTR-",
  project: "PRJ-",
  task: "TSK-",
  vendor: "VEN-",
  purchase: "PUR-",
  financialAccount: "FAC-",
  financialTransaction: "FTX-",
  expense: "EXP-",
  image: "IMG-",
  planting: "PLT-",
  gardenEntry: "GDE-",
  vendorAccount: "VACCT-",
  productCategory: "CAT-",
  run: "RUN-",
  device: "DEV-",
  deviceInstall: "DVI-",
  plant: "PLANT-",
  spendingCategory: "SPC-",
  email: "EML-",
  imageJob: "IPR-",
  sourceTransactionRecord: "STR-",
  transactionImport: "TIM-",
  shipment: "SHIP-",
  shopOrder: "SHO-",
} as const;

export const IMAGE_ASSOCIATION_STORAGE = {
  product: "gallery",
  recipe: "gallery",
  location: "gallery",
  meal: "gallery",
  project: "gallery",
  task: "gallery",
  purchase: "gallery",
  gardenEntry: "gallery",
  plant: "gallery",
  cookbook: "cover",
  vendor: "logo",
} as const;

export type ShortcodeType = RecordKey<typeof SHORTCODE_PREFIX>;
