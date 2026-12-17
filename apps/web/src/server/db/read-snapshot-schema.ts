import type { StoredFieldDecision } from "@cubby/schemas/derived-value";
import type { Entity } from "@cubby/schemas/entity";
import { expenseBeneficiaryResult } from "@cubby/schemas/expense-beneficiaries";
import type {
  IngredientId,
  LedgerPartyId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import {
  storedProductOwnership,
  storedInventoryOwnership,
} from "@cubby/schemas/inventory-ownership";
import { locationValuation } from "@cubby/schemas/location-fields";
import { productReadFacts } from "@cubby/schemas/product-read-fields";
import { projectRollupResult } from "@cubby/schemas/project-output-fields";
import type { RecipeRef } from "@cubby/schemas/recipe";
import { shipmentEventSummarySchema } from "@cubby/schemas/shipment-fields";
import { foodSummary } from "@cubby/schemas/usda-food";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  uuid,
  text,
  jsonb,
  doublePrecision,
  timestamp,
  foreignKey,
  type AnyPgColumnBuilder,
} from "drizzle-orm/pg-core";
import type { z } from "zod";

import { entityIdentity } from "./entity-identity-schema";

const decisionColumn = (name: string) =>
  jsonb(name).$type<StoredFieldDecision>();
const computedAtColumn = (name: string) => timestamp(name, { mode: "date" });

type SnapshotSortKind = "text" | "number";
type SnapshotSortBuilder<Sort extends SnapshotSortKind> = Sort extends "number"
  ? ReturnType<typeof doublePrecision>
  : ReturnType<typeof text>;

type SnapshotColumns<
  Name extends string,
  ValueCol extends AnyPgColumnBuilder,
  Sort extends SnapshotSortKind,
> = Record<Name, ValueCol> &
  Record<`${Name}Decision`, ReturnType<typeof decisionColumn>> &
  Record<`${Name}ComputedAt`, ReturnType<typeof computedAtColumn>> &
  Record<`${Name}Sort`, SnapshotSortBuilder<Sort>>;

function snapshotField<
  const Name extends string,
  ValueCol extends AnyPgColumnBuilder,
  const Sort extends SnapshotSortKind = "text",
>(
  name: Name,
  value: ValueCol,
  sort?: Sort,
): SnapshotColumns<Name, ValueCol, Sort> {
  // SAFETY: TypeScript cannot narrow computed template-literal keys into a mapped record.
  return {
    [name]: value,
    [`${name}Decision`]: decisionColumn(`${name}Decision`),
    [`${name}ComputedAt`]: computedAtColumn(`${name}ComputedAt`),
    [`${name}Sort`]:
      sort === "number" ? doublePrecision(`${name}Sort`) : text(`${name}Sort`),
  } as SnapshotColumns<Name, ValueCol, Sort>;
}

function readSnapshotTable<
  Name extends string,
  Columns extends Record<string, AnyPgColumnBuilder>,
>(
  tableName: Name,
  entity: Entity,
  columns: Columns,
  factsColumn?: keyof Columns & string,
) {
  return pgTable(
    tableName,
    {
      entityId: uuid("entityId").primaryKey(),
      kind: text("kind").$type<Entity>().notNull().default(entity),
      ...columns,
    },
    (table) => [
      foreignKey({
        name: `${tableName}_entityId_kind_Entity_id_kind_fk`,
        columns: [table.entityId, table.kind],
        foreignColumns: [entityIdentity.id, entityIdentity.kind],
      }).onDelete("cascade"),
      ...(factsColumn
        ? [
            index(`${tableName}_facts_gin_idx`).using(
              "gin",
              sql`(${sql.identifier(factsColumn)}->'facts') jsonb_path_ops`,
            ),
          ]
        : []),
    ],
  );
}

