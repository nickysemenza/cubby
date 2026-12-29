import type { CostType } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  isPurchaseAdjustmentExpense,
  type ExpenseLineKind,
  resolveExpenseLineKind,
} from "@cubby/schemas/expense-line-kind";
import { fieldResolutionSchema } from "@cubby/schemas/field-resolution";
import type {
  FieldResolution,
  FieldResolutions,
} from "@cubby/schemas/field-resolution";
import type {
  OutingId,
  ProductId,
  ProjectId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import type { Trade } from "@cubby/schemas/project";
import { getTableName, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { isStandaloneExpenseDiscard } from "~/domains/expense/server/policy/expense-discard";
import {
  effectiveExpenseSpendingCategorySql,
  fallbackExpenseSpendingCategorySql,
  expenseSpendingCategoryResolutionSql,
} from "~/domains/expense/server/repo/expense-category-resolution";
import { categoryFeatureSql } from "~/domains/product-category/server/repo/category-feature";
import { assertClassificationPolicies } from "~/domains/spending-category/server/repo/classification-field-policy";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  chainRung,
  chainSourceLabelSql,
  chainValueSql,
} from "~/server/db/computed/declared-chain";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { requestedRows } from "~/server/db/helpers/requested";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { createAppError } from "~/server/errors/app-error";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

const noSource = sqlEnumConstant(
  fieldResolutionSchema.shape.mode,
  fieldResolutionSchema.shape.mode.enum.none,
);
const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);

/** A project's effective default trade (`resolution.inherit`). */
const effectiveProjectTradeSql = (projectId: SQL) =>
  effectiveFieldSql("project", "defaultTrade", { id: projectId });

const column = (alias: string, name: string) => sql.raw(`${alias}."${name}"`);

/**
 * The project an Expense belongs to after applying the ledger inheritance
 * contract. Non-principal purchase adjustments are allocated separately and
 * therefore never expose a scalar project. Missing explicit/default project
 * references short-circuit before reading Project. Uncorrelated live-id sets
 * avoid scanning that table once per principal Expense.
 */
export const effectiveExpenseProjectSql = (
  alias = '"Expense"',
  // A caller comparing against one Project can skip food classification unless
  // that Project is the household fallback. Omitting this guard preserves the
  // canonical scalar expression for all other readers.
  householdTarget: SQL = sql`TRUE`,
): SQL<ProjectId | null> => {
  const lineKind = column(alias, "lineKind");
  const storedProjectId = column(alias, "projectId");
  const purchaseId = column(alias, "purchaseId");
  const productId = column(alias, "productId");

  return sql<ProjectId | null>`CASE
    WHEN ${lineKind} <> ${principalLine} THEN NULL
    ELSE ${chainValueSql("expense", "projectId", {
      override: {
        value: sql`CASE WHEN ${storedProjectId} IS NOT NULL THEN (
        SELECT ${storedProjectId}
        WHERE ${storedProjectId} IN (SELECT id FROM "Project" WHERE ${notDeleted("Project")})
      ) END`,
      },
      purchase: {
        value: sql`(SELECT CASE WHEN inherited_purchase."defaultProjectId" IS NOT NULL THEN (
         SELECT inherited_purchase."defaultProjectId"
         WHERE inherited_purchase."defaultProjectId" IN (SELECT id FROM "Project" WHERE ${notDeleted("Project")})
       ) END
       FROM "Purchase" inherited_purchase
       WHERE inherited_purchase."id" = ${purchaseId}
         AND ${notDeleted("inherited_purchase")})`,
      },
      householdFood: {
        value: householdFoodProjectSql(productId, householdTarget),
      },
    })}
  END`;
};

/**
 * The outing an Expense belongs to after applying Purchase inheritance.
 * Principal and unclassified lines inherit live `Purchase.defaultOutingId` when
 * no explicit `Expense.outingId` override is recorded. Non-principal purchase
 * adjustments keep only an explicit override so unattributed fees/shipping/tax
 * continue allocating proportionally across the purchase's principal lines.
 */
