import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { purchaseSettlementKinds } from "@cubby/schemas/financial-transaction";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import {
  householdContributionAllocationBasis as basis,
  type HouseholdContributionAllocationBasis as AllocationBasis,
} from "@cubby/schemas/household-contribution";
import type {
  ExpenseId,
  LedgerPartyId,
  ProjectId,
} from "@cubby/schemas/identifiers";
import { contributionRole, ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { and, gte, isNotNull, lte, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { expenseDerivedCostsSql } from "~/domains/expense/server/repo/expense-derived-read";
import { paymentFundingPartySql } from "~/domains/financial-account/server/repo/funding-sql";
import { purchaseRowSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { purchasePurchasersSql } from "~/domains/purchase/server/repo/purchase-purchaser";
import { chainValueSql } from "~/server/db/computed/declared-chain";
import { effectiveFieldMatchingRowsSql } from "~/server/db/computed/effective-field";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  purchase,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

export const DELETED_PARTY_ALLOCATION_PREFIX = "~deleted-party:";

/** Classify an explicit attribution row's allocation key without conflating
 * a soft-deleted `LedgerParty` reference with an intentional `null` split. */
export function explicitAttributionAllocationKey(
  ledgerPartyId: string | null,
  party: { shortcode: string; deletedAt: Date | null } | null,
): { allocationKey: string; partyDeleted: boolean } {
  if (ledgerPartyId === null) {
    return { allocationKey: "~unattributed", partyDeleted: false };
  }
  if (party && party.deletedAt === null) {
    return { allocationKey: party.shortcode, partyDeleted: false };
  }
  return {
    allocationKey: `${DELETED_PARTY_ALLOCATION_PREFIX}${party?.shortcode ?? ledgerPartyId}`,
    partyDeleted: true,
  };
}

export type ExpenseAllocationRow = {
  expenseId: ExpenseId;
  expenseShortcode: string;
  projectId: ProjectId | null;
  role: "beneficiary" | "funder";
  ledgerPartyId: LedgerPartyId | null;
  /** Public and stable, including `~unattributed` for intentional null and `~deleted-party:<id>` for deleted party references. */
  allocationKey: string;
  /** True when an explicit non-null `ledgerPartyId` points at a soft-deleted party. */
  partyDeleted: boolean;
  basis: AllocationBasis;
  cents: bigint;
};

export type ExpenseAllocationScope = {
  expenseIds?: readonly ExpenseId[];
  /** Optional SQL subquery yielding `id` rows for same-statement MVCC scoping. */
  expenseIdsSql?: SQL;
  /**
   * Also return every Expense sharing a Purchase with `expenseIds`. This widens
   * the output only: Purchase-wide evidence (`not_charged`, refund pairing) is
   * read from all live siblings either way.
   */
  expandPurchaseSiblings?: boolean;
  since?: string;
  asOf?: string;
  projectIds?: readonly ProjectId[];
  includeFuture?: boolean;
};

const scopeCondition = (
  scope: ExpenseAllocationScope,
  includeUnpriced: boolean,
  usesTargetCte: boolean,
): SQL =>
  and(
    notDeleted(expense),
    !usesTargetCte && scope.expenseIds
      ? sql`${expense.id} = ANY(${uuidArrayParam(scope.expenseIds)})`
      : undefined,
    scope.since ? gte(expense.date, scope.since) : undefined,
    scope.asOf ? lte(expense.date, scope.asOf) : undefined,
    scope.includeFuture ? undefined : actualExpense(),
    includeUnpriced ? undefined : isNotNull(expense.cost),
  ) ?? sql`true`;

const foodProductCategoryIdsSql = (): SQL => {
  const foodFeature = sqlEnumConstant(
    productCategoryFeature,
    productCategoryFeature.enum.food,
  );
  const rows = effectiveFieldMatchingRowsSql(
    "productCategory",
    "feature",
    (value) => sql`${value} = ${foodFeature}`,
  );
  if (rows === null) {
    throw new Error("productCategory.feature no longer inherits by hierarchy");
  }
  return rows;
};

/**
 * Choose canonical source weights for each scoped Expense and role.
 * Both cached beneficiary identities and live monetary allocation use this
 * ladder; only monetary allocation selects Project-scoped costs and rounds.
 */
export const expenseAllocationSeedsSql = (
  scope: ExpenseAllocationScope,
  {
    includeUnpriced = false,
    includeProjectId = true,
  }: { includeUnpriced?: boolean; includeProjectId?: boolean } = {},
): SQL => {
  const accountOwner = alias(ledgerParty, "account_owner");
  const nullableParty = alias(ledgerParty, "p");
  const purchaserParty = alias(ledgerParty, "purchaser_party");
  const settlementKinds = sql.raw(
    purchaseSettlementKinds.map((kind) => `'${kind}'`).join(", "),
  );
  const roleFunder = sqlEnumConstant(
    contributionRole,
    contributionRole.enum.funder,
  );
  const roleBeneficiary = sqlEnumConstant(
    contributionRole,
    contributionRole.enum.beneficiary,
  );
  const txStatusVoid = sqlEnumConstant(
    financialTransactionStatus,
    financialTransactionStatus.enum.void,
  );
  const lifecycleCancelled = sqlEnumConstant(
    purchaseLifecycleDisposition,
    purchaseLifecycleDisposition.enum.cancelled,
  );
  const lifecycleActive = sqlEnumConstant(
    purchaseLifecycleDisposition,
    purchaseLifecycleDisposition.enum.active,
  );
  const econVendor = sqlEnumConstant(
    expenseEconomicRoleSchema,
    expenseEconomicRoleSchema.enum.vendor,
  );
  const linePrincipal = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.principal,
  );
  const lineDiscount = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.discount,
  );
  const partyMember = sqlEnumConstant(
    ledgerPartyKind,
    ledgerPartyKind.enum.member,
  );
  const partyHousehold = sqlEnumConstant(
    ledgerPartyKind,
    ledgerPartyKind.enum.household,
  );
  const basisRecorded = sqlEnumConstant(basis, basis.enum.recorded);
  const basisDerivedPayment = sqlEnumConstant(
    basis,
    basis.enum.derived_from_payment,
  );
  const basisDerivedPurchaser = sqlEnumConstant(
    basis,
    basis.enum.derived_from_purchaser,
  );
  const basisAssumedHousehold = sqlEnumConstant(
    basis,
    basis.enum.assumed_household,
  );
  const basisUnknown = sqlEnumConstant(basis, basis.enum.unknown);
  const resolveEffectiveProject =
    includeProjectId && !includeUnpriced && !scope.projectIds;
  const effectiveProjectCtes = resolveEffectiveProject
    ? sql`live_projects AS MATERIALIZED (
      SELECT id, shortcode
      FROM "Project"
      WHERE ${notDeleted("Project")}
    ), food_product_categories AS MATERIALIZED (
      SELECT DISTINCT id
      FROM (${foodProductCategoryIdsSql()}) fc
    ), household_food_project AS MATERIALIZED (
      SELECT id
      FROM live_projects
      WHERE shortcode = 'PRJ-HSHD'
      LIMIT 1
    ), `
    : sql``;
  const effectiveProjectExpr = resolveEffectiveProject
    ? sql`CASE
        WHEN ${expense.lineKind} <> ${linePrincipal} THEN NULL::uuid
        ELSE ${chainValueSql("expense", "projectId", {
          override: { value: sql`explicit_project.id` },
          purchase: { value: sql`purchase_project.id` },
          householdFood: {
            value: sql`CASE WHEN food_cat.id IS NOT NULL THEN (SELECT id FROM household_food_project) END`,
          },
        })}
      END`
    : !includeProjectId || includeUnpriced
      ? sql`NULL::uuid`
      : sql`derived_cost."projectId"`;
  const effectiveProjectJoins = resolveEffectiveProject
    ? sql`LEFT JOIN live_projects explicit_project
        ON explicit_project.id = ${expense.projectId}
      LEFT JOIN ${purchase} eff_purchase
        ON eff_purchase.id = ${expense.purchaseId} AND ${notDeleted("eff_purchase")}
      LEFT JOIN live_projects purchase_project
        ON purchase_project.id = eff_purchase."defaultProjectId"
      LEFT JOIN "Product" eff_product
        ON eff_product.id = ${expense.productId} AND ${notDeleted("eff_product")}
      LEFT JOIN food_product_categories food_cat
        ON food_cat.id = eff_product."categoryId"`
    : sql``;
  const usesTargetCte = Boolean(
    scope.expenseIdsSql || (scope.expenseIds && scope.expandPurchaseSiblings),
  );
  // Materialize requested ids (and purchase siblings via UNION rather than OR)
  // before joining Expense so PostgreSQL keeps an index plan and accurate row
  // estimates for scoped refreshes instead of scanning the full Expense table.
  const targetIdCtes = scope.expenseIdsSql
    ? scope.expandPurchaseSiblings
      ? sql`requested_expense_ids AS MATERIALIZED (
      SELECT DISTINCT id FROM (${scope.expenseIdsSql}) _req
    ), scoped_target_ids AS MATERIALIZED (
      SELECT id FROM requested_expense_ids
      UNION
      SELECT sibling.id
      FROM requested_expense_ids _req
      JOIN ${expense} target
        ON target.id = _req.id AND target."purchaseId" IS NOT NULL
      JOIN ${expense} sibling
        ON sibling."purchaseId" = target."purchaseId" AND ${notDeleted("sibling")}
    ), `
      : sql`scoped_target_ids AS MATERIALIZED (
      SELECT DISTINCT id FROM (${scope.expenseIdsSql}) _req
    ), `
    : scope.expenseIds && scope.expandPurchaseSiblings
      ? sql`scoped_target_ids AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(scope.expenseIds)}) AS id
      UNION
      SELECT sibling.id
      FROM ${expense} target
      JOIN ${expense} sibling
        ON sibling."purchaseId" = target."purchaseId"
      WHERE target.id = ANY(${uuidArrayParam(scope.expenseIds)})
        AND target."purchaseId" IS NOT NULL
        AND ${notDeleted("sibling")}
    ), `
      : sql``;
  return sql`
    WITH ${effectiveProjectCtes}${targetIdCtes}scoped_expense AS MATERIALIZED (
      SELECT
        ${expense.id} AS "expenseId",
        ${expense.shortcode} AS "expenseShortcode",
        ${effectiveProjectExpr} AS "projectId",
        ${expense.purchaseId} AS "purchaseId",
        ${expense.date} AS expense_date,
        ${expense.future} AS future,
        ${expense.bookingTransactionCode} AS "bookingTransactionCode",
        ${expense.lineKind} AS "lineKind",
        ${expense.economicRole} AS "economicRole",
        ${scope.projectIds ? sql`derived_cost."costCents"` : sql`${expense.cost}`} AS cost_cents
      FROM ${usesTargetCte ? sql`scoped_target_ids _st JOIN ${expense} ON ${expense.id} = _st.id` : expense}
      ${scope.projectIds ? sql`JOIN (${expenseDerivedCostsSql({ projectIds: scope.projectIds }, scope.expenseIds)}) derived_cost ON derived_cost."expenseId" = ${expense.id}` : sql``}
      ${effectiveProjectJoins}
      WHERE ${scopeCondition(scope, includeUnpriced, usesTargetCte)}
    ), roles(role) AS (
      VALUES (${roleBeneficiary}::text), (${roleFunder}::text)
    ), purchase_settlement_activity AS MATERIALIZED (
      -- Any non-void settlement allocation on the Purchase (even on a soft-deleted
      -- account) counts as settlement activity and blocks not_charged and
      -- assumed_solo_purchaser so unresolved payment accounts stay unresolved.
      SELECT DISTINCT fta."purchaseId"
      FROM ${financialTransactionAllocation} fta
      JOIN ${financialTransaction} ft
        ON ft.id = fta."transactionId"
       AND ${notDeleted("ft")}
       AND ft.kind IN (${settlementKinds})
       AND ft.status <> ${txStatusVoid}
      WHERE ${notDeleted("fta")}
        AND fta."purchaseId" IN (
          SELECT DISTINCT "purchaseId" FROM scoped_expense WHERE "purchaseId" IS NOT NULL
        )
    ), candidate_not_charged_purchases AS MATERIALIZED (
      SELECT
        p.id,
        p."lifecycleDisposition",
        p."statedTotalMinor"
      FROM ${purchase} p
      WHERE p.id IN (
          SELECT DISTINCT "purchaseId" FROM scoped_expense WHERE "purchaseId" IS NOT NULL
        )
        AND ${notDeleted("p")}
        AND p."statedTotalMinor" = 0
        AND p."lifecycleDisposition" IN (
          ${lifecycleCancelled},
          ${lifecycleActive}
        )
        AND NOT EXISTS (
          SELECT 1 FROM purchase_settlement_activity psa WHERE psa."purchaseId" = p.id
        )
        AND NOT EXISTS (
          -- Preserve explicit funders and never hide contradictory sibling attribution.
          SELECT 1 FROM ${expense} pe
          JOIN ${expenseAttribution} pa
            ON pa."expenseId" = pe.id
           AND pa.role = ${roleFunder}
           AND ${notDeleted("pa")}
          WHERE pe."purchaseId" = p.id
            AND ${notDeleted("pe")}
        )
    ), purchase_all_expenses AS MATERIALIZED (
      SELECT
        e.id,
        e."purchaseId",
        e.future,
        e."economicRole",
        e."bookingTransactionCode",
        e."costMinor",
        e."lineKind",
        e."productId",
        e."productQuantity",
        e."productQuantityUnit",
        e."offsetsExpenseId"
      FROM ${expense} e
      WHERE e."purchaseId" IN (SELECT id FROM candidate_not_charged_purchases)
        AND ${notDeleted("e")}
    ), purchase_not_charged AS MATERIALIZED (
      -- Evaluated Purchase-wide (independent of date/project scope) so date or
      -- project slices never misclassify one half of a $0-net Purchase.
      SELECT cp.id AS "purchaseId"
      FROM candidate_not_charged_purchases cp
      WHERE EXISTS (SELECT 1 FROM purchase_all_expenses pae WHERE pae."purchaseId" = cp.id)
        AND (
          (
            cp."lifecycleDisposition" = ${lifecycleCancelled}
            -- Mirrors hasCompleteCancellationOffsets (cancellation-offsets.ts).
            AND NOT EXISTS (
              SELECT 1 FROM purchase_all_expenses pae
              WHERE pae."purchaseId" = cp.id
                AND (
                  pae.future
                  OR pae."economicRole" <> ${econVendor}
                  OR pae."costMinor" IS NULL
                  OR pae."bookingTransactionCode" IS NOT NULL
                )
            )
            AND NOT EXISTS (
              SELECT 1 FROM purchase_all_expenses off
              LEFT JOIN purchase_all_expenses orig
                ON orig.id = off."offsetsExpenseId"
               AND orig."purchaseId" = off."purchaseId"
               AND orig."offsetsExpenseId" IS NULL
              WHERE off."purchaseId" = cp.id
                AND off."offsetsExpenseId" IS NOT NULL
                AND (
                  orig.id IS NULL
                  OR orig."costMinor" <> -off."costMinor"
                  OR orig."lineKind" <> off."lineKind"
                  OR orig."productId" IS DISTINCT FROM off."productId"
                  OR orig."productQuantityUnit" IS DISTINCT FROM off."productQuantityUnit"
                  OR (
                    CASE
                      WHEN orig."productQuantity" IS NOT NULL AND orig."productQuantity" <> 0
                        THEN -orig."productQuantity"
                      ELSE NULL
                    END
                  ) IS DISTINCT FROM off."productQuantity"
                )
            )
            AND NOT EXISTS (
              SELECT 1 FROM purchase_all_expenses off
              WHERE off."purchaseId" = cp.id
                AND off."offsetsExpenseId" IS NOT NULL
              GROUP BY off."offsetsExpenseId"
              HAVING count(*) > 1
            )
            AND NOT EXISTS (
              SELECT 1 FROM purchase_all_expenses orig
              WHERE orig."purchaseId" = cp.id
                AND orig."offsetsExpenseId" IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM purchase_all_expenses off
                  WHERE off."purchaseId" = cp.id
                    AND off."offsetsExpenseId" = orig.id
                )
                AND (
                  orig."costMinor" <> 0
                  OR (orig."productQuantity" IS NOT NULL AND orig."productQuantity" <> 0)
                )
            )
          )
          OR (
            cp."lifecycleDisposition" = ${lifecycleActive}
            -- Genuinely $0-billed order (100% discount / fee forgiveness): all lines
            -- non-future, priced, unbooked vendor lines, Purchase-wide sum = 0, and
            -- every negative line is a discount (rejecting reimbursements, unlinked
            -- refunds, or ad-hoc negative principals).
            AND NOT EXISTS (
              SELECT 1 FROM purchase_all_expenses pae
              WHERE pae."purchaseId" = cp.id
                AND (
                  pae.future
                  OR pae."costMinor" IS NULL
                  OR pae."economicRole" <> ${econVendor}
                  OR pae."bookingTransactionCode" IS NOT NULL
                )
            )
            AND (
              SELECT coalesce(sum(pae."costMinor"), 0)
              FROM purchase_all_expenses pae
              WHERE pae."purchaseId" = cp.id
            ) = 0
            AND NOT EXISTS (
              SELECT 1 FROM purchase_all_expenses pae
              WHERE pae."purchaseId" = cp.id
                AND pae."costMinor" < 0
                AND pae."lineKind" <> ${lineDiscount}
            )
          )
        )
    ), explicit_attr AS (
      SELECT
        e."expenseId",
        e."expenseShortcode",
        e."projectId",
        e.cost_cents,
        r.role,
        a."ledgerPartyId",
        CASE
          WHEN a."ledgerPartyId" IS NULL THEN '~unattributed'
          WHEN p.id IS NOT NULL AND ${notDeleted(nullableParty)} THEN p.shortcode
          ELSE ${DELETED_PARTY_ALLOCATION_PREFIX} || coalesce(p.shortcode, a."ledgerPartyId"::text)
        END AS "allocationKey",
        (a."ledgerPartyId" IS NOT NULL AND (p.id IS NULL OR p."deletedAt" IS NOT NULL)) AS "partyDeleted",
        a.weight::bigint AS weight,
        ${basisRecorded}::text AS basis
      FROM scoped_expense e
      CROSS JOIN roles r
      JOIN ${expenseAttribution} a
        ON a."expenseId" = e."expenseId"
       AND a.role = r.role
       AND ${notDeleted("a")}
      -- includes-deleted: keep soft-deleted party identity distinct from intentional null.
      LEFT JOIN ${ledgerParty} p
        ON p.id = a."ledgerPartyId"
    ), purchase_unbooked_refund_expenses AS MATERIALIZED (
      -- Evaluated Purchase-wide so date/project slices never drop sibling
      -- unbooked refund Expenses and violate refund allocation conservation.
      SELECT
        pe.id AS "expenseId",
        pe."purchaseId",
        pe."costMinor" AS cost_cents,
        count(*) OVER (PARTITION BY pe."purchaseId", pe."costMinor") AS same_cost_expense_count
      FROM ${expense} pe
      WHERE pe."purchaseId" IN (
          SELECT DISTINCT "purchaseId" FROM scoped_expense WHERE "purchaseId" IS NOT NULL
        )
        AND ${notDeleted("pe")}
        AND NOT pe.future
        AND pe."costMinor" IS NOT NULL
        AND pe."costMinor" < 0
        AND pe."bookingTransactionCode" IS NULL
        AND pe."economicRole" = ${econVendor}
        AND pe."lineKind" <> ${lineDiscount}
    ), purchase_unclaimed_refund_allocs AS MATERIALIZED (
      SELECT
        fta.id AS "allocationId",
        fta."purchaseId",
        fta."amountMinor" AS amount_minor,
        ${paymentFundingPartySql(sql`fa`, sql`ft`)} AS owner_party_id,
        count(*) OVER (PARTITION BY fta."purchaseId", fta."amountMinor") AS same_amount_alloc_count
      FROM ${financialTransactionAllocation} fta
      JOIN ${financialTransaction} ft
        ON ft.id = fta."transactionId"
       AND ${notDeleted("ft")}
       AND ft.kind IN (${settlementKinds})
       AND ft.status <> ${txStatusVoid}
      JOIN ${financialAccount} fa
        ON fa.id = ft."accountId" AND ${notDeleted("fa")}
      WHERE ${notDeleted("fta")}
        AND fta."amountMinor" < 0
        AND fta."purchaseId" IN (
          SELECT DISTINCT "purchaseId" FROM purchase_unbooked_refund_expenses
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${expense} ce
          WHERE ce."purchaseId" = fta."purchaseId"
            AND ${notDeleted("ce")}
            AND ce."bookingTransactionCode" = ft.shortcode
        )
    ), refund_exact_pair AS MATERIALIZED (
      -- 1-to-1 exact-amount pairing ONLY when both the unbooked refund Expense
      -- and the unclaimed refund allocation are unique for that amount on the Purchase.
      SELECT
        e."expenseId",
        a."allocationId",
        e."purchaseId",
        a.owner_party_id,
        (-a.amount_minor)::bigint AS weight_cents
      FROM purchase_unbooked_refund_expenses e
      JOIN purchase_unclaimed_refund_allocs a
        ON a."purchaseId" = e."purchaseId"
       AND a.amount_minor = e.cost_cents
      WHERE e.same_cost_expense_count = 1
        AND a.same_amount_alloc_count = 1
    ), refund_residual_pool AS MATERIALIZED (
      -- Remaining unpaired unbooked refund Expenses may draw ONLY from
      -- remaining unconsumed refund allocations when total unconsumed refund
      -- money covers all remaining unbooked refund Expenses under a single party.
      SELECT
        rem_e."purchaseId",
        rem_e.residual_expense_cents,
        coalesce(rem_a.residual_alloc_cents, 0)::bigint AS residual_alloc_cents,
        coalesce(rem_a.residual_party_count, 0) AS residual_party_count,
        rem_a.sole_owner_party_id
      FROM (
        SELECT
          e."purchaseId",
          sum(-e.cost_cents)::bigint AS residual_expense_cents
        FROM purchase_unbooked_refund_expenses e
        WHERE NOT EXISTS (
          SELECT 1 FROM refund_exact_pair p WHERE p."expenseId" = e."expenseId"
        )
        GROUP BY e."purchaseId"
      ) rem_e
      LEFT JOIN (
        SELECT
          a."purchaseId",
          sum(-a.amount_minor)::bigint AS residual_alloc_cents,
          count(DISTINCT coalesce(a.owner_party_id::text, '~null')) AS residual_party_count,
          CASE
            WHEN count(DISTINCT coalesce(a.owner_party_id::text, '~null')) = 1
              THEN (array_agg(a.owner_party_id))[1]
            ELSE NULL::uuid
          END AS sole_owner_party_id
        FROM purchase_unclaimed_refund_allocs a
        WHERE NOT EXISTS (
          SELECT 1 FROM refund_exact_pair p WHERE p."allocationId" = a."allocationId"
        )
        GROUP BY a."purchaseId"
      ) rem_a ON rem_a."purchaseId" = rem_e."purchaseId"
    ), payment_party_flow AS (
      SELECT
        e."expenseId",
        e."purchaseId",
        party_source.role,
        party_source.owner_party_id,
        coalesce(sum(fta."amountMinor")
          FILTER (WHERE fta."amountMinor" > 0), 0)::bigint AS gross_cents,
        coalesce(sum(-fta."amountMinor")
          FILTER (WHERE fta."amountMinor" < 0), 0)::bigint AS inflow_cents,
        coalesce(sum(-fta."amountMinor")
          FILTER (
            WHERE fta."amountMinor" < 0
              AND e.cost_cents < 0
              AND e."bookingTransactionCode" IS NOT NULL
              AND ft.shortcode = e."bookingTransactionCode"
          ), 0)::bigint AS booked_refund_inflow_cents
      FROM scoped_expense e
      JOIN ${financialTransactionAllocation} fta
        ON fta."purchaseId" = e."purchaseId" AND ${notDeleted("fta")}
      JOIN ${financialTransaction} ft
        ON ft.id = fta."transactionId"
       AND ${notDeleted("ft")}
       AND ft.kind IN (${settlementKinds})
       AND ft.status <> ${txStatusVoid}
      JOIN ${financialAccount} fa
        ON fa.id = ft."accountId" AND ${notDeleted("fa")}
      LEFT JOIN ${ledgerParty} account_owner
        ON account_owner.id = fa."ledgerPartyId" AND ${notDeleted(accountOwner)}
      CROSS JOIN LATERAL (VALUES
        (${roleFunder}::text, ${paymentFundingPartySql(sql`fa`, sql`ft`)}),
        (${roleBeneficiary}::text, account_owner.id)
      ) party_source(role, owner_party_id)
      GROUP BY e."expenseId", e."purchaseId", party_source.role, party_source.owner_party_id
    ), payment_weight AS (
      SELECT
        f."expenseId",
        f.role,
        f.owner_party_id,
        CASE
          WHEN f.role = ${roleFunder}
            AND bool_or(f.booked_refund_inflow_cents > 0) OVER (PARTITION BY f."expenseId", f.role)
            THEN f.booked_refund_inflow_cents
          WHEN f.role = ${roleFunder}
            AND ure."expenseId" IS NOT NULL
            THEN CASE
              WHEN ep."expenseId" IS NOT NULL THEN
                CASE WHEN f.owner_party_id IS NOT DISTINCT FROM ep.owner_party_id
                  THEN ep.weight_cents ELSE 0::bigint END
              WHEN rp."purchaseId" IS NOT NULL
                AND rp.residual_alloc_cents >= rp.residual_expense_cents
                AND rp.residual_alloc_cents > 0
                AND rp.residual_party_count = 1 THEN
                CASE WHEN f.owner_party_id IS NOT DISTINCT FROM rp.sole_owner_party_id
                  THEN rp.residual_alloc_cents ELSE 0::bigint END
              ELSE 0::bigint
            END
          WHEN bool_or(f.gross_cents > 0) OVER (PARTITION BY f."expenseId", f.role)
            THEN f.gross_cents
          ELSE f.inflow_cents
        END AS weight_cents
      FROM payment_party_flow f
      LEFT JOIN purchase_unbooked_refund_expenses ure
        ON ure."expenseId" = f."expenseId"
      LEFT JOIN refund_exact_pair ep
        ON ep."expenseId" = f."expenseId"
      LEFT JOIN refund_residual_pool rp
        ON rp."purchaseId" = f."purchaseId"
    ), funder_weight AS (
      SELECT "expenseId", owner_party_id, weight_cents FROM payment_weight WHERE role = ${roleFunder}
    ), funder_derived AS (
      SELECT
        e."expenseId",
        e."expenseShortcode",
        e."projectId",
        e.cost_cents,
        ${roleFunder}::text AS role,
        n.owner_party_id AS "ledgerPartyId",
        coalesce(p.shortcode, '~unowned-account') AS "allocationKey",
        false AS "partyDeleted",
        n.weight_cents AS weight,
        CASE WHEN n.owner_party_id IS NOT NULL
          THEN ${basisDerivedPayment} ELSE ${sqlEnumConstant(basis, basis.enum.unowned_account)} END AS basis
      FROM scoped_expense e
      JOIN funder_weight n ON n."expenseId" = e."expenseId"
      LEFT JOIN ${ledgerParty} p
        ON p.id = n.owner_party_id AND ${notDeleted(nullableParty)}
      WHERE n.weight_cents > 0
        AND NOT EXISTS (
          SELECT 1 FROM ${expenseAttribution} a
          WHERE a."expenseId" = e."expenseId"
            AND a.role = ${roleFunder}
            AND ${notDeleted("a")}
        )
    ), beneficiary_payment_weight AS MATERIALIZED (
      SELECT n.*, p.id AS live_owner_id, p.shortcode AS party_shortcode,
        bool_or(p.id IS NOT NULL) OVER (PARTITION BY n."expenseId") AS has_known_owner
      FROM payment_weight n
      LEFT JOIN ${ledgerParty} p ON p.id = n.owner_party_id AND ${notDeleted(nullableParty)}
      WHERE n.role = ${roleBeneficiary} AND n.weight_cents > 0
    ), beneficiary_payment AS (
      SELECT e."expenseId", e."expenseShortcode", e."projectId", e.cost_cents,
        ${roleBeneficiary}::text AS role, n.owner_party_id AS "ledgerPartyId",
        coalesce(n.party_shortcode, '~unattributed') AS "allocationKey",
        false AS "partyDeleted",
        n.weight_cents AS weight,
        CASE WHEN n.live_owner_id IS NOT NULL THEN ${basisDerivedPayment} ELSE ${basisUnknown} END AS basis
      FROM scoped_expense e
      JOIN beneficiary_payment_weight n ON n."expenseId" = e."expenseId"
      WHERE n.has_known_owner
        AND NOT EXISTS (SELECT 1 FROM explicit_attr a WHERE a."expenseId" = e."expenseId" AND a.role = ${roleBeneficiary})
    ), household_party AS (
      SELECT id, shortcode, "activeFrom" AS active_from
      FROM ${ledgerParty}
      WHERE kind = ${partyHousehold} AND ${notDeleted("LedgerParty")}
      ORDER BY shortcode
      LIMIT 1
    ), funder_not_charged AS (
      SELECT
        e."expenseId",
        e."expenseShortcode",
        e."projectId",
        e.cost_cents,
        ${roleFunder}::text AS role,
        NULL::uuid AS "ledgerPartyId",
        '~not-charged'::text AS "allocationKey",
        false AS "partyDeleted",
        1::bigint AS weight,
        ${sqlEnumConstant(basis, basis.enum.not_charged)}::text AS basis
      FROM scoped_expense e
      JOIN purchase_not_charged nc ON nc."purchaseId" = e."purchaseId"
      WHERE NOT e.future
        AND NOT EXISTS (
          SELECT 1 FROM explicit_attr a
          WHERE a."expenseId" = e."expenseId"
            AND a.role = ${roleFunder}
        )
        AND NOT EXISTS (
          SELECT 1 FROM funder_derived f
          WHERE f."expenseId" = e."expenseId"
        )
    ), purchaser_needed_purchases AS MATERIALIZED (
      -- Resolve purchase mail/card purchaser evidence only for Purchases that
      -- can actually reach beneficiary_purchaser or funder_solo_purchaser.
      SELECT DISTINCT e."purchaseId" AS id
      FROM scoped_expense e
      WHERE e."purchaseId" IS NOT NULL
        AND (
          (
            NOT EXISTS (
              SELECT 1 FROM explicit_attr a
              WHERE a."expenseId" = e."expenseId" AND a.role = ${roleBeneficiary}
            )
            AND NOT EXISTS (
              SELECT 1 FROM beneficiary_payment b
              WHERE b."expenseId" = e."expenseId"
            )
          )
          OR (
            NOT e.future
            AND EXISTS (
              SELECT 1
              FROM household_party h
              JOIN ${purchase} p_dt
                ON p_dt.id = e."purchaseId" AND ${notDeleted("p_dt")}
              WHERE h.active_from IS NOT NULL AND p_dt.date < h.active_from
            )
            AND NOT EXISTS (
              SELECT 1 FROM explicit_attr a
              WHERE a."expenseId" = e."expenseId" AND a.role = ${roleFunder}
            )
            AND NOT EXISTS (
              SELECT 1 FROM purchase_settlement_activity psa
              WHERE psa."purchaseId" = e."purchaseId"
            )
            AND NOT EXISTS (
              SELECT 1 FROM funder_not_charged nc
              WHERE nc."expenseId" = e."expenseId"
            )
          )
        )
    ), purchaser_sources AS MATERIALIZED (
      SELECT ps.*
      FROM (${purchasePurchasersSql(sql`${purchaseRowSql(sql`"Purchase"`)} FROM purchaser_needed_purchases pnp
        JOIN "Purchase" ON "Purchase".id = pnp.id AND ${notDeleted(purchase)}`)}) ps
      WHERE EXISTS (SELECT 1 FROM purchaser_needed_purchases)
    ), beneficiary_purchaser AS (
      SELECT e."expenseId", e."expenseShortcode", e."projectId", e.cost_cents,
        ${roleBeneficiary}::text AS role, purchaser_party.id AS "ledgerPartyId",
        purchaser_party.shortcode AS "allocationKey", false AS "partyDeleted", 1::bigint AS weight,
        ${basisDerivedPurchaser}::text AS basis
      FROM scoped_expense e
      JOIN ${purchase} ON ${purchase.id} = e."purchaseId" AND ${notDeleted(purchase)}
      JOIN purchaser_sources purchaser_source ON purchaser_source.id = ${purchase.id}
      JOIN ${ledgerParty} purchaser_party
        ON purchaser_party.shortcode = purchaser_source.value AND ${notDeleted(purchaserParty)}
      WHERE NOT EXISTS (SELECT 1 FROM explicit_attr a WHERE a."expenseId" = e."expenseId" AND a.role = ${roleBeneficiary})
        AND NOT EXISTS (SELECT 1 FROM beneficiary_payment b WHERE b."expenseId" = e."expenseId")
    ), funder_solo_purchaser AS (
      -- Before the Household LedgerParty activeFrom date, unbacked orders with an
      -- unambiguous live member purchaser inherit that member as solo funder.
      -- Explicit attributions, settlement allocations (even on deleted accounts),
      -- and verified uncharged orders all take precedence.
      SELECT
        e."expenseId",
        e."expenseShortcode",
        e."projectId",
        e.cost_cents,
        ${roleFunder}::text AS role,
        purchaser_party.id AS "ledgerPartyId",
        purchaser_party.shortcode AS "allocationKey",
        false AS "partyDeleted",
        1::bigint AS weight,
        ${sqlEnumConstant(basis, basis.enum.assumed_solo_purchaser)}::text AS basis
      FROM scoped_expense e
      JOIN ${purchase} ON ${purchase.id} = e."purchaseId" AND ${notDeleted(purchase)}
      CROSS JOIN household_party h
      JOIN purchaser_sources purchaser_source ON purchaser_source.id = ${purchase.id}
      JOIN ${ledgerParty} purchaser_party
        ON purchaser_party.shortcode = purchaser_source.value
       AND ${notDeleted(purchaserParty)}
       AND purchaser_party.kind = ${partyMember}
      WHERE NOT e.future
        AND h.active_from IS NOT NULL
        AND ${purchase.date} < h.active_from
        AND NOT EXISTS (
          SELECT 1 FROM explicit_attr a
          WHERE a."expenseId" = e."expenseId"
            AND a.role = ${roleFunder}
        )
        AND NOT EXISTS (
          SELECT 1 FROM purchase_settlement_activity psa
          WHERE psa."purchaseId" = e."purchaseId"
        )
        AND NOT EXISTS (
          SELECT 1 FROM funder_not_charged nc
          WHERE nc."expenseId" = e."expenseId"
        )
    ), beneficiary_assumed AS (
      SELECT
        e."expenseId",
        e."expenseShortcode",
        e."projectId",
        e.cost_cents,
        ${roleBeneficiary}::text AS role,
        h.id AS "ledgerPartyId",
        h.shortcode AS "allocationKey",
        false AS "partyDeleted",
        1::bigint AS weight,
        ${basisAssumedHousehold}::text AS basis
      FROM scoped_expense e
      LEFT JOIN ${purchase} ON ${purchase.id} = e."purchaseId" AND ${notDeleted(purchase)}
      CROSS JOIN household_party h
      WHERE (
          h.active_from IS NULL
          OR coalesce(${purchase.date}, e.expense_date) >= h.active_from
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${expenseAttribution} a
          WHERE a."expenseId" = e."expenseId"
            AND a.role = ${roleBeneficiary}
            AND ${notDeleted("a")}
        )
        AND NOT EXISTS (SELECT 1 FROM beneficiary_payment b WHERE b."expenseId" = e."expenseId")
        AND NOT EXISTS (SELECT 1 FROM beneficiary_purchaser b WHERE b."expenseId" = e."expenseId")
    ), residual_unattributed AS (
      SELECT
        e."expenseId",
        e."expenseShortcode",
        e."projectId",
        e.cost_cents,
        r.role,
        NULL::uuid AS "ledgerPartyId",
        '~unattributed'::text AS "allocationKey",
        false AS "partyDeleted",
        1::bigint AS weight,
        CASE WHEN r.role = ${roleFunder} AND e.future
          THEN ${sqlEnumConstant(basis, basis.enum.not_yet_paid)} ELSE ${basisUnknown} END AS basis
      FROM scoped_expense e
      CROSS JOIN roles r
      WHERE NOT EXISTS (
          SELECT 1 FROM ${expenseAttribution} a
          WHERE a."expenseId" = e."expenseId"
            AND a.role = r.role
            AND ${notDeleted("a")}
        )
        AND (
          (r.role = ${roleFunder}
            AND NOT EXISTS (SELECT 1 FROM funder_derived f WHERE f."expenseId" = e."expenseId")
            AND NOT EXISTS (SELECT 1 FROM funder_not_charged f WHERE f."expenseId" = e."expenseId")
            AND NOT EXISTS (SELECT 1 FROM funder_solo_purchaser f WHERE f."expenseId" = e."expenseId"))
          OR
          (r.role = ${roleBeneficiary}
            AND NOT EXISTS (SELECT 1 FROM beneficiary_payment b WHERE b."expenseId" = e."expenseId")
            AND NOT EXISTS (SELECT 1 FROM beneficiary_purchaser b WHERE b."expenseId" = e."expenseId")
            AND NOT EXISTS (SELECT 1 FROM beneficiary_assumed b WHERE b."expenseId" = e."expenseId"))
        )
    ), seeded AS (
      SELECT * FROM explicit_attr
      UNION ALL SELECT * FROM funder_derived
      UNION ALL SELECT * FROM funder_not_charged
      UNION ALL SELECT * FROM funder_solo_purchaser
      UNION ALL SELECT * FROM beneficiary_payment
      UNION ALL SELECT * FROM beneficiary_purchaser
      UNION ALL SELECT * FROM beneficiary_assumed
      UNION ALL SELECT * FROM residual_unattributed
    )`;
};