/** Disposable product read results with independently published, typed columns. */
export const productReadSnapshot = readSnapshotTable(
  "ProductReadSnapshot",
  "product",
  {
    ...snapshotField("price", doublePrecision("price"), "number"),
    ...snapshotField(
      "readFacts",
      jsonb("readFacts").$type<z.infer<typeof productReadFacts>>(),
    ),
    ...snapshotField(
      "food",
      jsonb("food").$type<z.infer<typeof foodSummary>>(),
    ),
    ...snapshotField(
      "ownership",
      jsonb("ownership").$type<z.infer<typeof storedProductOwnership>>(),
    ),
    // Materialized list rollups replacing per-row correlated list subqueries on GET /products.
    expenseTotalCents: bigint("expenseTotalCents", { mode: "bigint" }),
    expenseCount: integer("expenseCount").notNull().default(0),
    primaryGtin: text("primaryGtin"),
    locationName: text("locationName"),
    latestPurchaseDate: text("latestPurchaseDate"),
    quantityVarianceState: text("quantityVarianceState"),
    componentCount: integer("componentCount").notNull().default(0),
    listFactsComputedAt: timestamp("listFactsComputedAt", { mode: "date" }),
  },
);

/** Disposable inventory read results with independently published, typed columns. */
export const inventoryReadSnapshot = readSnapshotTable(
  "InventoryReadSnapshot",
  "inventory",
  {
    ...snapshotField("valuation", doublePrecision("valuation"), "number"),
    ...snapshotField(
      "ownership",
      jsonb("ownership").$type<z.infer<typeof storedInventoryOwnership>>(),
    ),
  },
);

/** Disposable location read results with independently published, typed columns. */
export const locationReadSnapshot = readSnapshotTable(
  "LocationReadSnapshot",
  "location",
  {
    ...snapshotField(
      "valuationRollup",
      jsonb("valuationRollup").$type<z.infer<typeof locationValuation>>(),
      "number",
    ),
  },
);

/** Disposable project read results with independently published, typed columns. */
export const projectReadSnapshot = readSnapshotTable(
  "ProjectReadSnapshot",
  "project",
  {
    ...snapshotField("completionYear", text("completionYear")),
    ...snapshotField(
      "rollups",
      jsonb("rollups").$type<z.infer<typeof projectRollupResult>>(),
    ),
  },
);

/** Disposable expense read results with independently published, typed columns. */
export const expenseReadSnapshot = readSnapshotTable(
  "ExpenseReadSnapshot",
  "expense",
  {
    ...snapshotField(
      "beneficiaryResult",
      jsonb("beneficiaryResult").$type<
        z.infer<typeof expenseBeneficiaryResult>
      >(),
    ),
  },
);

/**
 * Materialized scalar read rollups for each live Purchase: itemization state,
 * primary document presence, vendor/expense totals, reconciliation status,
 * latest observation/account proof, effective purchaser, capture blocker, and
 * source convergence flags. Replaces `candidate_purchases` lateral scans,
 * correlated Purchase list subqueries, and `observability/purchases.ts` full scans.
 */
