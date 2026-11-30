import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import { type ExpenseId, parseEntityId } from "@cubby/schemas/identifiers";
import { expenseCostSign } from "@cubby/schemas/project";
import type { ExpenseFilters } from "@cubby/schemas/project";
import { rawExpenseListItemOut } from "@cubby/schemas/work-raw-read";
import { nullableMinorToMoney } from "@cubby/shared";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { QueryBuilder } from "drizzle-orm/pg-core";

import { expenseRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.expense.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { quotedTable, related } from "~/server/db/helpers/related";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { relations } from "~/server/db/helpers/relations";
import {
  expense,
  project,
  productCategory,
  purchase,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import {
  expenseDerivedValueSql,
  expenseSelectionForWhere,
} from "~/server/domains/expense/repo/expense-derived-read";
import { expenseSearch } from "~/server/domains/expense/repo/search-read-expense";
import { disposalPurchaseIds } from "~/server/domains/product/repo/ownership";
import { projectScaffold } from "~/server/domains/project/repo/lookup";
import {
  vendorLogoKeySql,
  vendorLogoSummary,
} from "~/server/domains/vendor/repo/vendor-logo";
import {
  ListContext,
  type DerivedSqlArg,
  listFilterValues,
  type ListFilterValues,
  listPrepare,
} from "~/server/generic/list/repo/field-compiler";
import { hierarchyDescendantsSql } from "~/server/generic/list/repo/hierarchy";
import {
  declaredFilterPredicates,
  listScaffold,
  rowSetFilterKeys,
  rowSetIsGrouped,
} from "~/server/generic/list/repo/list";
import { resolveAllPresent } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  effectiveExpenseProjectSql,
  expenseInheritanceReadExtras,
} from "./expense-inheritance";
import {
  type ExpenseAllocationProjectScope,
  expenseJointAllocationSql,
  loadExpenseProjectAllocations,
} from "./expense-project-allocation";
import { loadExpenseSpendingAllocations } from "./expense-spending-allocation";
import {
  expenseRelationFields,
  expenseDerivedFields,
  expenseResolutionFields,
} from "./helpers";

export const resolveExpenseProjectAllocationScope = async (
  db: Database,
  filters: ExpenseFilters,
): Promise<ExpenseAllocationProjectScope | undefined> => {
  // Exclude and Match all select whole Expenses through the declared row set.
  // An any-of share scope would silently discard part of those selected rows.
  if (hasUnscopedAllocationFilters(filters)) return undefined;
  const codes = filters.projectId ? [filters.projectId].flat() : [];
  const ids = await resolveAllPresent(db, "project", codes);
  let selectedIds = ids;
  // The generated "Include sub-projects" toggle reads absent as on.
  if (ids.length > 0 && filters.includeSubProjects !== false) {
    selectedIds = (
      await getDb(db)
        .select({ id: project.id })
        .from(project)
        .where(
          sql`${project.id} IN ${hierarchyDescendantsSql(
            "project",
            ids.map((id) => parseEntityId("project", id)),
          )}`,
        )
    ).map((row) => row.id);
  }
  const projectIds = selectedIds.map((id) => parseEntityId("project", id));
  const categoryCodes = filters.spendingCategoryId
    ? [filters.spendingCategoryId].flat()
    : [];
  const selectedCategoryIds = (
    await resolveAllPresent(db, "spendingCategory", categoryCodes)
  ).map((id) => parseEntityId("spendingCategory", id));
  const categoryIds =
    selectedCategoryIds.length > 0 &&
    filters.includeSubSpendingCategories !== false
      ? (
          await getDb(db)
            .select({ id: spendingCategory.id })
            .from(spendingCategory)
            .where(
              sql`${spendingCategory.id} IN ${hierarchyDescendantsSql("spendingCategory", selectedCategoryIds)}`,
            )
        ).map((row) => row.id)
      : selectedCategoryIds;
  const productCategoryCodes = filters.productCategoryId
    ? [filters.productCategoryId].flat()
    : [];
  const selectedProductCategoryIds = (
    await resolveAllPresent(db, "productCategory", productCategoryCodes)
  ).map((id) => parseEntityId("productCategory", id));
  const productCategoryIds =
    selectedProductCategoryIds.length > 0 &&
    filters.includeSubProductCategories !== false
      ? (
          await getDb(db)
            .select({ id: productCategory.id })
            .from(productCategory)
            .where(
              sql`${productCategory.id} IN ${hierarchyDescendantsSql("productCategory", selectedProductCategoryIds)}`,
            )
        ).map((row) => row.id)
      : selectedProductCategoryIds;
  // Trade and cost type follow the same per-share split as category: an
  // adjustment matches through the shares it allocates to its principals.
  const trades = filters.trade ? [filters.trade].flat() : [];
  const costTypes = filters.costType ? [filters.costType].flat() : [];
  if (
    codes.length === 0 &&
    !filters.projectPresenceFilter &&
    categoryCodes.length === 0 &&
    !filters.spendingCategoryPresenceFilter &&
    productCategoryCodes.length === 0 &&
    !filters.productCategoryPresenceFilter &&
    !filters.productCategoryRemainder &&
    trades.length === 0 &&
    !filters.tradePresenceFilter &&
    costTypes.length === 0 &&
    !filters.costTypePresenceFilter
  )
    return undefined;
  return {
    // Requested codes that resolve to nothing match no project, though No
    // project may still match beside them.
    projectIds: codes.length > 0 ? projectIds : undefined,
    presence: filters.projectPresenceFilter,
    spendingCategoryIds: categoryCodes.length ? categoryIds : undefined,
    categoryPresence: filters.spendingCategoryPresenceFilter,
    productCategoryIds: productCategoryCodes.length
      ? productCategoryIds
      : undefined,
    productCategoryPresence: filters.productCategoryPresenceFilter,
    productCategoryRemainders: filters.productCategoryRemainder
      ? [filters.productCategoryRemainder].flat()
      : undefined,
    trades: trades.length ? trades : undefined,
    tradePresence: filters.tradePresenceFilter,
    costTypes: costTypes.length ? costTypes : undefined,
    costTypePresence: filters.costTypePresenceFilter,
  };
};

/** The SQL of every declared filter outside the allocation shares, by derived key. */
const rowDerived = {
  // The page binding owns the allocated identity. Its names-only sort SQL
  // must not aggregate the whole ledger merely to load a page's rows.
  spendingCategoryId: {
    sql: expenseDerivedValueSql("spendingCategoryNames", sql`${expense.id}`),
    projection: "binding",
  },
  projectId: related(project, (p) =>
    eq(p.id, effectiveExpenseProjectSql(quotedTable(expense))),
  ).value<string>((p) => p.name),
  costSign: sql`CASE WHEN ${expense.cost} < 0 THEN ${expenseCostSign.enum.negative}::text
    WHEN ${expense.cost} > 0 THEN ${expenseCostSign.enum.positive}::text END`,
  disposalPurchase: inArray(expense.purchaseId, disposalPurchaseIds()),
} satisfies DerivedSqlArg<"expense">;

const shareKeys = new Set(rowSetFilterKeys("expense", "allocationShares"));
const readsShare = (values: ListFilterValues, terminal: string) =>
  rowSetIsGrouped("expense", values, "allocationShares", terminal) ||
  rowSetFilterKeys("expense", "allocationShares", terminal).some(
    (key) => values[key] !== undefined,
  );

/**
 * The expenses the request's other row filters select, which bound the
 * allocation they are matched by. Quality and related-view conditions may
 * themselves depend on allocation evidence, so they never bound it.
 */
const allocationBound = (values: ListFilterValues): SQL | undefined => {
  const selected = and(
    ...declaredFilterPredicates(
      "expense",
      expense,
      Object.fromEntries(
        Object.entries(values).filter(([key]) => !shareKeys.has(key)),
      ),
      { derived: rowDerived, context: ListContext.empty },
    ),
  );
  return selected
    ? expenseSelectionForWhere(and(notDeleted(expense), selected)).select
    : undefined;
};

/**
 * The `allocationShares` row set: every share of the bounded expenses,
 * allocating only the dimensions the request filters or groups by.
 */
const allocationShares = listPrepare(async (_db, values) => ({
  bound: allocationBound(values),
  projects: readsShare(values, "project"),
  categories: readsShare(values, "spendingCategory"),
  productCategories:
    readsShare(values, "productCategory") ||
    readsShare(values, "productCategoryRemainder"),
  trades: readsShare(values, "trade"),
}));

// Allocation-backed sorts use one grouped lookup and retain the plain root
// FROM; the product and purchase sorts compile from their declared paths.
const qb = new QueryBuilder();

export const expenseScaffold = listScaffold("expense", expense, {
  readSchema: expenseRepositoryReadSchema,
  derived: rowDerived,
  rows: {
    allocationShares: allocationShares.rows(
      ({ bound, projects, categories, productCategories, trades }) =>
        sql`SELECT share."expenseId" AS "owner", share."projectId" AS "project",
          share."spendingCategoryId" AS "spendingCategory",
          share."productCategoryId" AS "productCategory",
          share."productCategoryRemainder" AS "productCategoryRemainder", share.trade AS "trade",
          share."costType" AS "costType"
        FROM (${expenseJointAllocationSql(
          bound === undefined ? undefined : { select: bound },
          undefined,
          {
            projects,
            categories,
            productCategories,
            trades: categories || trades,
            principals: false,
          },
        )}) share`,
    ),
  },
  scopes: { projectScope: () => projectScaffold },
  read: {
    search: expenseSearch,
    media: true,
    // Write receipts select these through `valueSql` against the bare
    // "Expense" table, so list reads and receipts share one owner per key.
    columns: {
      vendor: sql`(${qb
        .select({ name: vendor.name })
        .from(purchase)
        .innerJoin(
          vendor,
          and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)),
        )
        .where(
          and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
        )})`,
      orderId: sql`(${qb
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(
          and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
        )})`,
      vendorLogoKey: vendorLogoKeySql(
        sql`(${qb
          .select({ vendorId: purchase.vendorId })
          .from(purchase)
          .where(
            and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
          )})`,
      ),
    },
    bindings: (bind) => {
      const joined = bind.ids(({ db, ids }) =>
        loadExpenseJoinedRows(
          db,
          ids.map((id) => parseEntityId("expense", id)),
        ),
      );
      const spending = bind.ids(({ db, ids }) =>
        loadExpenseSpendingAllocations(
          db,
          ids.map((id) => parseEntityId("expense", id)),
        ),
      );
      const projects = bind.ids(async ({ db, ids }) => {
        const values = await loadExpenseProjectAllocations(
          db,
          ids.map((id) => parseEntityId("expense", id)),
        );
        const byExpense = new Map<ExpenseId, typeof values>();
        for (const value of values) {
          const group = byExpense.get(value.expenseId) ?? [];
          group.push(value);
          byExpense.set(value.expenseId, group);
        }
        return byExpense;
      });
      const allocations = bind.ids(async (page) => {
        const [rows, projectValues, spendingValues] = await Promise.all([
          joined.load(page),
          projects.load(page),
          spending.load(page),
        ]);
        return { rows, projects: projectValues, spending: spendingValues };
      });
      const rowOf = (
        rows: ReadonlyMap<ExpenseId, ExpenseJoinedRow>,
        id: ExpenseId,
      ) => {
        const row = rows.get(id);
        if (!row) throw new Error(`Expense relations were not loaded: ${id}`);
        return row;
      };
      return [
        allocations.fields(
          rawExpenseListItemOut.pick({
            projectId: true,
            projectName: true,
            productId: true,
            productName: true,
            purchaseId: true,
            vendorId: true,
            beneficiaries: true,
            funders: true,
            sourceClaims: true,
            spendingCategoryId: true,
            spendingCategoryName: true,
            projectAllocations: true,
            spendingCategoryAllocations: true,
          }),
          (row, loaded) => {
            const value = rowOf(loaded.rows, row.id);
            const attributions = value.attributions.map((attribution) => {
              if (!("ledgerParty" in attribution))
                throw new Error("Expense attribution relation was not loaded");
              return attribution;
            });
            return expenseRelationFields({
              ...value,
              attributions,
              projectAllocations: loaded.projects.get(row.id) ?? [],
              spendingCategoryAllocations: loaded.spending.get(row.id),
            });
          },
        ),
        bind
          .ids(async (page) => ({
            rows: await joined.load(page),
            spending: await spending.load(page),
          }))
          .fields(
            rawExpenseListItemOut.pick({
              trade: true,
              purchaseDate: true,
              purchaseDisplayLabel: true,
              orderUrl: true,
            }),
            (row, loaded) =>
              expenseDerivedFields({
                ...rowOf(loaded.rows, row.id),
                spendingCategoryAllocations: loaded.spending.get(row.id),
              }),
          ),
        allocations.fields(
          rawExpenseListItemOut.pick({ fieldResolutions: true }),
          (row, loaded) =>
            expenseResolutionFields({
              ...rowOf(loaded.rows, row.id),
              projectAllocations: loaded.projects.get(row.id) ?? [],
              spendingCategoryAllocations: loaded.spending.get(row.id),
            }),
        ),
        bind(rawExpenseListItemOut.pick({ vendorLogo: true }), (row) => ({
          vendorLogo: vendorLogoSummary(row),
        })),
      ];
    },
  },
});

/**
 * The allocation filters an analytics scope (`resolveExpenseProjectAllocationScope`)
 * expresses itself: any-of values ORed with their presence, all on one share.
 */
const scopedAllocationKeys = new Set([
  "projectId",
  "projectPresenceFilter",
  "includeSubProjects",
  "spendingCategoryId",
  "spendingCategoryPresenceFilter",
  "includeSubSpendingCategories",
  "productCategoryId",
  "productCategoryPresenceFilter",
  "includeSubProductCategories",
  "productCategoryRemainder",
  "trade",
  "tradePresenceFilter",
  "costType",
  "costTypePresenceFilter",
]);

// A related scope (the embedded project scope) selects whole expenses, as
// the list does, so it stays in an analytics where.
const filterShareKeys = [...shareKeys].filter(
  (key) => !Object.hasOwn(generatedEntityListFields.expense.scopes, key),
);

/**
 * The filters an analytics read selects expenses by. Its scope already
 * carries the allocation filters it expresses, which then leave the where so
 * the shares allocate once. A key it cannot express (Match all, Exclude)
 * keeps every allocation filter in the where, so the read selects the
 * expenses the list does.
 */
const hasUnscopedAllocationFilters = (filters: ExpenseFilters): boolean => {
  const values = listFilterValues.parse(filters);
  return filterShareKeys.some(
    (key) =>
      !scopedAllocationKeys.has(key) &&
      values[key] !== undefined &&
      !(key.endsWith("Match") && values[key] === "any"),
  );
};

export const analyticsFilters = (filters: ExpenseFilters): ExpenseFilters => {
  if (hasUnscopedAllocationFilters(filters)) return filters;
  const scoped: Partial<ExpenseFilters> = { ...filters };
  for (const key of filterShareKeys)
    if (Object.hasOwn(scoped, key)) Reflect.deleteProperty(scoped, key);
  return scoped;
};

// The relation-loaded rows the expense field helpers read, by id.
const loadExpenseJoinedRows = async (
  db: Database | DrizzleTransaction,
  ids: readonly ExpenseId[],
) => {
  const declared = relations.expense.withProject.with;
  const rows =
    ids.length === 0
      ? []
      : await unwrapDb(db).query.expense.findMany({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(table, inArray(expense.id, [...ids])),
          },
          extras: expenseInheritanceReadExtras(),
          with: {
            project: declared.project,
            product: declared.product,
            purchase: declared.purchase,
            attributions: declared.attributions,
            sourceClaims: declared.sourceClaims,
          },
        });
  return new Map(
    rows.map((row) => {
      if (row.purchase && !("vendor" in row.purchase))
        throw new Error("Expense vendor relation was not loaded");
      return [
        row.id,
        {
          ...row,
          cost: nullableMinorToMoney(row.cost),
          project: row.project ?? null,
          product: row.product ?? null,
          purchase: row.purchase ?? null,
        },
      ] as const;
    }),
  );
};
type ExpenseJoinedRow =
  Awaited<ReturnType<typeof loadExpenseJoinedRows>> extends Map<
    unknown,
    infer Row
  >
    ? Row
    : never;