export const effectiveExpenseOutingSql = (
  alias = '"Expense"',
): SQL<OutingId | null> => {
  const lineKind = column(alias, "lineKind");
  const storedOutingId = column(alias, "outingId");
  const purchaseId = column(alias, "purchaseId");
  const unclassifiedLine = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.unclassified,
  );
  const liveExplicit = sql`CASE WHEN ${storedOutingId} IS NOT NULL THEN (
    SELECT ${storedOutingId}
    WHERE ${storedOutingId} IN (SELECT id FROM "Outing" WHERE ${notDeleted("Outing")})
  ) END`;

  return sql<OutingId | null>`CASE
    WHEN ${lineKind} NOT IN (${principalLine}, ${unclassifiedLine}) THEN ${liveExplicit}
    ELSE ${chainValueSql("expense", "outingId", {
      override: { value: liveExplicit },
      purchase: {
        value: sql`(SELECT CASE WHEN inherited_purchase."defaultOutingId" IS NOT NULL THEN (
          SELECT inherited_purchase."defaultOutingId"
          WHERE inherited_purchase."defaultOutingId" IN (SELECT id FROM "Outing" WHERE ${notDeleted("Outing")})
        ) END
        FROM "Purchase" inherited_purchase
        WHERE inherited_purchase."id" = ${purchaseId}
          AND ${notDeleted("inherited_purchase")})`,
      },
    })}
  END`;
};

/** The household Project a food line falls back to after explicit and
 * Purchase defaults. */
const householdFoodProjectSql = (
  productId: SQL,
  householdTarget: SQL = sql`TRUE`,
): SQL<ProjectId | null> => sql<ProjectId | null>`CASE WHEN ${householdTarget} AND EXISTS (
        SELECT 1 FROM "Product" food_product
        WHERE food_product."id" = ${productId}
          AND ${notDeleted("food_product")}
          AND ${categoryFeatureSql(column("food_product", "categoryId"), "food")}
      ) THEN (
        SELECT household_project."id"
        FROM "Project" household_project
        WHERE household_project."shortcode" = 'PRJ-HSHD'
          AND ${notDeleted("household_project")}
        LIMIT 1
      ) END`;

/** A principal line's trade: its own, then its Purchase default, then its
 * effective Project's inherited default. */
const principalTradeSql = (
  storedTrade: SQL,
  purchaseTrade: SQL,
  projectId: SQL,
): SQL<Trade | null> =>
  sql<Trade | null>`COALESCE(${storedTrade}, ${purchaseTrade}, ${effectiveProjectTradeSql(projectId)})`;

/**
 * {@link effectiveExpenseProjectSql} and {@link effectiveExpenseTradeSql} for
 * a relation of principal lines already LEFT JOINed to their live Purchase:
 * the same precedence, read through hash joins instead of per-line lookups.
 * `joins` must follow the Purchase join.
 */
export const principalExpenseInheritanceSql = (
  alias: string,
  purchaseAlias: string,
) => {
  const projectId = sql<ProjectId | null>`${chainValueSql(
    "expense",
    "projectId",
    {
      override: { value: sql`inherited_explicit_project."id"` },
      purchase: { value: sql`inherited_purchase_project."id"` },
      householdFood: {
        value: householdFoodProjectSql(column(alias, "productId")),
      },
    },
  )}`;
  return {
    joins: sql`LEFT JOIN "Project" inherited_explicit_project
      ON inherited_explicit_project."id" = ${column(alias, "projectId")}
        AND ${notDeleted("inherited_explicit_project")}
    LEFT JOIN "Project" inherited_purchase_project
      ON inherited_purchase_project."id" = ${column(purchaseAlias, "defaultProjectId")}
        AND ${notDeleted("inherited_purchase_project")}`,
    projectId,
    trade: principalTradeSql(
      column(alias, "trade"),
      column(purchaseAlias, "defaultTrade"),
      projectId,
    ),
  };
};

/** Effective trade for a principal Expense, including its effective Project ancestry. */
export const effectiveExpenseTradeSql = (
  alias = '"Expense"',
): SQL<Trade | null> => {
  const lineKind = column(alias, "lineKind");
  const storedTrade = column(alias, "trade");
  const purchaseId = column(alias, "purchaseId");

  return sql<Trade | null>`CASE
    WHEN ${lineKind} = ${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.unclassified)} THEN NULL
    WHEN ${lineKind} <> ${principalLine} THEN ${storedTrade}
    ELSE ${principalTradeSql(
      storedTrade,
      sql`(SELECT inherited_purchase."defaultTrade"
       FROM "Purchase" inherited_purchase
       WHERE inherited_purchase."id" = ${purchaseId}
         AND ${notDeleted("inherited_purchase")})`,
      effectiveExpenseProjectSql(alias),
    )}
  END`;
};