export const purchaseReadSnapshot = pgTable(
  "PurchaseReadSnapshot",
  {
    purchaseId: uuid("purchaseId")
      .primaryKey()
      .$type<PurchaseId>()
      .references(() => entityIdentity.id, { onDelete: "cascade" }),
    hasPrimaryDocument: boolean("hasPrimaryDocument").notNull().default(false),
    listsItems: boolean("listsItems").notNull().default(false),
    itemizationExpectation: text("itemizationExpectation").notNull(),
    vendorAmountMinor: bigint("vendorAmountMinor", { mode: "bigint" })
      .notNull()
      .default(0n),
    pricedExpenseTotalCents: bigint("pricedExpenseTotalCents", {
      mode: "bigint",
    })
      .notNull()
      .default(0n),
    expenseCount: integer("expenseCount").notNull().default(0),
    unpricedExpenseCount: integer("unpricedExpenseCount").notNull().default(0),
    reconciliationStatus: text("reconciliationStatus").notNull(),
    reconciliationGapCents: bigint("reconciliationGapCents", {
      mode: "bigint",
    }),
    latestObservationId: uuid("latestObservationId"),
    latestObservationStatus: text("latestObservationStatus"),
    latestObservationAt: timestamp("latestObservationAt", { mode: "date" }),
    accountProofConfirmed: boolean("accountProofConfirmed")
      .notNull()
      .default(false),
    accountProofConflicting: boolean("accountProofConflicting")
      .notNull()
      .default(false),
    effectivePurchaserId: uuid("effectivePurchaserId").$type<LedgerPartyId>(),
    needsCaptureReason: text("needsCaptureReason"),
    hasEmail: boolean("hasEmail").notNull().default(false),
    hasShop: boolean("hasShop").notNull().default(false),
    shopOriginIndependent: boolean("shopOriginIndependent")
      .notNull()
      .default(false),
    hasBank: boolean("hasBank").notNull().default(false),
    hasShipment: boolean("hasShipment").notNull().default(false),
    hasFreight: boolean("hasFreight").notNull().default(false),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("PurchaseReadSnapshot_needs_capture_idx")
      .on(table.needsCaptureReason, table.purchaseId)
      .where(sql`${table.needsCaptureReason} IS NOT NULL`),
    index("PurchaseReadSnapshot_reconciliation_idx").on(
      table.reconciliationStatus,
      table.purchaseId,
    ),
  ],
);

/** Disposable shipment read results with independently published, typed columns. */
export const shipmentReadSnapshot = readSnapshotTable(
  "ShipmentReadSnapshot",
  "shipment",
  {
    ...snapshotField(
      "eventSummary",
      jsonb("eventSummary").$type<z.infer<typeof shipmentEventSummarySchema>>(),
    ),
  },
);

/**
 * Materialized recipe & product rollups for each live Ingredient.
 * Eliminates correlated `appearsInRecipes`/`ownRecipeCount`/`product` subqueries
 * on `GET /ingredients`.
 */
export const ingredientReadSnapshot = pgTable("IngredientReadSnapshot", {
  ingredientId: uuid("ingredientId")
    .primaryKey()
    .$type<IngredientId>()
    .references(() => entityIdentity.id, { onDelete: "cascade" }),
  appearsInRecipesCount: integer("appearsInRecipesCount").notNull().default(0),
  appearsInRecipesRefs: jsonb("appearsInRecipesRefs")
    .notNull()
    .default(sql`'[]'::jsonb`)
    .$type<RecipeRef[]>(),
  ownRecipeCount: integer("ownRecipeCount").notNull().default(0),
  liveProductCount: integer("liveProductCount").notNull().default(0),
  hasCompleteProduct: boolean("hasCompleteProduct").notNull().default(false),
  updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
});

/**
 * Materialized brand spend, purchase documentation, and mail-search rollups
 * for each live Vendor. Eliminates per-row correlated `brand_spend`/purchase
 * subplans on `GET /vendors`.
 */
export const vendorReadSnapshot = pgTable("VendorReadSnapshot", {
  vendorId: uuid("vendorId")
    .primaryKey()
    .$type<VendorId>()
    .references(() => entityIdentity.id, { onDelete: "cascade" }),
  brandSpendCents: bigint("brandSpendCents", { mode: "bigint" })
    .notNull()
    .default(0n),
  brandCategoryCount: integer("brandCategoryCount").notNull().default(0),
  purchasedBrandProductCount: integer("purchasedBrandProductCount")
    .notNull()
    .default(0),
  documentedPurchaseCount: integer("documentedPurchaseCount")
    .notNull()
    .default(0),
  missingItemizationCount: integer("missingItemizationCount")
    .notNull()
    .default(0),
  latestPurchaseDate: text("latestPurchaseDate"),
  updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
});
