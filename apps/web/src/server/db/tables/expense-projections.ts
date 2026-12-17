import type {
  CostType,
  ExpenseProductCategoryRemainder,
} from "@cubby/schemas/expense-fields";
import type {
  ExpenseId,
  LedgerPartyId,
  ProductCategoryId,
  ProjectId,
  PurchaseId,
  SpendingCategoryId,
} from "@cubby/schemas/identifiers";
import type { ContributionRole } from "@cubby/schemas/ledger-party";
import type { Trade } from "@cubby/schemas/project";
import type { SpendingCategoryAllocation } from "@cubby/schemas/spending-classification";
import {
  bigint,
  boolean,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { entityIdentity } from "~/server/db/entity-identity-schema";

/**
 * Materialized joint-allocation output per (Expense, principal/dimension tuple),
 * matching `expenseJointAllocationSql` penny-for-penny. Refreshed per affected
 * Purchase/Expense by `derived.drain` and inline single-edit writes; read via
 * `storedOrLive` so full-ledger scans never spill `principal_input`.
 */
export const expenseShare = pgTable(
  "ExpenseShare",
  {
    expenseId: uuid("expenseId")
      .notNull()
      .$type<ExpenseId>()
      .references(() => entityIdentity.id, { onDelete: "cascade" }),
    rowKey: text("rowKey").notNull(),
    purchaseId: uuid("purchaseId").$type<PurchaseId>(),
    principalExpenseId: uuid("principalExpenseId").$type<ExpenseId>(),
    projectId: uuid("projectId").$type<ProjectId>(),
    spendingCategoryId: uuid("spendingCategoryId").$type<SpendingCategoryId>(),
    productCategoryId: uuid("productCategoryId").$type<ProductCategoryId>(),
    productCategoryRemainder: text(
      "productCategoryRemainder",
    ).$type<ExpenseProductCategoryRemainder>(),
    trade: text("trade").$type<Trade>(),
    costType: text("costType").$type<CostType>().notNull(),
    basis: text("basis").$type<SpendingCategoryAllocation["basis"]>().notNull(),
    incomplete: boolean("incomplete").notNull().default(false),
    categoryIncomplete: boolean("categoryIncomplete").notNull().default(false),
    sourceCents: bigint("sourceCents", { mode: "bigint" }),
    attributedCents: bigint("attributedCents", { mode: "bigint" }),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.expenseId, table.rowKey] }),
    index("ExpenseShare_purchase_idx").on(table.purchaseId),
    index("ExpenseShare_project_expense_idx").on(
      table.projectId,
      table.expenseId,
    ),
    index("ExpenseShare_spending_category_expense_idx").on(
      table.spendingCategoryId,
      table.expenseId,
    ),
    index("ExpenseShare_product_category_expense_idx").on(
      table.productCategoryId,
      table.expenseId,
    ),
  ],
);

/**
 * Materialized household funder and beneficiary contribution shares per
 * `(expenseId, role, allocationKey)`. Whole-ledger readers consume `amountCents`
 * directly; project-scoped readers combine `weight` with `ExpenseShare` cents
 * so largest-remainder rounding stays penny-for-penny identical.
 */
export const expenseContribution = pgTable(
  "ExpenseContribution",
  {
    expenseId: uuid("expenseId")
      .notNull()
      .$type<ExpenseId>()
      .references(() => entityIdentity.id, { onDelete: "cascade" }),
    role: text("role").$type<ContributionRole>().notNull(),
    allocationKey: text("allocationKey").notNull(),
    purchaseId: uuid("purchaseId").$type<PurchaseId>(),
    projectId: uuid("projectId").$type<ProjectId>(),
    ledgerPartyId: uuid("ledgerPartyId").$type<LedgerPartyId>(),
    partyDeleted: boolean("partyDeleted").notNull().default(false),
    basis: text("basis").notNull(),
    weight: bigint("weight", { mode: "bigint" }).notNull(),
    amountCents: bigint("amountCents", { mode: "bigint" }).notNull(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.expenseId, table.role, table.allocationKey],
    }),
    index("ExpenseContribution_purchase_idx").on(table.purchaseId),
    index("ExpenseContribution_party_role_idx").on(
      table.ledgerPartyId,
      table.role,
      table.expenseId,
    ),
    index("ExpenseContribution_project_role_idx").on(
      table.projectId,
      table.role,
      table.expenseId,
    ),
  ],
);