/** Scalar extras used by relational Expense reads. */
const expenseInheritanceReadProjection = (alias: string) => {
  const spendingCategoryId = effectiveExpenseSpendingCategorySql(alias);
  const fallbackSpendingCategoryId = fallbackExpenseSpendingCategorySql(alias);
  const projectId = effectiveExpenseProjectSql(alias);
  const outingId = effectiveExpenseOutingSql(alias);
  const lineKind = column(alias, "lineKind");
  const purchaseId = column(alias, "purchaseId");
  const productId = column(alias, "productId");
  const unclassifiedLine = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.unclassified,
  );
  const purchaseOutingId = sql<OutingId | null>`(SELECT purchase_outing."id" FROM "Purchase" inherited_purchase
       JOIN "Outing" purchase_outing
         ON purchase_outing."id" = inherited_purchase."defaultOutingId"
        AND ${notDeleted("purchase_outing")}
       WHERE inherited_purchase."id" = ${purchaseId}
         AND ${notDeleted("inherited_purchase")})`;
  const fallbackOutingId = sql<OutingId | null>`CASE
    WHEN ${lineKind} NOT IN (${principalLine}, ${unclassifiedLine}) THEN NULL
    ELSE ${purchaseOutingId}
  END`;
  const outingSource = sql<string>`CASE
    WHEN ${column(alias, "outingId")} IS NOT NULL THEN ${chainRung("expense", "outingId", "override").label}
    WHEN ${lineKind} NOT IN (${principalLine}, ${unclassifiedLine}) THEN ${noSource}
    WHEN ${purchaseOutingId} IS NOT NULL THEN ${chainRung("expense", "outingId", "purchase").label}
    ELSE ${noSource}
  END`;
  const purchaseProjectId = sql`(SELECT purchase_project."id" FROM "Purchase" inherited_purchase
       JOIN "Project" purchase_project
         ON purchase_project."id" = inherited_purchase."defaultProjectId"
        AND ${notDeleted("purchase_project")}
       WHERE inherited_purchase."id" = ${purchaseId}
         AND ${notDeleted("inherited_purchase")})`;
  const fallbackProjectId = sql<ProjectId | null>`CASE
    WHEN ${lineKind} <> ${principalLine} THEN NULL
    ELSE ${chainValueSql(
      "expense",
      "projectId",
      {
        override: { value: column(alias, "projectId") },
        purchase: { value: purchaseProjectId },
        householdFood: { value: householdFoodProjectSql(productId) },
      },
      { skip: ["override"] },
    )} END`;
  const fallbackTrade = sql<Trade | null>`CASE
    WHEN ${lineKind} <> ${principalLine} THEN NULL
    ELSE COALESCE(
      (SELECT inherited_purchase."defaultTrade" FROM "Purchase" inherited_purchase
       WHERE inherited_purchase."id" = ${purchaseId}
         AND ${notDeleted("inherited_purchase")}),
      ${effectiveProjectTradeSql(projectId)}
    ) END`;
  const projectSource = sql<string>`CASE
    WHEN ${lineKind} = ${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.unclassified)} THEN ${sqlEnumConstant(fieldResolutionSchema.shape.mode, fieldResolutionSchema.shape.mode.enum.none)}
    WHEN ${lineKind} <> ${principalLine} THEN 'purchase allocation'
    ELSE ${chainSourceLabelSql(
      "expense",
      "projectId",
      {
        // The stored override names its source even when its Project is gone.
        override: { value: column(alias, "projectId") },
        purchase: { value: purchaseProjectId },
        // Reached only after both rungs above declined.
        householdFood: { value: projectId },
      },
      noSource,
    )}
  END`;
  const tradeSource = sql<string>`CASE
    WHEN ${column(alias, "trade")} IS NOT NULL THEN 'expense override'
    WHEN ${lineKind} <> ${principalLine} THEN ${noSource}
    WHEN EXISTS (
      SELECT 1 FROM "Purchase" inherited_purchase
      WHERE inherited_purchase."id" = ${purchaseId}
        AND ${notDeleted("inherited_purchase")}
        AND inherited_purchase."defaultTrade" IS NOT NULL
    ) THEN 'purchase default'
    WHEN ${effectiveExpenseTradeSql(alias)} IS NOT NULL THEN 'project default'
    ELSE ${noSource}
  END`;
  return {
    spendingCategoryResolution: expenseSpendingCategoryResolutionSql(alias).as(
      "spendingCategoryResolution",
    ),
    spendingCategoryShortcode: sql<
      string | null
    >`(SELECT c."shortcode" FROM "SpendingCategory" c WHERE c."id" = ${spendingCategoryId} AND ${notDeleted("c")})`.as(
      "spendingCategoryShortcode",
    ),
    spendingCategoryName: sql<
      string | null
    >`(SELECT c.name FROM "SpendingCategory" c WHERE c.id = ${spendingCategoryId} AND ${notDeleted("c")})`.as(
      "spendingCategoryName",
    ),
    storedSpendingCategoryShortcode: sql<
      string | null
    >`(SELECT c.shortcode FROM "SpendingCategory" c WHERE c.id = ${column(alias, "spendingCategoryId")} AND ${notDeleted("c")})`.as(
      "storedSpendingCategoryShortcode",
    ),
    fallbackSpendingCategoryShortcode: sql<
      string | null
    >`(SELECT c.shortcode FROM "SpendingCategory" c WHERE c.id = ${fallbackSpendingCategoryId} AND ${notDeleted("c")})`.as(
      "fallbackSpendingCategoryShortcode",
    ),
    effectiveProjectId: projectId.as("effectiveProjectId"),
    effectiveProjectShortcode: sql<
      string | null
    >`(SELECT p."shortcode" FROM "Project" p WHERE p."id" = ${projectId} AND ${notDeleted("p")})`.as(
      "effectiveProjectShortcode",
    ),
    effectiveProjectName: sql<
      string | null
    >`(SELECT p."name" FROM "Project" p WHERE p."id" = ${projectId} AND ${notDeleted("p")})`.as(
      "effectiveProjectName",
    ),
    effectiveOutingId: outingId.as("effectiveOutingId"),
    effectiveOutingShortcode: sql<
      string | null
    >`(SELECT o."shortcode" FROM "Outing" o WHERE o."id" = ${outingId} AND ${notDeleted("o")})`.as(
      "effectiveOutingShortcode",
    ),
    effectiveOutingName: sql<
      string | null
    >`(SELECT o."name" FROM "Outing" o WHERE o."id" = ${outingId} AND ${notDeleted("o")})`.as(
      "effectiveOutingName",
    ),
    fallbackOutingShortcode: sql<
      string | null
    >`(SELECT o."shortcode" FROM "Outing" o WHERE o."id" = ${fallbackOutingId} AND ${notDeleted("o")})`.as(
      "fallbackOutingShortcode",
    ),
    outingResolutionSource: outingSource.as("outingResolutionSource"),
    effectiveTrade: effectiveExpenseTradeSql(alias).as("effectiveTrade"),
    fallbackProjectShortcode: sql<
      string | null
    >`(SELECT p."shortcode" FROM "Project" p WHERE p."id" = ${fallbackProjectId} AND ${notDeleted("p")})`.as(
      "fallbackProjectShortcode",
    ),
    fallbackTrade: fallbackTrade.as("fallbackTrade"),
    projectResolutionSource: projectSource.as("projectResolutionSource"),
    tradeResolutionSource: tradeSource.as("tradeResolutionSource"),
  };
};

