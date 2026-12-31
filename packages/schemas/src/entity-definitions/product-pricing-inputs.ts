import type { DerivedStoredInput } from "./definition/primitives";

/** From a kit to its parts, and on to the parts of a kit inside it. */
export const KIT_COMPONENTS = {
  table: "EntityLink",
  from: "fromEntityId",
  to: "toEntityId",
  where: { kind: "productComponent" },
  recursive: { maxDepth: 4 },
};
const CONTAINING_KIT = {
  table: "EntityLink",
  from: "toEntityId",
  to: "fromEntityId",
  where: { kind: "productComponent" },
};
const PRICE_COLUMNS = ["categoryId", "deletedAt"];
// Triggers report physical column names, so money is `costMinor`.
const EXPENSE_COLUMNS = [
  "costMinor",
  "purchaseId",
  "productQuantity",
  "productQuantityUnit",
  "lineKind",
  "future",
  "date",
  "deletedAt",
];
export const CATEGORY_COLUMNS = ["parentId", "feature", "deletedAt"];

/** Authoritative pricing reads, rooted at Product ids rather than rounded cache values. */
export const PRODUCT_PRICING_INPUTS: DerivedStoredInput[] = [
  // A cancelled receipt stops funding the product and each kit component.
  ...[[], [KIT_COMPONENTS]].map((suffix) => ({
    table: "Purchase",
    match: { id: "id" },
    // The order's date picks which recorded price weighs each kit part,
    // and its vendorId decides whether a receipt collapses with a saved Price.
    columns: ["lifecycleDisposition", "date", "vendorId", "deletedAt"],
    path: [
      { table: "Expense", from: "purchaseId", to: "productId" },
      ...suffix,
    ],
  })),
  { table: "Product", match: { id: "id" }, columns: PRICE_COLUMNS },
  { table: "Expense", match: { productId: "id" }, columns: EXPENSE_COLUMNS },
  // A saved Price stands in for a product nothing was paid for.
  { table: "Price", match: { productId: "id" } },
  // One part's recorded price reweighs every part of each kit it is in.
  {
    table: "Price",
    match: { productId: "id" },
    path: [CONTAINING_KIT, KIT_COMPONENTS],
  },
  // A deleted or restored part changes what its siblings are weighed against.
  {
    table: "Product",
    match: { id: "id" },
    columns: ["deletedAt"],
    path: [CONTAINING_KIT, KIT_COMPONENTS],
  },
  {
    table: "EntityLink",
    match: { fromEntityId: "id" },
    where: { kind: "productComponent" },
  },
  {
    table: "EntityLink",
    match: { toEntityId: "id" },
    where: { kind: "productComponent" },
  },
  {
    table: "ProductCategory",
    match: { id: "id" },
    columns: CATEGORY_COLUMNS,
    path: [{ table: "Product", from: "categoryId", to: "id" }],
  },
  // A changed kit line changes every sibling's share even when the kit's
  // published price is unchanged. Old/new fromEntityId marks both kits.
  {
    table: "EntityLink",
    match: { fromEntityId: "id" },
    where: { kind: "productComponent" },
    path: [KIT_COMPONENTS],
  },
  {
    table: "Expense",
    match: { productId: "id" },
    columns: EXPENSE_COLUMNS,
    path: [KIT_COMPONENTS],
  },
  {
    table: "Product",
    match: { id: "id" },
    columns: PRICE_COLUMNS,
    path: [KIT_COMPONENTS],
  },
  {
    table: "ProductCategory",
    match: { id: "id" },
    columns: CATEGORY_COLUMNS,
    path: [{ table: "Product", from: "categoryId", to: "id" }, KIT_COMPONENTS],
  },
];

/** Map the same raw pricing dependencies from Product ids to a consuming entity. */
export const productPricingInputsFor = (
  path: NonNullable<DerivedStoredInput["path"]>,
): DerivedStoredInput[] =>
  PRODUCT_PRICING_INPUTS.map((input) => ({
    ...input,
    path: [...(input.path ?? []), ...path],
  }));