/** Scalar extras bind to the current relational row, including nested reads. */
export const expenseInheritanceReadExtras = () => ({
  spendingCategoryResolution: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .spendingCategoryResolution,
  spendingCategoryShortcode: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .spendingCategoryShortcode,
  spendingCategoryName: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table)).spendingCategoryName,
  storedSpendingCategoryShortcode: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .storedSpendingCategoryShortcode,
  fallbackSpendingCategoryShortcode: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .fallbackSpendingCategoryShortcode,
  effectiveProjectId: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table)).effectiveProjectId,
  effectiveProjectShortcode: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .effectiveProjectShortcode,
  effectiveProjectName: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table)).effectiveProjectName,
  effectiveOutingId: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table)).effectiveOutingId,
  effectiveOutingShortcode: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .effectiveOutingShortcode,
  effectiveOutingName: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table)).effectiveOutingName,
  fallbackOutingShortcode: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .fallbackOutingShortcode,
  outingResolutionSource: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .outingResolutionSource,
  effectiveTrade: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table)).effectiveTrade,
  fallbackProjectShortcode: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .fallbackProjectShortcode,
  fallbackTrade: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table)).fallbackTrade,
  projectResolutionSource: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table))
      .projectResolutionSource,
  tradeResolutionSource: (table: PgTable) =>
    expenseInheritanceReadProjection(getTableName(table)).tradeResolutionSource,
});

export type ExpenseInheritanceTuple = {
  lineKind: ExpenseLineKind;
  cost: number | bigint | null;
  future: boolean;
  projectId: ProjectId | null;
  productId: ProductId | null;
  productQuantity: number | null;
  purchaseId: PurchaseId | null;
  trade: Trade | null;
};

export type ResolvedExpenseInheritance = {
  effectiveProjectId: ProjectId | null;
  effectiveTrade: Trade | null;
};

export type ExpenseFieldDraft = {
  name?: string | null;
  lineKind?: ExpenseLineKind | "auto";
  cost?: number | null;
  future?: boolean;
  projectId?: string | null;
  outingId?: string | null;
  productId?: string | null;
  productQuantity?: number | null;
  purchaseId?: string | null;
  trade?: Trade | null;
  costType?: CostType | null;
};

type DraftResolutionRow = {
  effectiveProjectShortcode: string | null;
  effectiveProjectName: string | null;
  effectiveOutingShortcode: string | null;
  effectiveOutingName: string | null;
  fallbackOutingShortcode: string | null;
  purchaseName: string | null;
  fallbackProjectShortcode: string | null;
  effectiveTrade: Trade | null;
  fallbackTrade: Trade | null;
  purchaseDefaultProjectShortcode: string | null;
  purchaseDefaultOutingShortcode: string | null;
  purchaseDefaultTrade: Trade | null;
  foodDefaulted: boolean;
};

const draftProjectResolution = (
  draft: ExpenseFieldDraft,
  row: DraftResolutionRow,
  lineKind: ExpenseLineKind,
  hasExplicitProject: boolean,
): FieldResolution => {
  const purchaseRef = draft.purchaseId
    ? {
        entityKind: "purchase" as const,
        entityId: draft.purchaseId,
        name: row.purchaseName,
      }
    : null;
  const projectRef = row.effectiveProjectShortcode
    ? {
        entityKind: "project" as const,
        entityId: row.effectiveProjectShortcode,
        name: row.effectiveProjectName,
      }
    : null;
  const purchaseDefault = chainRung("expense", "projectId", "purchase");
  let mode: FieldResolution["mode"] = "inherit";
  let source = "none";
  if (lineKind === "unclassified") {
    mode = "none";
  } else if (isPurchaseAdjustmentExpense({ lineKind })) {
    mode = "allocated";
    source = "purchase allocation";
  } else if (hasExplicitProject) {
    mode = "explicit";
    source = chainRung("expense", "projectId", "override").label;
  } else if (row.effectiveProjectShortcode) {
    source = row.purchaseDefaultProjectShortcode
      ? purchaseDefault.label
      : row.foodDefaulted
        ? chainRung("expense", "projectId", "householdFood").label
        : "none";
  }
  return {
    mode,
    storedValue: draft.projectId ?? null,
    value: row.effectiveProjectShortcode,
    fallbackValue: row.fallbackProjectShortcode,
    source,
    sourceEntity: source === purchaseDefault.label ? purchaseRef : projectRef,
    matchesFallback:
      row.effectiveProjectShortcode === row.fallbackProjectShortcode,
    canReset: hasExplicitProject,
  };
};

const draftTradeResolution = (
  draft: ExpenseFieldDraft,
  row: DraftResolutionRow,
  trade: Trade | null,
  lineKind: ExpenseLineKind,
): FieldResolution => {
  if (lineKind === "unclassified") {
    return {
      mode: "none",
      storedValue: null,
      value: null,
      fallbackValue: null,
      source: "none",
      sourceEntity: null,
      matchesFallback: true,
      canReset: false,
    };
  }
  const purchaseRef = draft.purchaseId
    ? {
        entityKind: "purchase" as const,
        entityId: draft.purchaseId,
        name: row.purchaseName,
      }
    : null;
  const projectRef = row.effectiveProjectShortcode
    ? {
        entityKind: "project" as const,
        entityId: row.effectiveProjectShortcode,
        name: row.effectiveProjectName,
      }
    : null;
  const source = trade
    ? "expense override"
    : row.purchaseDefaultTrade
      ? "purchase default"
      : row.effectiveTrade
        ? "project default"
        : "none";
  const standaloneDiscard = isStandaloneExpenseDiscard({ ...draft, lineKind });
  return {
    mode: trade
      ? "explicit"
      : standaloneDiscard && row.effectiveTrade === null
        ? "none"
        : "inherit",
    storedValue: trade,
    value: row.effectiveTrade,
    fallbackValue: row.fallbackTrade,
    source,
    sourceEntity:
      source === "purchase default"
        ? purchaseRef
        : source === "project default"
          ? projectRef
          : null,
    matchesFallback: row.effectiveTrade === row.fallbackTrade,
    canReset:
      trade !== null &&
      (lineKind !== "principal" ||
        row.fallbackTrade !== null ||
        standaloneDiscard),
  };
};

/** An adjustment with no trade of its own follows its principals' shares for
 * trade and cost type, so a draft cannot name either value for it. Its own
 * stored value stays the editing baseline. */
const draftAllocatedShare = (storedValue: string | null): FieldResolution => ({
  mode: "allocated",
  storedValue,
  value: null,
  fallbackValue: null,
  source: "Follows items",
  sourceEntity: null,
  matchesFallback: true,
  canReset: false,
});

/** Resolve preview/editor provenance without materializing inherited values. */
export async function resolveDraftExpenseFields(
  db: Database | DrizzleTransaction,
  draft: ExpenseFieldDraft,
): Promise<FieldResolutions> {
  const projectId = draft.projectId
    ? await resolveLiveShortcode(db, draft.projectId, "project")
    : null;
  const outingId = draft.outingId
    ? await resolveLiveShortcode(db, draft.outingId, "outing")
    : null;
  const productId = draft.productId
    ? await resolveLiveShortcode(db, draft.productId, "product")
    : null;
  const purchaseId = draft.purchaseId
    ? await resolveLiveShortcode(db, draft.purchaseId, "purchase")
    : null;
  const lineKind = resolveExpenseLineKind(draft);
  const trade = draft.trade ?? null;

  let row: DraftResolutionRow | undefined;
  if (
    !draft.projectId &&
    !draft.outingId &&
    !draft.productId &&
    !draft.purchaseId
  ) {
    // No ancestry can supply a fallback or the food classification default.
    row = {
      effectiveProjectShortcode: null,
      effectiveProjectName: null,
      effectiveOutingShortcode: null,
      effectiveOutingName: null,
      fallbackOutingShortcode: null,
      purchaseName: null,
      fallbackProjectShortcode: null,
      effectiveTrade: lineKind === "unclassified" ? null : trade,
      fallbackTrade: null,
      purchaseDefaultProjectShortcode: null,
      purchaseDefaultOutingShortcode: null,
      purchaseDefaultTrade: null,
      foodDefaulted: false,
    };
  } else {
    const result = await unwrapDb(db).execute<DraftResolutionRow>(sql`
    WITH candidate AS (
      SELECT ${lineKind}::text AS "lineKind", ${projectId}::uuid AS "projectId",
        ${outingId}::uuid AS "outingId",
        ${productId}::uuid AS "productId", ${purchaseId}::uuid AS "purchaseId",
        ${trade}::text AS "trade"
    ), project_fallback_candidate AS (
      SELECT "lineKind", NULL::uuid AS "projectId", NULL::uuid AS "outingId",
        "productId", "purchaseId", NULL::text AS "trade"
      FROM candidate
    ), trade_fallback_candidate AS (
      SELECT "lineKind", "projectId", "outingId", "productId", "purchaseId",
        NULL::text AS "trade"
      FROM candidate
    ), resolved AS (
      SELECT
        ${effectiveExpenseProjectSql("candidate")} AS effective_project_id,
        ${effectiveExpenseOutingSql("candidate")} AS effective_outing_id,
        ${effectiveExpenseTradeSql("candidate")} AS effective_trade,
        ${effectiveExpenseProjectSql("project_fallback_candidate")} AS fallback_project_id,
        ${effectiveExpenseOutingSql("project_fallback_candidate")} AS fallback_outing_id,
        ${effectiveExpenseTradeSql("trade_fallback_candidate")} AS fallback_trade
      FROM candidate
      CROSS JOIN project_fallback_candidate
      CROSS JOIN trade_fallback_candidate
    )
    SELECT
      effective_project."shortcode" AS "effectiveProjectShortcode",
      effective_project."name" AS "effectiveProjectName",
      effective_outing."shortcode" AS "effectiveOutingShortcode",
      effective_outing."name" AS "effectiveOutingName",
      fallback_outing."shortcode" AS "fallbackOutingShortcode",
      coalesce(live_purchase."displayLabel", live_purchase."orderId") AS "purchaseName",
      fallback_project."shortcode" AS "fallbackProjectShortcode",
      resolved.effective_trade AS "effectiveTrade",
      resolved.fallback_trade AS "fallbackTrade",
      purchase_project."shortcode" AS "purchaseDefaultProjectShortcode",
      purchase_outing."shortcode" AS "purchaseDefaultOutingShortcode",
      live_purchase."defaultTrade" AS "purchaseDefaultTrade",
      coalesce(${categoryFeatureSql(column("live_product", "categoryId"), "food")}
        AND purchase_project."id" IS NULL, false) AS "foodDefaulted"
    FROM resolved
    LEFT JOIN "Project" effective_project
      ON effective_project."id" = resolved.effective_project_id
     AND ${notDeleted("effective_project")}
    LEFT JOIN "Project" fallback_project
      ON fallback_project."id" = resolved.fallback_project_id
     AND ${notDeleted("fallback_project")}
    LEFT JOIN "Outing" effective_outing
      ON effective_outing."id" = resolved.effective_outing_id
     AND ${notDeleted("effective_outing")}
    LEFT JOIN "Outing" fallback_outing
      ON fallback_outing."id" = resolved.fallback_outing_id
     AND ${notDeleted("fallback_outing")}
    LEFT JOIN "Purchase" live_purchase
      ON live_purchase."id" = ${purchaseId}::uuid
     AND ${notDeleted("live_purchase")}
    LEFT JOIN "Project" purchase_project
      ON purchase_project."id" = live_purchase."defaultProjectId"
     AND ${notDeleted("purchase_project")}
    LEFT JOIN "Outing" purchase_outing
      ON purchase_outing."id" = live_purchase."defaultOutingId"
     AND ${notDeleted("purchase_outing")}
    LEFT JOIN "Product" live_product
      ON live_product."id" = ${productId}::uuid
     AND ${notDeleted("live_product")}
  `);
    row = result.rows[0];
  }
  if (!row) return {};
  const projectExplicit = lineKind === "principal" && projectId !== null;
  const outingExplicit = outingId !== null;

  const projectResolution = draftProjectResolution(
    draft,
    row,
    lineKind,
    projectExplicit,
  );
  const purchaseDefaultOuting = chainRung("expense", "outingId", "purchase");
  const outingSource = outingExplicit
    ? chainRung("expense", "outingId", "override").label
    : row.purchaseDefaultOutingShortcode && row.effectiveOutingShortcode
      ? purchaseDefaultOuting.label
      : "none";
  const outingResolution: FieldResolution = {
    mode: outingExplicit
      ? "explicit"
      : row.effectiveOutingShortcode
        ? "inherit"
        : "none",
    storedValue: draft.outingId ?? null,
    value: row.effectiveOutingShortcode,
    fallbackValue: row.fallbackOutingShortcode,
    source: outingSource,
    sourceEntity:
      outingSource === purchaseDefaultOuting.label && draft.purchaseId
        ? {
            entityKind: "purchase",
            entityId: draft.purchaseId,
            name: row.purchaseName,
          }
        : row.effectiveOutingShortcode
          ? {
              entityKind: "outing",
              entityId: row.effectiveOutingShortcode,
              name: row.effectiveOutingName,
            }
          : null,
    matchesFallback:
      row.effectiveOutingShortcode === row.fallbackOutingShortcode,
    canReset: outingExplicit,
  };
  if (isPurchaseAdjustmentExpense({ lineKind }) && trade === null) {
    return {
      projectId: projectResolution,
      outingId: outingResolution,
      trade: draftAllocatedShare(null),
      costType: draftAllocatedShare(draft.costType ?? null),
    };
  }
  return {
    projectId: projectResolution,
    outingId: outingResolution,
    trade: draftTradeResolution(draft, row, trade, lineKind),
  };
}

type ResolutionRow = {
  purchaseIsLive: boolean;
  effectiveProjectId: ProjectId | null;
  effectiveTrade: Trade | null;
};

/**
 * Validate the final stored tuple for any direct Expense write. Callers pass
 * the complete post-update state; this function deliberately does not infer
 * whether a field happened to be present in a patch.
 */
export async function validateExpenseInheritance(
  tx: Database | DrizzleTransaction,
  tuple: ExpenseInheritanceTuple,
): Promise<ResolvedExpenseInheritance> {
  const [resolved] = await validateExpenseInheritances(tx, [tuple]);
  if (!resolved)
    throw createAppError(
      "WRITE_COMMITTED_READBACK_FAILED",
      "Expense validation failed.",
    );
  return resolved;
}

/**
 * `validateExpenseInheritance` for several stored tuples in one statement.
 */
export async function validateExpenseInheritances(
  tx: Database | DrizzleTransaction,
  tuples: readonly ExpenseInheritanceTuple[],
): Promise<ResolvedExpenseInheritance[]> {
  // Sequential validation order: a stored-field policy failure surfaces only
  // after every earlier tuple has passed its database checks.
  let policyFailure: unknown;
  let checked = tuples.length;
  for (const [index, tuple] of tuples.entries()) {
    try {
      assertExpenseTuplePolicy(tuple);
    } catch (error) {
      policyFailure = error;
      checked = index;
      break;
    }
  }
  const resolved = await resolveExpenseInheritances(
    tx,
    tuples.slice(0, checked),
  );
  if (checked < tuples.length) throw policyFailure;
  return resolved;
}

function assertExpenseTuplePolicy(tuple: ExpenseInheritanceTuple) {
  assertClassificationPolicies("expense", tuple);
  if (
    isPurchaseAdjustmentExpense({ lineKind: tuple.lineKind }) &&
    tuple.purchaseId === null
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A purchase adjustment must belong to a live Purchase.",
    );
}

async function resolveExpenseInheritances(
  tx: Database | DrizzleTransaction,
  tuples: readonly ExpenseInheritanceTuple[],
): Promise<ResolvedExpenseInheritance[]> {
  if (!tuples.length) return [];
  const candidates = requestedRows(
    tuples.map((tuple, ordinal) => ({
      ordinal,
      lineKind: tuple.lineKind,
      projectId: tuple.projectId,
      productId: tuple.productId,
      purchaseId: tuple.purchaseId,
      trade: tuple.trade,
    })),
    {
      ordinal: "int",
      lineKind: "text",
      projectId: "uuid",
      productId: "uuid",
      purchaseId: "uuid",
      trade: "text",
    },
    "candidate",
  );
  const result = await unwrapDb(tx).execute<
    ResolutionRow & { ordinal: number }
  >(sql`
    SELECT
      candidate."ordinal" AS "ordinal",
      EXISTS (
        SELECT 1 FROM "Purchase" p
        WHERE p."id" = candidate."purchaseId" AND ${notDeleted("p")}
      ) AS "purchaseIsLive",
      ${effectiveExpenseProjectSql("candidate")} AS "effectiveProjectId",
      ${effectiveExpenseTradeSql("candidate")} AS "effectiveTrade"
    FROM ${candidates.from}
  `);
  const rows = new Map(result.rows.map((row) => [Number(row.ordinal), row]));
  return tuples.map((tuple, ordinal) => {
    const row = rows.get(ordinal);
    if (!row)
      throw createAppError(
        "WRITE_COMMITTED_READBACK_FAILED",
        "Expense validation failed.",
      );
    if (tuple.purchaseId !== null && !row.purchaseIsLive)
      throw createAppError("PURCHASE_NOT_FOUND", "Purchase not found.");
    if (
      tuple.lineKind === "principal" &&
      row.effectiveTrade === null &&
      !isStandaloneExpenseDiscard(tuple)
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A principal Expense requires a trade from the Expense, its Purchase, or its effective Project.",
      );
    return {
      effectiveProjectId: row.effectiveProjectId,
      effectiveTrade: row.effectiveTrade,
    };
  });
}
