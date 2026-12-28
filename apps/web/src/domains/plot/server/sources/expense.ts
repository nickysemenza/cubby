import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import type { PlotGranularity, PlotSeriesRequest } from "@cubby/schemas/plot";
import type { ExpenseFilters } from "@cubby/schemas/project";
import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  executeExpenseDerivedBatch,
  executeExpenseDerivedBatches,
  type ExpenseDerivedBatchRead,
} from "~/domains/expense/server/repo/expense-derived-read";
import { expenseAllocationScopeConditionSql } from "~/domains/expense/server/repo/expense-project-allocation";
import {
  prepareExpenseDerivedRead,
  type PreparedExpenseDerivedRead,
} from "~/domains/expense/server/repo/lookup";
import {
  rootSpendingCategoryJoins,
  rootSpendingCategoryKeySql,
  rootSpendingCategoryLabelSql,
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";
import {
  activeHouseholdMembersSql,
  buildExpenseContributionWeightsSql,
  checkDirtyExpenseContributions,
  hasGuestExpenseAttribution,
} from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { formatCount } from "~/lib/number-format";
import type { Database } from "~/server/db";
import {
  actualExpense,
  plannedExpense,
} from "~/server/db/computed/expense-aggregate-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  project,
  purchase,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import { recordEmojiByCode } from "~/server/entity-kernel/repo/entity-emoji";
import { constraintViolation } from "~/server/errors/app-error";
import { requestedIdsSql } from "~/server/generic/list/repo/declared-filters";

import {
  UNALLOCATED_TRADE_BUCKET,
  UNATTRIBUTED_BENEFICIARY_BUCKET,
  UNATTRIBUTED_FUNDER_BUCKET,
  UNATTRIBUTED_PROJECT_BUCKET,
  UNSPECIFIED_COST_TYPE_BUCKET,
  type ExpensePlotDimension,
  type ExpensePlotMetricId,
} from "../expense-drill";
import {
  MAX_EXPENSE_PIVOT_SQL_ROWS,
  materializeExpensePivotSeries,
  planExpensePivotTree,
  type ExpenseOtherCountLookup,
  type ExpenseOtherCountResult,
  type ExpenseOtherCountSpec,
  type ExpensePivotAggRow,
} from "../expense-pivot";
import { OTHER_BUCKET } from "../fold";
import {
  DIRECT_PARENT_BUCKET,
  UNATTRIBUTED_VENDOR_BUCKET,
} from "../money-reconcile";
import type { TimeSpine } from "../spine";
import type { PlotSourceContext, PlotSourceResult } from "../types";
import { runPurchasedWeightPlotSource } from "./purchased-weight";

export type ExpensePlotFilterInput = Omit<
  Pick<
    NonNullable<PlotSeriesRequest["filters"]>,
    | "spendingCategoryParent"
    | "spendingCategory"
    | "vendor"
    | "project"
    | "costType"
    | "lineKind"
    | "includeFuture"
    | "beneficiaries"
    | "funders"
    | "attributionRole"
    | "effectiveHouseholdSplit"
  >,
  "attributionRole"
> & {
  attributionRole?: "beneficiary" | "funder" | "both";
};

export interface PreparedExpenseAttribution {
  needBeneficiary: boolean;
  needFunder: boolean;
  beneficiaries?: readonly string[];
  funders?: readonly string[];
  effectiveHouseholdSplit: boolean;
  beneficiaryWeightsSql?: SQL;
  funderWeightsSql?: SQL;
}

export async function prepareExpenseAttribution(params: {
  db: Database;
  filters: ExpensePlotFilterInput | undefined;
  dimensions: readonly ExpensePlotDimension[];
  dateFrom?: string;
  dateTo?: string;
}): Promise<PreparedExpenseAttribution | undefined> {
  const { db, filters, dimensions, dateFrom, dateTo } = params;
  let needBeneficiary =
    dimensions.includes("beneficiary") ||
    Boolean(filters?.beneficiaries && filters.beneficiaries.length > 0);
  let needFunder =
    dimensions.includes("funder") ||
    Boolean(filters?.funders && filters.funders.length > 0);

  if (filters?.attributionRole === "both") {
    const [hasBenGuests, hasFunGuests] = await Promise.all([
      needBeneficiary
        ? Promise.resolve(true)
        : hasGuestExpenseAttribution(db, "beneficiary"),
      needFunder
        ? Promise.resolve(true)
        : hasGuestExpenseAttribution(db, "funder"),
    ]);
    if (hasBenGuests) needBeneficiary = true;
    if (hasFunGuests) needFunder = true;
    if (!needBeneficiary && !needFunder) return undefined;
  } else if (!needBeneficiary && !needFunder) {
    const defaultRole = filters?.attributionRole ?? "beneficiary";
    if (!(await hasGuestExpenseAttribution(db, defaultRole))) {
      return undefined;
    }
    if (defaultRole === "funder") needFunder = true;
    else needBeneficiary = true;
  }

  const effectiveHouseholdSplit = Boolean(filters?.effectiveHouseholdSplit);
  const scope = {
    ...(dateFrom ? { since: dateFrom } : {}),
    ...(dateTo ? { asOf: dateTo } : {}),
    includeFuture: Boolean(filters?.includeFuture),
  };
  const dirty = await checkDirtyExpenseContributions(db, scope);

  return {
    needBeneficiary,
    needFunder,
    beneficiaries: filters?.beneficiaries,
    funders: filters?.funders,
    effectiveHouseholdSplit,
    beneficiaryWeightsSql: needBeneficiary
      ? buildExpenseContributionWeightsSql({
          role: "beneficiary",
          scope,
          dirty,
          unattributedKey: UNATTRIBUTED_BENEFICIARY_BUCKET,
          unattributedLabel: "Unattributed",
        })
      : undefined,
    funderWeightsSql: needFunder
      ? buildExpenseContributionWeightsSql({
          role: "funder",
          scope,
          dirty,
          unattributedKey: UNATTRIBUTED_FUNDER_BUCKET,
          unattributedLabel: "Unknown funder",
        })
      : undefined,
  };
}

/**
 * Wraps `prepared` with sign-preserving, penny-exact attribution allocation
 * when attribution dimensions or filters are active.
 *
 * Uses Proportional Floor + Residual Interval Overlap over the complete
 * unscoped shares of each Expense (`prepared.unscopedAllocations`) BEFORE
 * applying `prepared.scope` (category/project/trade/costType) or party filters:
 *   1. Whole-expense party totals P_i are computed via largest-remainder over
 *      raw integer weights (matching `ExpenseContribution` penny-for-penny).
 *   2. Each cell starts at `base[j,i] = floor(|s_j| * |P_i| / |E|)` (>= 0).
 *   3. Row deficits `r_j = |s_j| - sum_i base[j,i]` and column deficits
 *      `c_i = |P_i| - sum_j base[j,i]` have equal total `R` and are matched by
 *      disjoint 1D interval overlap `[r_start, r_end) ∩ [c_start, c_end)`.
 *
 * Guarantees:
 * - Every share sums to `s_j`, every party sums to `P_i` (exact marginals).
 * - Every cell has the same sign as `E` (or 0): never manufactures negative
 *   credits from positive charges or vice versa.
 * - Category/project drill filters apply AFTER allocation so drilling each
 *   category sums back to the exact global party total.
 */
export function expenseAllocationRelationWithAttribution(
  prepared: Pick<
    ExpenseDerivedBatchRead,
    "allocations" | "unscopedAllocations" | "scope"
  >,
  attribution: PreparedExpenseAttribution | undefined,
): SQL {
  if (!attribution) {
    return prepared.allocations;
  }

  const householdKind = ledgerPartyKind.enum.household;
  const memberKind = ledgerPartyKind.enum.member;
  const effectiveMembersCte = attribution.effectiveHouseholdSplit
    ? sql`effective_members AS MATERIALIZED (${activeHouseholdMembersSql()}),`
    : sql``;

  const stage1 = attribution.needBeneficiary
    ? sql`
      b_weights AS (${attribution.beneficiaryWeightsSql!}),
      b_exp_totals AS (
        SELECT
          "expenseId",
          sum("attributedCents"::bigint)::bigint AS _exp_total,
          bool_or("attributedCents" IS NULL) AS _exp_unpriced
        FROM base_shares
        GROUP BY "expenseId"
      ),
      b_party_seed AS (
        SELECT
          et."expenseId",
          et._exp_total,
          et._exp_unpriced,
          coalesce(w."partyKey", ${UNATTRIBUTED_BENEFICIARY_BUCKET}) AS _party_key,
          coalesce(w."partyLabel", 'Unattributed') AS _party_label,
          w."partyKind" AS _party_kind,
          coalesce(w.weight::numeric, 1::numeric) AS _weight,
          sum(coalesce(w.weight::numeric, 1::numeric)) OVER (PARTITION BY et."expenseId") AS _total_weight
        FROM b_exp_totals et
        LEFT JOIN b_weights w ON w."expenseId" = et."expenseId"
      ),
      b_party_based AS (
        SELECT
          ps.*,
          CASE
            WHEN ps._exp_unpriced OR ps._exp_total = 0 THEN 0::bigint
            ELSE floor(abs(ps._exp_total)::numeric * ps._weight / ps._total_weight)::bigint
          END AS _p_base,
          CASE
            WHEN ps._exp_unpriced OR ps._exp_total = 0 THEN 0::numeric
            ELSE mod(abs(ps._exp_total)::numeric * ps._weight, ps._total_weight)
          END AS _p_rem
        FROM b_party_seed ps
      ),
      b_party_alloc AS (
        SELECT
          pb."expenseId",
          pb._exp_total,
          pb._exp_unpriced,
          pb._party_key,
          pb._party_label,
          pb._party_kind,
          CASE
            WHEN pb._exp_unpriced THEN NULL::bigint
            WHEN pb._exp_total = 0 THEN 0::bigint
            ELSE (pb._p_base + CASE WHEN pb._p_rank <= abs(pb._exp_total) - pb._p_assigned THEN 1 ELSE 0 END)::bigint
          END AS _abs_party_cents
        FROM (
          SELECT
            b.*,
            sum(b._p_base) OVER (PARTITION BY b."expenseId")::bigint AS _p_assigned,
            row_number() OVER (
              PARTITION BY b."expenseId"
              ORDER BY b._p_rem DESC, b._party_key ASC
            ) AS _p_rank
          FROM b_party_based b
        ) pb
      ),
      b_cells AS (
        SELECT
          s.*,
          pa._exp_total,
          pa._exp_unpriced,
          pa._party_key AS "beneficiaryKey",
          pa._party_label AS "beneficiaryLabel",
          pa._party_kind AS "beneficiaryKind",
          pa._abs_party_cents,
          CASE
            WHEN pa._exp_unpriced OR s."attributedCents" IS NULL THEN NULL::bigint
            WHEN pa._exp_total = 0 THEN 0::bigint
            ELSE floor(abs(s."attributedCents"::bigint)::numeric * pa._abs_party_cents::numeric / abs(pa._exp_total)::numeric)::bigint
          END AS _cell_base
        FROM base_shares s
        JOIN b_party_alloc pa ON pa."expenseId" = s."expenseId"
      ),
      b_row_deficits AS (
        SELECT
          "expenseId",
          _exp_share_idx,
          sum(_row_def) OVER (PARTITION BY "expenseId" ORDER BY _exp_share_idx)::bigint AS _r_end,
          (sum(_row_def) OVER (PARTITION BY "expenseId" ORDER BY _exp_share_idx) - _row_def)::bigint AS _r_start
        FROM (
          SELECT
            "expenseId",
            _exp_share_idx,
            CASE
              WHEN bool_or(_exp_unpriced) THEN 0::bigint
              ELSE (abs(max("attributedCents"::bigint))::bigint - sum(_cell_base))::bigint
            END AS _row_def
          FROM b_cells
          GROUP BY "expenseId", _exp_share_idx
        ) rd
      ),
      b_col_deficits AS (
        SELECT
          "expenseId",
          "beneficiaryKey",
          sum(_col_def) OVER (PARTITION BY "expenseId" ORDER BY "beneficiaryKey" ASC)::bigint AS _c_end,
          (sum(_col_def) OVER (PARTITION BY "expenseId" ORDER BY "beneficiaryKey" ASC) - _col_def)::bigint AS _c_start
        FROM (
          SELECT
            "expenseId",
            "beneficiaryKey",
            CASE
              WHEN bool_or(_exp_unpriced) THEN 0::bigint
              ELSE (max(_abs_party_cents) - sum(_cell_base))::bigint
            END AS _col_def
          FROM b_cells
          GROUP BY "expenseId", "beneficiaryKey"
        ) cd
      ),
      after_b AS (
        SELECT
          c._exp_share_idx,
          row_number() OVER (
            PARTITION BY c."expenseId"
            ORDER BY c._exp_share_idx, c."beneficiaryKey" ASC
          ) AS _stage1_exp_idx,
          c."expenseId",
          c."purchaseId",
          c."principalExpenseId",
          c."projectId",
          c."projectShortcode",
          c."projectName",
          c."productCategoryId",
          c."productCategoryShortcode",
          c."productCategoryName",
          c."productCategoryRemainder",
          c."spendingCategoryId",
          c."spendingCategoryShortcode",
          c."spendingCategoryName",
          c."sourceCents",
          CASE
            WHEN c._exp_unpriced OR c."attributedCents" IS NULL THEN NULL::bigint
            WHEN c._exp_total = 0 THEN 0::bigint
            ELSE (
              CASE WHEN c._exp_total < 0 THEN -1 ELSE 1 END
              * (c._cell_base + greatest(0::bigint, least(rd._r_end, cd._c_end) - greatest(rd._r_start, cd._c_start)))
            )::bigint
          END AS "attributedCents",
          c.basis,
          c.incomplete,
          c."categoryIncomplete",
          c.suggested,
          c.trade,
          c."costType",
          c."beneficiaryKey",
          c."beneficiaryLabel",
          c."beneficiaryKind"
        FROM b_cells c
        JOIN b_row_deficits rd
          ON rd."expenseId" = c."expenseId" AND rd._exp_share_idx = c._exp_share_idx
        JOIN b_col_deficits cd
          ON cd."expenseId" = c."expenseId" AND cd."beneficiaryKey" = c."beneficiaryKey"
      )
    `
    : sql`
      after_b AS (
        SELECT
          s._exp_share_idx,
          s._exp_share_idx AS _stage1_exp_idx,
          s."expenseId",
          s."purchaseId",
          s."principalExpenseId",
          s."projectId",
          s."projectShortcode",
          s."projectName",
          s."productCategoryId",
          s."productCategoryShortcode",
          s."productCategoryName",
          s."productCategoryRemainder",
          s."spendingCategoryId",
          s."spendingCategoryShortcode",
          s."spendingCategoryName",
          s."sourceCents",
          s."attributedCents"::bigint AS "attributedCents",
          s.basis,
          s.incomplete,
          s."categoryIncomplete",
          s.suggested,
          s.trade,
          s."costType",
          NULL::text AS "beneficiaryKey",
          NULL::text AS "beneficiaryLabel",
          NULL::text AS "beneficiaryKind"
        FROM base_shares s
      )
    `;

  const stage2 = attribution.needFunder
    ? sql`
      f_weights AS (${attribution.funderWeightsSql!}),
      f_exp_totals AS (
        SELECT
          "expenseId",
          sum("attributedCents"::bigint)::bigint AS _exp_total,
          bool_or("attributedCents" IS NULL) AS _exp_unpriced
        FROM after_b
        GROUP BY "expenseId"
      ),
      f_party_seed AS (
        SELECT
          et."expenseId",
          et._exp_total,
          et._exp_unpriced,
          coalesce(w."partyKey", ${UNATTRIBUTED_FUNDER_BUCKET}) AS _party_key,
          coalesce(w."partyLabel", 'Unknown funder') AS _party_label,
          w."partyKind" AS _party_kind,
          coalesce(w.weight::numeric, 1::numeric) AS _weight,
          sum(coalesce(w.weight::numeric, 1::numeric)) OVER (PARTITION BY et."expenseId") AS _total_weight
        FROM f_exp_totals et
        LEFT JOIN f_weights w ON w."expenseId" = et."expenseId"
      ),
      f_party_based AS (
        SELECT
          ps.*,
          CASE
            WHEN ps._exp_unpriced OR ps._exp_total = 0 THEN 0::bigint
            ELSE floor(abs(ps._exp_total)::numeric * ps._weight / ps._total_weight)::bigint
          END AS _p_base,
          CASE
            WHEN ps._exp_unpriced OR ps._exp_total = 0 THEN 0::numeric
            ELSE mod(abs(ps._exp_total)::numeric * ps._weight, ps._total_weight)
          END AS _p_rem
        FROM f_party_seed ps
      ),
      f_party_alloc AS (
        SELECT
          pb."expenseId",
          pb._exp_total,
          pb._exp_unpriced,
          pb._party_key,
          pb._party_label,
          pb._party_kind,
          CASE
            WHEN pb._exp_unpriced THEN NULL::bigint
            WHEN pb._exp_total = 0 THEN 0::bigint
            ELSE (pb._p_base + CASE WHEN pb._p_rank <= abs(pb._exp_total) - pb._p_assigned THEN 1 ELSE 0 END)::bigint
          END AS _abs_party_cents
        FROM (
          SELECT
            b.*,
            sum(b._p_base) OVER (PARTITION BY b."expenseId")::bigint AS _p_assigned,
            row_number() OVER (
              PARTITION BY b."expenseId"
              ORDER BY b._p_rem DESC, b._party_key ASC
            ) AS _p_rank
          FROM f_party_based b
        ) pb
      ),
      f_cells AS (
        SELECT
          s.*,
          pa._exp_total,
          pa._exp_unpriced,
          pa._party_key AS "funderKey",
          pa._party_label AS "funderLabel",
          pa._party_kind AS "funderKind",
          pa._abs_party_cents,
          CASE
            WHEN pa._exp_unpriced OR s."attributedCents" IS NULL THEN NULL::bigint
            WHEN pa._exp_total = 0 THEN 0::bigint
            ELSE floor(abs(s."attributedCents")::numeric * pa._abs_party_cents::numeric / abs(pa._exp_total)::numeric)::bigint
          END AS _cell_base
        FROM after_b s
        JOIN f_party_alloc pa ON pa."expenseId" = s."expenseId"
      ),
      f_row_deficits AS (
        SELECT
          "expenseId",
          _stage1_exp_idx,
          sum(_row_def) OVER (PARTITION BY "expenseId" ORDER BY _stage1_exp_idx)::bigint AS _r_end,
          (sum(_row_def) OVER (PARTITION BY "expenseId" ORDER BY _stage1_exp_idx) - _row_def)::bigint AS _r_start
        FROM (
          SELECT
            "expenseId",
            _stage1_exp_idx,
            CASE
              WHEN bool_or(_exp_unpriced) THEN 0::bigint
              ELSE (abs(max("attributedCents"))::bigint - sum(_cell_base))::bigint
            END AS _row_def
          FROM f_cells
          GROUP BY "expenseId", _stage1_exp_idx
        ) rd
      ),
      f_col_deficits AS (
        SELECT
          "expenseId",
          "funderKey",
          sum(_col_def) OVER (PARTITION BY "expenseId" ORDER BY "funderKey" ASC)::bigint AS _c_end,
          (sum(_col_def) OVER (PARTITION BY "expenseId" ORDER BY "funderKey" ASC) - _col_def)::bigint AS _c_start
        FROM (
          SELECT
            "expenseId",
            "funderKey",
            CASE
              WHEN bool_or(_exp_unpriced) THEN 0::bigint
              ELSE (max(_abs_party_cents) - sum(_cell_base))::bigint
            END AS _col_def
          FROM f_cells
          GROUP BY "expenseId", "funderKey"
        ) cd
      ),
      final_shares_raw AS (
        SELECT
          c._exp_share_idx,
          c."expenseId",
          c."purchaseId",
          c."principalExpenseId",
          c."projectId",
          c."projectShortcode",
          c."projectName",
          c."productCategoryId",
          c."productCategoryShortcode",
          c."productCategoryName",
          c."productCategoryRemainder",
          c."spendingCategoryId",
          c."spendingCategoryShortcode",
          c."spendingCategoryName",
          c."sourceCents",
          CASE
            WHEN c._exp_unpriced OR c."attributedCents" IS NULL THEN NULL::bigint
            WHEN c._exp_total = 0 THEN 0::bigint
            ELSE (
              CASE WHEN c._exp_total < 0 THEN -1 ELSE 1 END
              * (c._cell_base + greatest(0::bigint, least(rd._r_end, cd._c_end) - greatest(rd._r_start, cd._c_start)))
            )::bigint
          END AS "attributedCents",
          c.basis,
          c.incomplete,
          c."categoryIncomplete",
          c.suggested,
          c.trade,
          c."costType",
          c."beneficiaryKey",
          c."beneficiaryLabel",
          c."beneficiaryKind",
          c."funderKey",
          c."funderLabel",
          c."funderKind"
        FROM f_cells c
        JOIN f_row_deficits rd
          ON rd."expenseId" = c."expenseId" AND rd._stage1_exp_idx = c._stage1_exp_idx
        JOIN f_col_deficits cd
          ON cd."expenseId" = c."expenseId" AND cd."funderKey" = c."funderKey"
      )
    `
    : sql`
      final_shares_raw AS (
        SELECT
          s._exp_share_idx,
          s."expenseId",
          s."purchaseId",
          s."principalExpenseId",
          s."projectId",
          s."projectShortcode",
          s."projectName",
          s."productCategoryId",
          s."productCategoryShortcode",
          s."productCategoryName",
          s."productCategoryRemainder",
          s."spendingCategoryId",
          s."spendingCategoryShortcode",
          s."spendingCategoryName",
          s."sourceCents",
          s."attributedCents",
          s.basis,
          s.incomplete,
          s."categoryIncomplete",
          s.suggested,
          s.trade,
          s."costType",
          s."beneficiaryKey",
          s."beneficiaryLabel",
          s."beneficiaryKind",
          NULL::text AS "funderKey",
          NULL::text AS "funderLabel",
          NULL::text AS "funderKind"
        FROM after_b s
      )
    `;

  // Cell-level Household redistribution AFTER both raw attribution stages so
  // toggling `effectiveHouseholdSplit` never moves a guest cent across
  // categories or changes mixed-role totals.
  const redistributeHouseholdRoleSql = (
    inputAlias: string,
    outputAlias: string,
    prefix: string,
    role: "beneficiary" | "funder",
  ): SQL => {
    const kindCol =
      role === "beneficiary" ? `"beneficiaryKind"` : `"funderKind"`;
    const isBen = role === "beneficiary";
    return sql`
      ${sql.raw(`${prefix}_hh_rows`)} AS (
        SELECT
          row_number() OVER (
            PARTITION BY r."expenseId"
            ORDER BY r._exp_share_idx, coalesce(r."beneficiaryKey", ''), coalesce(r."funderKey", '')
          ) AS _hh_row_idx,
          sum(r."attributedCents") OVER (PARTITION BY r."expenseId")::bigint AS _hh_exp_total,
          bool_or(r."attributedCents" IS NULL) OVER (PARTITION BY r."expenseId") AS _hh_exp_unpriced,
          r.*
        FROM ${sql.raw(inputAlias)} r
        WHERE r.${sql.raw(kindCol)} = ${householdKind}
          AND EXISTS (SELECT 1 FROM effective_members)
      ),
      ${sql.raw(`${prefix}_hh_cells`)} AS (
        SELECT
          r.*,
          em._member_key,
          em._member_label,
          CASE
            WHEN r._hh_exp_unpriced THEN NULL::bigint
            WHEN r._hh_exp_total = 0 THEN 0::bigint
            ELSE (
              (abs(r._hh_exp_total) / em._member_count)
              + CASE WHEN em._member_rank <= (abs(r._hh_exp_total) % em._member_count) THEN 1 ELSE 0 END
            )::bigint
          END AS _abs_member_cents,
          CASE
            WHEN r._hh_exp_unpriced OR r."attributedCents" IS NULL THEN NULL::bigint
            WHEN r._hh_exp_total = 0 THEN 0::bigint
            ELSE floor(
              abs(r."attributedCents")::numeric
              * (
                (abs(r._hh_exp_total) / em._member_count)
                + CASE WHEN em._member_rank <= (abs(r._hh_exp_total) % em._member_count) THEN 1 ELSE 0 END
              )::numeric
              / abs(r._hh_exp_total)::numeric
            )::bigint
          END AS _cell_base
        FROM ${sql.raw(`${prefix}_hh_rows`)} r
        CROSS JOIN effective_members em
      ),
      ${sql.raw(`${prefix}_hh_row_def`)} AS (
        SELECT
          "expenseId",
          _hh_row_idx,
          sum(_row_def) OVER (PARTITION BY "expenseId" ORDER BY _hh_row_idx)::bigint AS _r_end,
          (sum(_row_def) OVER (PARTITION BY "expenseId" ORDER BY _hh_row_idx) - _row_def)::bigint AS _r_start
        FROM (
          SELECT
            "expenseId",
            _hh_row_idx,
            CASE
              WHEN bool_or(_hh_exp_unpriced) THEN 0::bigint
              ELSE (abs(max("attributedCents"))::bigint - sum(_cell_base))::bigint
            END AS _row_def
          FROM ${sql.raw(`${prefix}_hh_cells`)}
          GROUP BY "expenseId", _hh_row_idx
        ) rd
      ),
      ${sql.raw(`${prefix}_hh_col_def`)} AS (
        SELECT
          "expenseId",
          _member_key,
          sum(_col_def) OVER (PARTITION BY "expenseId" ORDER BY _member_key ASC)::bigint AS _c_end,
          (sum(_col_def) OVER (PARTITION BY "expenseId" ORDER BY _member_key ASC) - _col_def)::bigint AS _c_start
        FROM (
          SELECT
            "expenseId",
            _member_key,
            CASE
              WHEN bool_or(_hh_exp_unpriced) THEN 0::bigint
              ELSE (max(_abs_member_cents) - sum(_cell_base))::bigint
            END AS _col_def
          FROM ${sql.raw(`${prefix}_hh_cells`)}
          GROUP BY "expenseId", _member_key
        ) cd
      ),
      ${sql.raw(`${prefix}_combined`)} AS (
        SELECT
          r._exp_share_idx,
          r."expenseId",
          r."purchaseId",
          r."principalExpenseId",
          r."projectId",
          r."projectShortcode",
          r."projectName",
          r."productCategoryId",
          r."productCategoryShortcode",
          r."productCategoryName",
          r."productCategoryRemainder",
          r."spendingCategoryId",
          r."spendingCategoryShortcode",
          r."spendingCategoryName",
          r."sourceCents",
          r."attributedCents",
          r.basis,
          r.incomplete,
          r."categoryIncomplete",
          r.suggested,
          r.trade,
          r."costType",
          r."beneficiaryKey",
          r."beneficiaryLabel",
          r."beneficiaryKind",
          r."funderKey",
          r."funderLabel",
          r."funderKind"
        FROM ${sql.raw(inputAlias)} r
        WHERE r.${sql.raw(kindCol)} IS DISTINCT FROM ${householdKind}
           OR NOT EXISTS (SELECT 1 FROM effective_members)
        UNION ALL
        SELECT
          c._exp_share_idx,
          c."expenseId",
          c."purchaseId",
          c."principalExpenseId",
          c."projectId",
          c."projectShortcode",
          c."projectName",
          c."productCategoryId",
          c."productCategoryShortcode",
          c."productCategoryName",
          c."productCategoryRemainder",
          c."spendingCategoryId",
          c."spendingCategoryShortcode",
          c."spendingCategoryName",
          c."sourceCents",
          CASE
            WHEN c._hh_exp_unpriced OR c."attributedCents" IS NULL THEN NULL::bigint
            WHEN c._hh_exp_total = 0 THEN 0::bigint
            ELSE (
              CASE WHEN c._hh_exp_total < 0 THEN -1 ELSE 1 END
              * (c._cell_base + greatest(0::bigint, least(rd._r_end, cd._c_end) - greatest(rd._r_start, cd._c_start)))
            )::bigint
          END AS "attributedCents",
          c.basis,
          c.incomplete,
          c."categoryIncomplete",
          c.suggested,
          c.trade,
          c."costType",
          ${isBen ? sql`c._member_key` : sql`c."beneficiaryKey"`} AS "beneficiaryKey",
          ${isBen ? sql`c._member_label` : sql`c."beneficiaryLabel"`} AS "beneficiaryLabel",
          ${isBen ? sql`${memberKind}::text` : sql`c."beneficiaryKind"`} AS "beneficiaryKind",
          ${isBen ? sql`c."funderKey"` : sql`c._member_key`} AS "funderKey",
          ${isBen ? sql`c."funderLabel"` : sql`c._member_label`} AS "funderLabel",
          ${isBen ? sql`c."funderKind"` : sql`${memberKind}::text`} AS "funderKind"
        FROM ${sql.raw(`${prefix}_hh_cells`)} c
        JOIN ${sql.raw(`${prefix}_hh_row_def`)} rd
          ON rd."expenseId" = c."expenseId" AND rd._hh_row_idx = c._hh_row_idx
        JOIN ${sql.raw(`${prefix}_hh_col_def`)} cd
          ON cd."expenseId" = c."expenseId" AND cd._member_key = c._member_key
      ),
      ${sql.raw(outputAlias)} AS (
        SELECT
          _exp_share_idx,
          "expenseId",
          "purchaseId",
          "principalExpenseId",
          "projectId",
          "projectShortcode",
          "projectName",
          "productCategoryId",
          "productCategoryShortcode",
          "productCategoryName",
          "productCategoryRemainder",
          "spendingCategoryId",
          "spendingCategoryShortcode",
          "spendingCategoryName",
          "sourceCents",
          CASE
            WHEN bool_or("attributedCents" IS NULL) THEN NULL::bigint
            ELSE sum("attributedCents")::bigint
          END AS "attributedCents",
          basis,
          bool_or(incomplete) AS incomplete,
          bool_or("categoryIncomplete") AS "categoryIncomplete",
          bool_or(suggested) AS suggested,
          trade,
          "costType",
          "beneficiaryKey",
          min("beneficiaryLabel") AS "beneficiaryLabel",
          min("beneficiaryKind") AS "beneficiaryKind",
          "funderKey",
          min("funderLabel") AS "funderLabel",
          min("funderKind") AS "funderKind"
        FROM ${sql.raw(`${prefix}_combined`)}
        GROUP BY
          _exp_share_idx,
          "expenseId",
          "purchaseId",
          "principalExpenseId",
          "projectId",
          "projectShortcode",
          "projectName",
          "productCategoryId",
          "productCategoryShortcode",
          "productCategoryName",
          "productCategoryRemainder",
          "spendingCategoryId",
          "spendingCategoryShortcode",
          "spendingCategoryName",
          "sourceCents",
          basis,
          trade,
          "costType",
          "beneficiaryKey",
          "funderKey"
      )
    `;
  };

  let effectiveStage = sql``;
  let finalAlias = "final_shares_raw";
  if (attribution.effectiveHouseholdSplit) {
    const stages: SQL[] = [];
    if (attribution.needBeneficiary) {
      stages.push(
        redistributeHouseholdRoleSql(
          finalAlias,
          "final_shares_eff_b",
          "eff_b",
          "beneficiary",
        ),
      );
      finalAlias = "final_shares_eff_b";
    }
    if (attribution.needFunder) {
      stages.push(
        redistributeHouseholdRoleSql(
          finalAlias,
          "final_shares_eff_f",
          "eff_f",
          "funder",
        ),
      );
      finalAlias = "final_shares_eff_f";
    }
    if (stages.length > 0) {
      effectiveStage = sql`, ${sql.join(stages, sql`, `)}`;
    }
  }

  const filterConds: SQL[] = [];
  const guestKind = ledgerPartyKind.enum.guest;
  if (prepared.scope) {
    const scopeCond = expenseAllocationScopeConditionSql("fs", prepared.scope);
    if (scopeCond) filterConds.push(scopeCond);
  }
  if (attribution.needBeneficiary) {
    filterConds.push(sql`fs."beneficiaryKind" IS DISTINCT FROM ${guestKind}`);
  }
  if (attribution.needFunder) {
    filterConds.push(sql`fs."funderKind" IS DISTINCT FROM ${guestKind}`);
  }
  if (attribution.beneficiaries && attribution.beneficiaries.length > 0) {
    filterConds.push(
      sql`fs."beneficiaryKey" = ANY(${textArrayParam(attribution.beneficiaries)})`,
    );
  }
  if (attribution.funders && attribution.funders.length > 0) {
    filterConds.push(
      sql`fs."funderKey" = ANY(${textArrayParam(attribution.funders)})`,
    );
  }
  const whereClause =
    filterConds.length > 0
      ? sql`WHERE ${sql.join(filterConds, sql` AND `)}`
      : sql``;

  return sql`(
    WITH ${effectiveMembersCte} base_shares AS (
      SELECT
        row_number() OVER (
          PARTITION BY allocation."expenseId"
          ORDER BY
            coalesce(allocation."principalExpenseId"::text, ''),
            coalesce(allocation."projectId"::text, ''),
            coalesce(allocation."spendingCategoryId"::text, ''),
            coalesce(allocation."productCategoryId"::text, ''),
            coalesce(allocation."productCategoryRemainder", ''),
            coalesce(allocation."costType", ''),
            coalesce(allocation.trade, ''),
            allocation.basis
        ) AS _exp_share_idx,
        allocation.*
      FROM ${prepared.unscopedAllocations}
    ),
    ${stage1},
    ${stage2}${effectiveStage}
    SELECT fs.*
    FROM ${sql.raw(finalAlias)} fs
    ${whereClause}
  ) allocation`;
}

export type ResolvedExpenseCategoryScope =
  | { kind: "none" }
  | {
      kind: "category";
      shortcode: NonNullable<ExpensePlotFilterInput["spendingCategory"]>;
      /**
       * True when `spendingCategory` narrowed strictly inside `spendingCategoryParent`,
       * false when `spendingCategoryParent` itself is the effective scope (or when only
       * one category filter was supplied).
       */
      narrowedFromParent: boolean;
    }
  | { kind: "empty" };

/**
 * Resolve the hierarchical intersection of `spendingCategoryParent` and
 * `spendingCategory` against the live `SpendingCategory` tree so chart, pivot,
 * sparklines, drills, and rows share one exact scope.
 */
export async function resolveExpenseCategoryScope(
  db: Database,
  f: ExpensePlotFilterInput | undefined,
): Promise<ResolvedExpenseCategoryScope> {
  const parent = f?.spendingCategoryParent;
  const child = f?.spendingCategory;
  if (!parent && !child) {
    return { kind: "none" };
  }
  if (parent && !child) {
    return { kind: "category", shortcode: parent, narrowedFromParent: false };
  }
  if (!parent && child) {
    return { kind: "category", shortcode: child, narrowedFromParent: false };
  }
  if (parent === child) {
    return { kind: "category", shortcode: parent!, narrowedFromParent: false };
  }

  const [row] = await getDb(db)
    .select({
      childInParent: sql<boolean>`EXISTS (
        SELECT 1 FROM ${spendingCategory} c
        WHERE c.shortcode = ${child!}
          AND ${notDeleted("c")}
          AND c.id IN ${requestedIdsSql("spendingCategory", [parent!], true)}
      )`,
      parentInChild: sql<boolean>`EXISTS (
        SELECT 1 FROM ${spendingCategory} p
        WHERE p.shortcode = ${parent!}
          AND ${notDeleted("p")}
          AND p.id IN ${requestedIdsSql("spendingCategory", [child!], true)}
      )`,
    })
    .from(sql`(SELECT 1) _category_scope`);

  if (row?.childInParent) {
    return { kind: "category", shortcode: child!, narrowedFromParent: true };
  }
  if (row?.parentInChild) {
    return { kind: "category", shortcode: parent!, narrowedFromParent: false };
  }
  return { kind: "empty" };
}

export function buildExpensePlotFilters(
  f: ExpensePlotFilterInput | undefined,
  dateFrom: string,
  dateTo: string,
  resolvedCategoryScope?: ResolvedExpenseCategoryScope,
): ExpenseFilters {
  const filters: ExpenseFilters = {
    dateFrom,
    dateTo,
    future: f?.includeFuture ? undefined : false,
  };
  if (resolvedCategoryScope) {
    if (resolvedCategoryScope.kind === "category") {
      filters.spendingCategoryId = resolvedCategoryScope.shortcode;
      filters.includeSubSpendingCategories = true;
    }
  } else {
    const category = f?.spendingCategory ?? f?.spendingCategoryParent;
    if (category) {
      filters.spendingCategoryId = category;
      filters.includeSubSpendingCategories = true;
    }
  }
  if (f?.vendor) filters.vendorId = f.vendor;
  if (f?.project) {
    filters.projectId = f.project;
    filters.includeSubProjects = true;
  }
  if (f?.costType) {
    filters.costType = f.costType as ExpenseFilters["costType"];
  }
  if (f?.lineKind) {
    filters.lineKind = f.lineKind as ExpenseFilters["lineKind"];
  }
  return filters;
}

/** Canonical SQL bucket key matching `spine.ts` (`YYYY-MM` or ISO Monday / day `YYYY-MM-DD`). */
function expensePlotBucketExpr(granularity: PlotGranularity): SQL<string> {
  if (granularity === "month") {
    return sql<string>`to_char(${expense.date}, 'YYYY-MM')`;
  }
  if (granularity === "week") {
    return sql<string>`to_char(date_trunc(${granularity}::text, ${expense.date}::timestamp), 'YYYY-MM-DD')`;
  }
  return sql<string>`to_char(${expense.date}, 'YYYY-MM-DD')`;
}

/** Allocation-grain sign predicate matching `grossCents` / `creditsCents` aggregations. */
export function expenseMetricSignCondition(
  metric: ExpensePlotMetricId,
): SQL | undefined {
  if (metric === "expense.spending_gross") {
    return sql`(allocation."attributedCents"::bigint > 0 AND (${actualExpense()} OR ${plannedExpense()}))`;
  }
  if (metric === "expense.spending_credits") {
    return sql`(allocation."attributedCents"::bigint < 0)`;
  }
  return undefined;
}

/** Direct child membership + labels for a category breakdown scoped to a parent. */
function categoryChildren(parentCode: string) {
  return sql`(
    WITH RECURSIVE children(id, parent_id, bucket, bucket_label, visited) AS (
      SELECT c.id, c."parentId", ${DIRECT_PARENT_BUCKET}::text, ('Direct ' || c.name)::text, ARRAY[c.id]
      FROM ${spendingCategory} c
      WHERE c.shortcode = ${parentCode} AND ${notDeleted("c")}
      UNION ALL
      SELECT c.id, c."parentId",
        CASE WHEN children.bucket = ${DIRECT_PARENT_BUCKET} THEN c.shortcode ELSE children.bucket END,
        CASE WHEN children.bucket = ${DIRECT_PARENT_BUCKET} THEN c.name ELSE children.bucket_label END,
        children.visited || c.id
      FROM ${spendingCategory} c
      JOIN children ON children.id = c."parentId"
      WHERE ${notDeleted("c")} AND NOT c.id = ANY(children.visited)
    )
    SELECT id, bucket, bucket_label FROM children
  ) plot_category_children`;
}

interface ExpenseDimensionSqlExpr {
  keyExpr: SQL<string>;
  labelExpr: SQL<string>;
}

const plotChargeAlias = alias(purchase, "plotCharge");

function expenseDimensionSql(
  dimension: ExpensePlotDimension,
  options?: { categoryParent?: string },
): ExpenseDimensionSqlExpr {
  if (dimension === "spendingCategory") {
    if (options?.categoryParent) {
      return {
        keyExpr: sql<string>`CASE
          WHEN allocation.basis = ${expenseLineKindSchema.enum.unclassified} THEN ${UNCLASSIFIED_BUCKET}
          WHEN plot_category_children.bucket IS NULL THEN ${UNCATEGORIZED_BUCKET}
          ELSE plot_category_children.bucket END`,
        labelExpr: sql<string>`CASE
          WHEN allocation.basis = ${expenseLineKindSchema.enum.unclassified} THEN 'Unclassified'
          WHEN plot_category_children.bucket IS NULL THEN 'Uncategorized'
          ELSE plot_category_children.bucket_label END`,
      };
    }
    return {
      keyExpr: rootSpendingCategoryKeySql,
      labelExpr: rootSpendingCategoryLabelSql,
    };
  }
  if (dimension === "vendor") {
    return {
      keyExpr: sql<string>`coalesce(${vendor.shortcode}, ${UNATTRIBUTED_VENDOR_BUCKET})`,
      labelExpr: sql<string>`coalesce(${vendor.name}, 'No vendor')`,
    };
  }
  if (dimension === "project") {
    return {
      keyExpr: sql<string>`coalesce(${project.shortcode}, ${UNATTRIBUTED_PROJECT_BUCKET})`,
      labelExpr: sql<string>`coalesce(${project.name}, 'No project')`,
    };
  }
  if (dimension === "costType") {
    return {
      keyExpr: sql<string>`coalesce(allocation."costType", ${UNSPECIFIED_COST_TYPE_BUCKET})`,
      labelExpr: sql<string>`coalesce(allocation."costType", 'Unspecified')`,
    };
  }
  if (dimension === "beneficiary") {
    return {
      keyExpr: sql<string>`coalesce(allocation."beneficiaryKey", ${UNATTRIBUTED_BENEFICIARY_BUCKET})`,
      labelExpr: sql<string>`coalesce(allocation."beneficiaryLabel", 'Unattributed')`,
    };
  }
  if (dimension === "funder") {
    return {
      keyExpr: sql<string>`coalesce(allocation."funderKey", ${UNATTRIBUTED_FUNDER_BUCKET})`,
      labelExpr: sql<string>`coalesce(allocation."funderLabel", 'Unknown funder')`,
    };
  }
  return {
    keyExpr: sql<string>`coalesce(allocation.trade, ${UNALLOCATED_TRADE_BUCKET})`,
    labelExpr: sql<string>`coalesce(allocation.trade, 'Unallocated')`,
  };
}

/** Apply all joins needed by a set of expense plot dimensions (each table joined at most once). */
export function applyExpenseDimensionJoins<
  TQuery extends {
    leftJoin: (...args: never[]) => TQuery;
  },
>(
  base: TQuery,
  dimensions: readonly ExpensePlotDimension[],
  options?: { categoryParent?: string },
): TQuery {
  const join = (q: TQuery, table: unknown, on: SQL | undefined): TQuery =>
    (q.leftJoin as (t: unknown, cond: SQL | undefined) => TQuery)(table, on);
  const dimSet = new Set(dimensions);
  let query = base;
  if (dimSet.has("spendingCategory")) {
    if (options?.categoryParent) {
      query = join(
        query,
        categoryChildren(options.categoryParent),
        sql`plot_category_children.id = allocation."spendingCategoryId"`,
      );
    } else {
      query = join(
        query,
        rootSpendingCategoryJoins.roots.table,
        rootSpendingCategoryJoins.roots.on,
      );
      query = join(
        query,
        rootSpendingCategoryJoins.root.table,
        rootSpendingCategoryJoins.root.on,
      );
    }
  }
  if (dimSet.has("vendor")) {
    query = join(
      query,
      plotChargeAlias,
      and(
        eq(expense.purchaseId, plotChargeAlias.id),
        notDeleted(plotChargeAlias),
      ),
    );
    query = join(
      query,
      vendor,
      and(eq(plotChargeAlias.vendorId, vendor.id), notDeleted(vendor)),
    );
  }
  if (dimSet.has("project")) {
    query = join(
      query,
      project,
      and(sql`${project.id} = allocation."projectId"`, notDeleted(project)),
    );
  }
  return query;
}

/** SQL condition matching a single path segment (including exact `Other` complement). */
export function expensePathSegmentConditionSql(
  segment: {
    dimension: ExpensePlotDimension;
    key: string;
    excludedKeys?: readonly string[];
  },
  options?: { categoryParent?: string },
): SQL {
  const { keyExpr } = expenseDimensionSql(segment.dimension, options);
  if (segment.key === OTHER_BUCKET) {
    const excluded = segment.excludedKeys ?? [];
    if (excluded.length === 0) return sql`false`;
    return sql`NOT (${keyExpr} = ANY(${textArrayParam(excluded)}))`;
  }
  return sql`${keyExpr} = ${segment.key}`;
}

function pivotSourceSubquery(
  db: Database,
  prepared: ExpenseDerivedBatchRead,
  dimensions: readonly ExpensePlotDimension[],
  bucketExpr: SQL<string>,
  where: SQL | undefined,
  categoryParent?: string,
  attribution?: PreparedExpenseAttribution,
) {
  const d0 = dimensions[0]
    ? expenseDimensionSql(dimensions[0], { categoryParent })
    : null;
  const d1 = dimensions[1]
    ? expenseDimensionSql(dimensions[1], { categoryParent })
    : null;
  const d2 = dimensions[2]
    ? expenseDimensionSql(dimensions[2], { categoryParent })
    : null;

  const allocations = expenseAllocationRelationWithAttribution(
    prepared,
    attribution,
  );

  const base = getDb(db)
    .select({
      bucketKey: bucketExpr.as("bucketKey"),
      expenseId: sql<string>`${expense.id}`.as("expenseId"),
      expenseCost: sql<number | null>`${expense.cost}`.as("expenseCost"),
      expenseFuture: sql<boolean>`${expense.future}`.as("expenseFuture"),
      attributedCents: sql<number>`allocation."attributedCents"::bigint`.as(
        "attributedCents",
      ),
      suggested: sql<boolean | null>`allocation.suggested`.as("suggested"),
      k0: (d0 ? d0.keyExpr : sql<string | null>`null::text`).as("k0"),
      l0: (d0 ? d0.labelExpr : sql<string | null>`null::text`).as("l0"),
      k1: (d1 ? d1.keyExpr : sql<string | null>`null::text`).as("k1"),
      l1: (d1 ? d1.labelExpr : sql<string | null>`null::text`).as("l1"),
      k2: (d2 ? d2.keyExpr : sql<string | null>`null::text`).as("k2"),
      l2: (d2 ? d2.labelExpr : sql<string | null>`null::text`).as("l2"),
    })
    .from(expense)
    .innerJoin(allocations, sql`allocation."expenseId" = ${expense.id}`)
    .$dynamic();

  return applyExpenseDimensionJoins(base, dimensions, { categoryParent })
    .where(and(where, isNotNull(expense.date)))
    .as("pivot_src");
}

function pivotAggFieldsFromSubquery() {
  return {
    grossCents:
      sql<number>`coalesce(sum(pivot_src."attributedCents") filter (where pivot_src."attributedCents" > 0 and (pivot_src."expenseFuture" = false or pivot_src."expenseFuture" = true)), 0)::bigint`
        .mapWith(Number)
        .as("grossCents"),
    creditsCents:
      sql<number>`coalesce(-sum(pivot_src."attributedCents") filter (where pivot_src."attributedCents" < 0), 0)::bigint`
        .mapWith(Number)
        .as("creditsCents"),
    netCents: sql<number>`coalesce(sum(pivot_src."attributedCents"), 0)::bigint`
      .mapWith(Number)
      .as("netCents"),
    // Null when no share of the group is a suggestion.
    suggestedGrossCents: sql<
      number | null
    >`(sum(greatest(coalesce(pivot_src."attributedCents", 0), 0)) filter (where pivot_src.suggested))::bigint`.as(
      "suggestedGrossCents",
    ),
    suggestedCreditsCents: sql<
      number | null
    >`(sum(greatest(-coalesce(pivot_src."attributedCents", 0), 0)) filter (where pivot_src.suggested))::bigint`.as(
      "suggestedCreditsCents",
    ),
    grossCount:
      sql<number>`count(distinct pivot_src."expenseId") filter (where pivot_src."attributedCents" > 0 and (pivot_src."expenseFuture" = false or pivot_src."expenseFuture" = true))::int`
        .mapWith(Number)
        .as("grossCount"),
    creditsCount:
      sql<number>`count(distinct pivot_src."expenseId") filter (where pivot_src."attributedCents" < 0)::int`
        .mapWith(Number)
        .as("creditsCount"),
    netCount: sql<number>`count(distinct pivot_src."expenseId")::int`
      .mapWith(Number)
      .as("netCount"),
    unpricedCount:
      sql<number>`count(distinct pivot_src."expenseId") filter (where pivot_src."expenseCost" IS NULL)::int`
        .mapWith(Number)
        .as("unpricedCount"),
    futureCount:
      sql<number>`count(distinct pivot_src."expenseId") filter (where pivot_src."expenseFuture" = true)::int`
        .mapWith(Number)
        .as("futureCount"),
  };
}

function buildExpensePivotQuery(
  db: Database,
  prepared: ExpenseDerivedBatchRead,
  dimensions: readonly ExpensePlotDimension[],
  bucketExpr: SQL<string>,
  where: SQL | undefined,
  categoryParent?: string,
  previous = false,
  attribution?: PreparedExpenseAttribution,
) {
  const src = pivotSourceSubquery(
    db,
    prepared,
    dimensions,
    bucketExpr,
    where,
    categoryParent,
    attribution,
  );

  const depthExpr =
    dimensions.length === 0
      ? sql<number>`0::int`.mapWith(Number)
      : dimensions.length === 1
        ? sql<number>`(CASE WHEN GROUPING(pivot_src."k0") = 0 THEN 1 ELSE 0 END)::int`.mapWith(
            Number,
          )
        : dimensions.length === 2
          ? sql<number>`(CASE WHEN GROUPING(pivot_src."k1") = 0 THEN 2 WHEN GROUPING(pivot_src."k0") = 0 THEN 1 ELSE 0 END)::int`.mapWith(
              Number,
            )
          : sql<number>`(CASE WHEN GROUPING(pivot_src."k2") = 0 THEN 3 WHEN GROUPING(pivot_src."k1") = 0 THEN 2 WHEN GROUPING(pivot_src."k0") = 0 THEN 1 ELSE 0 END)::int`.mapWith(
              Number,
            );

  const groupingSets =
    dimensions.length === 0
      ? sql`GROUPING SETS ((pivot_src."bucketKey"), ())`
      : dimensions.length === 1
        ? sql`GROUPING SETS (
            (pivot_src."bucketKey"),
            (),
            (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0"),
            (pivot_src."k0", pivot_src."l0")
          )`
        : dimensions.length === 2
          ? sql`GROUPING SETS (
              (pivot_src."bucketKey"),
              (),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0"),
              (pivot_src."k0", pivot_src."l0"),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1"),
              (pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1")
            )`
          : sql`GROUPING SETS (
              (pivot_src."bucketKey"),
              (),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0"),
              (pivot_src."k0", pivot_src."l0"),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1"),
              (pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1"),
              (pivot_src."bucketKey", pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1", pivot_src."k2", pivot_src."l2"),
              (pivot_src."k0", pivot_src."l0", pivot_src."k1", pivot_src."l1", pivot_src."k2", pivot_src."l2")
            )`;

  return getDb(db)
    .select({
      previous: sql<boolean>`${previous}::boolean`.as("previous"),
      depth: depthExpr.as("depth"),
      bucketKey: sql<
        string | null
      >`CASE WHEN GROUPING(pivot_src."bucketKey") = 1 THEN NULL ELSE pivot_src."bucketKey" END`.as(
        "bucketKey",
      ),
      k0: (dimensions.length > 0
        ? sql<string | null>`pivot_src."k0"`
        : sql<null>`null::text`
      ).as("k0"),
      l0: (dimensions.length > 0
        ? sql<string | null>`pivot_src."l0"`
        : sql<null>`null::text`
      ).as("l0"),
      k1: (dimensions.length > 1
        ? sql<string | null>`pivot_src."k1"`
        : sql<null>`null::text`
      ).as("k1"),
      l1: (dimensions.length > 1
        ? sql<string | null>`pivot_src."l1"`
        : sql<null>`null::text`
      ).as("l1"),
      k2: (dimensions.length > 2
        ? sql<string | null>`pivot_src."k2"`
        : sql<null>`null::text`
      ).as("k2"),
      l2: (dimensions.length > 2
        ? sql<string | null>`pivot_src."l2"`
        : sql<null>`null::text`
      ).as("l2"),
      ...pivotAggFieldsFromSubquery(),
    })
    .from(src)
    .groupBy(groupingSets);
}

type RawPivotRow = {
  depth: number;
  bucketKey: string | null;
  k0: string | null;
  l0: string | null;
  k1: string | null;
  l1: string | null;
  k2: string | null;
  l2: string | null;
  grossCents: number;
  creditsCents: number;
  netCents: number;
  suggestedGrossCents: number | null;
  suggestedCreditsCents: number | null;
  grossCount: number;
  creditsCount: number;
  netCount: number;
  unpricedCount: number;
  futureCount: number;
};

function toPivotAggRows(rows: readonly RawPivotRow[]): ExpensePivotAggRow[] {
  return rows.map((row) => {
    const keys: string[] = [];
    const labels: string[] = [];
    if (row.depth >= 1 && row.k0 !== null) {
      keys.push(row.k0);
      labels.push(row.l0 ?? row.k0);
    }
    if (row.depth >= 2 && row.k1 !== null) {
      keys.push(row.k1);
      labels.push(row.l1 ?? row.k1);
    }
    if (row.depth >= 3 && row.k2 !== null) {
      keys.push(row.k2);
      labels.push(row.l2 ?? row.k2);
    }
    return {
      depth: row.depth,
      bucketKey: row.bucketKey,
      keys,
      labels,
      grossCents: Number(row.grossCents),
      creditsCents: Number(row.creditsCents),
      netCents: Number(row.netCents),
      ...(row.suggestedGrossCents != null && {
        suggested: {
          grossCents: Number(row.suggestedGrossCents),
          creditsCents: Number(row.suggestedCreditsCents),
        },
      }),
      grossCount: Number(row.grossCount),
      creditsCount: Number(row.creditsCount),
      netCount: Number(row.netCount),
      unpricedCount: Number(row.unpricedCount),
      futureCount: Number(row.futureCount),
    };
  });
}

async function queryExactOtherCounts(params: {
  db: Database;
  derivedRead: PreparedExpenseDerivedRead;
  scopeCond: SQL | undefined;
  dimensions: readonly ExpensePlotDimension[];
  specs: readonly ExpenseOtherCountSpec[];
  metric: ExpensePlotMetricId;
  bucketExpr: SQL<string>;
  spine: TimeSpine;
  categoryParent?: string;
  attribution?: PreparedExpenseAttribution;
}): Promise<ExpenseOtherCountLookup> {
  const {
    db,
    derivedRead,
    scopeCond,
    dimensions,
    specs,
    metric,
    bucketExpr,
    spine,
    categoryParent,
    attribution,
  } = params;
  if (specs.length === 0) return new Map();

  const { rows } = await executeExpenseDerivedBatch(
    db,
    derivedRead,
    (prepared) => ({
      rows: buildBatchedOtherCountsQuery({
        db,
        prepared,
        dimensions,
        specs,
        bucketExpr,
        where: and(derivedRead.where, scopeCond),
        categoryParent,
        attribution,
      }),
    }),
  );

  const lookup = new Map<string, ExpenseOtherCountResult>();
  for (const spec of specs) {
    lookup.set(spec.otherId, {
      totalCount: 0,
      bucketCounts: Array<number>(spine.buckets.length).fill(0),
      grossCents: 0,
      creditsCents: 0,
      unpricedCount: 0,
      bucketUnpricedCounts: Array<number>(spine.buckets.length).fill(0),
      bucketFutureCounts: Array<number>(spine.buckets.length).fill(0),
    });
  }

  for (const row of rows) {
    const entry = lookup.get(row.otherId);
    if (!entry) continue;
    const cnt =
      metric === "expense.spending_gross"
        ? Number(row.grossCount)
        : metric === "expense.spending_credits"
          ? Number(row.creditsCount)
          : Number(row.netCount);
    if (row.bucketKey === null) {
      entry.totalCount = cnt;
      entry.grossCents = Number(row.grossCents);
      entry.creditsCents = Number(row.creditsCents);
      entry.unpricedCount = Number(row.unpricedCount);
    } else {
      const idx = spine.indexByKey.get(row.bucketKey);
      if (idx !== undefined) {
        entry.bucketCounts[idx] = cnt;
        entry.bucketUnpricedCounts![idx] = Number(row.unpricedCount);
        entry.bucketFutureCounts![idx] = Number(row.futureCount);
      }
    }
  }

  return lookup;
}

function buildBatchedOtherCountsQuery(params: {
  db: Database;
  prepared: ExpenseDerivedBatchRead;
  dimensions: readonly ExpensePlotDimension[];
  specs: readonly ExpenseOtherCountSpec[];
  bucketExpr: SQL<string>;
  where: SQL | undefined;
  categoryParent?: string;
  attribution?: PreparedExpenseAttribution;
}) {
  const {
    db,
    prepared,
    dimensions,
    specs,
    bucketExpr,
    where,
    categoryParent,
    attribution,
  } = params;
  const specPayload = specs.map((spec) => ({
    other_id: spec.otherId,
    depth: spec.prefix.length,
    p0: spec.prefix[0]?.key ?? null,
    p1: spec.prefix[1]?.key ?? null,
    excluded: [...spec.excludedKeys],
  }));

  const src = pivotSourceSubquery(
    db,
    prepared,
    dimensions,
    bucketExpr,
    where,
    categoryParent,
    attribution,
  );

  const specTable = sql`jsonb_to_recordset(${JSON.stringify(specPayload)}::jsonb) AS other_spec(other_id text, depth int, p0 text, p1 text, excluded text[])`;
  const joinCond = sql`(
    (other_spec.depth = 0 AND cardinality(other_spec.excluded) > 0 AND NOT (pivot_src."k0" = ANY(other_spec.excluded)))
    OR (other_spec.depth = 1 AND pivot_src."k0" = other_spec.p0 AND cardinality(other_spec.excluded) > 0 AND NOT (pivot_src."k1" = ANY(other_spec.excluded)))
    OR (other_spec.depth = 2 AND pivot_src."k0" = other_spec.p0 AND pivot_src."k1" = other_spec.p1 AND cardinality(other_spec.excluded) > 0 AND NOT (pivot_src."k2" = ANY(other_spec.excluded)))
  )`;

  return getDb(db)
    .select({
      otherId: sql<string>`other_spec.other_id`,
      bucketKey: sql<
        string | null
      >`CASE WHEN GROUPING(pivot_src."bucketKey") = 1 THEN NULL ELSE pivot_src."bucketKey" END`.as(
        "bucketKey",
      ),
      ...pivotAggFieldsFromSubquery(),
    })
    .from(src)
    .innerJoin(specTable, joinCond)
    .groupBy(
      sql`GROUPING SETS ((other_spec.other_id, pivot_src."bucketKey"), (other_spec.other_id))`,
    );
}

function groupedExpenseSparklineQuery(
  db: Database,
  prepared: ExpenseDerivedBatchRead,
  groupBy: ExpensePlotDimension,
  bucketExpr: SQL<string>,
  where: SQL | undefined,
  sparkline: {
    keys: readonly string[];
    categoryParent?: string;
    attribution?: PreparedExpenseAttribution;
  },
) {
  const categoryParent =
    groupBy === "spendingCategory" ? sparkline.categoryParent : undefined;
  const { keyExpr } = expenseDimensionSql(groupBy, { categoryParent });
  const allocations = expenseAllocationRelationWithAttribution(
    prepared,
    sparkline.attribution,
  );

  const base = getDb(db)
    .select({
      bucketDay: bucketExpr,
      groupKey: keyExpr,
      grossCents:
        sql<number>`coalesce(sum(allocation."attributedCents"::bigint) filter (where allocation."attributedCents"::bigint > 0 and (${actualExpense()} or ${plannedExpense()})), 0)::bigint`.mapWith(
          Number,
        ),
      creditsCents:
        sql<number>`coalesce(-sum(allocation."attributedCents"::bigint) filter (where allocation."attributedCents"::bigint < 0), 0)::bigint`.mapWith(
          Number,
        ),
      netCents:
        sql<number>`coalesce(sum(allocation."attributedCents"::bigint), 0)::bigint`.mapWith(
          Number,
        ),
      count: sql<number>`count(distinct ${expense.id})::int`.mapWith(Number),
      unpricedCount:
        sql<number>`count(distinct ${expense.id}) filter (where ${expense.cost} IS NULL)::int`.mapWith(
          Number,
        ),
    })
    .from(expense)
    .innerJoin(allocations, sql`allocation."expenseId" = ${expense.id}`)
    .$dynamic();

  return applyExpenseDimensionJoins(base, [groupBy], { categoryParent })
    .where(
      and(
        where,
        isNotNull(expense.date),
        sql`${keyExpr} = ANY(${textArrayParam(sparkline.keys)})`,
      ),
    )
    .groupBy(sql`1, 2`);
}

export async function readExpenseSparklineBuckets(
  ctx: PlotSourceContext,
  keys: readonly string[],
) {
  const { db } = ctx.operationContext;
  const resolvedCategoryScope = await resolveExpenseCategoryScope(
    db,
    ctx.request.filters,
  );
  if (resolvedCategoryScope.kind === "empty") {
    return [];
  }
  const prepared = await prepareExpenseDerivedRead(
    db,
    buildExpensePlotFilters(
      ctx.request.filters,
      ctx.dateFrom,
      ctx.dateTo,
      resolvedCategoryScope,
    ),
  );
  const { where, scope } = prepared;
  const scopeCond = scope
    ? expenseAllocationScopeConditionSql("allocation", scope)
    : undefined;
  const bucketExpr = sql<string>`date_trunc(${ctx.granularity}::text, ${expense.date}::timestamp)::date::text`;
  const groupBy = ctx.request.groupBy as ExpensePlotDimension;
  const attribution = await prepareExpenseAttribution({
    db,
    filters: ctx.request.filters,
    dimensions: [groupBy],
    dateFrom: ctx.dateFrom,
    dateTo: ctx.dateTo,
  });
  const { rows } = await executeExpenseDerivedBatch(db, prepared, (read) => ({
    rows: groupedExpenseSparklineQuery(
      db,
      read,
      groupBy,
      bucketExpr,
      and(where, scopeCond),
      {
        keys,
        categoryParent: ctx.request.filters?.spendingCategoryParent,
        attribution,
      },
    ),
  }));
  const metric = ctx.request.metric as ExpensePlotMetricId;
  return rows.flatMap((row) =>
    row.groupKey === null || row.unpricedCount === row.count
      ? []
      : [
          {
            key: row.groupKey,
            day: row.bucketDay,
            value:
              metric === "expense.spending_gross"
                ? row.grossCents
                : metric === "expense.spending_credits"
                  ? row.creditsCents
                  : metric === "expense.spending_count"
                    ? row.count
                    : row.netCents,
          },
        ],
  );
}

export async function readExactCategorySparklineBuckets(
  ctx: PlotSourceContext,
  keys: readonly string[],
) {
  // Match the category-spike population in the Finance anomalies report.
  const db = ctx.operationContext.db;
  const category = sql`coalesce(${expense.spendingCategoryId}, ${purchase.spendingCategoryId})`;
  const day = sql`coalesce(${expense.date}, ${purchase.date})`;
  // Omit `dateFrom`/`dateTo` here so null-date Expenses whose Purchase supplies
  // the anomaly date are not excluded from the contribution weights CTE; the
  // `matched` CTE below filters on `coalesce(expense.date, purchase.date)`.
  const attribution = await prepareExpenseAttribution({
    db,
    filters: ctx.request.filters,
    dimensions: [],
  });
  if (!attribution) {
    return getDb(db)
      .select({
        key: spendingCategory.shortcode,
        day: sql<string>`date_trunc(${ctx.granularity}::text, ${day}::timestamp)::date::text`,
        value: sql<number>`sum(${expense.cost})`.mapWith(Number),
      })
      .from(expense)
      .leftJoin(
        purchase,
        and(eq(expense.purchaseId, purchase.id), notDeleted(purchase)),
      )
      .innerJoin(spendingCategory, sql`${spendingCategory.id} = ${category}`)
      .where(
        and(
          notDeleted(expense),
          notDeleted(spendingCategory),
          actualExpense(),
          sql`${day} between ${ctx.dateFrom}::date and ${ctx.dateTo}::date`,
          sql`${spendingCategory.shortcode} = ANY(${textArrayParam(keys)})`,
        ),
      )
      .groupBy(sql`1, 2`)
      .having(sql`count(${expense.cost}) > 0`);
  }

  // When attribution filters are active, allocate each priced expense's cents
  // across all its parties via largest-remainder first, then sum selected parties
  // so exact category sparklines match `finance-anomalies.ts` penny-for-penny.
  const weightsSql = attribution.needFunder
    ? attribution.funderWeightsSql!
    : attribution.beneficiaryWeightsSql!;
  const unattributedKey = attribution.needFunder
    ? UNATTRIBUTED_FUNDER_BUCKET
    : UNATTRIBUTED_BENEFICIARY_BUCKET;
  const selectedParties = attribution.needFunder
    ? attribution.funders
    : attribution.beneficiaries;
  const guestKind = ledgerPartyKind.enum.guest;
  const householdKind = ledgerPartyKind.enum.household;
  const memberKind = ledgerPartyKind.enum.member;
  const partyFilter =
    selectedParties && selectedParties.length > 0
      ? sql`WHERE a.party_kind IS DISTINCT FROM ${guestKind} AND a.party_key = ANY(${textArrayParam(selectedParties)})`
      : sql`WHERE a.party_kind IS DISTINCT FROM ${guestKind}`;

  const effectiveAllocCtes = attribution.effectiveHouseholdSplit
    ? sql`
    effective_members AS MATERIALIZED (${activeHouseholdMembersSql()}),
    allocated AS (
      SELECT
        category_key,
        bucket_day,
        party_key,
        min(party_kind) AS party_kind,
        (
          CASE WHEN cost_cents < 0 THEN -1 ELSE 1 END
          * sum(abs_party_cents)
        )::bigint AS attributed_cents
      FROM (
        SELECT
          r.expense_id,
          r.category_key,
          r.bucket_day,
          r.cost_cents,
          r.party_key,
          r.party_kind,
          r.abs_party_cents
        FROM raw_allocated r
        WHERE r.party_kind IS DISTINCT FROM ${householdKind}
           OR NOT EXISTS (SELECT 1 FROM effective_members)
        UNION ALL
        SELECT
          r.expense_id,
          r.category_key,
          r.bucket_day,
          r.cost_cents,
          em._member_key AS party_key,
          ${memberKind}::text AS party_kind,
          (
            (r.abs_party_cents / em._member_count)
            + CASE WHEN em._member_rank <= (r.abs_party_cents % em._member_count) THEN 1 ELSE 0 END
          )::bigint AS abs_party_cents
        FROM raw_allocated r
        CROSS JOIN effective_members em
        WHERE r.party_kind = ${householdKind}
      ) expanded
      GROUP BY expense_id, category_key, bucket_day, cost_cents, party_key
    )`
    : sql`
    allocated AS (
      SELECT
        category_key,
        bucket_day,
        party_key,
        party_kind,
        (
          CASE WHEN cost_cents < 0 THEN -1 ELSE 1 END
          * abs_party_cents
        )::bigint AS attributed_cents
      FROM raw_allocated
    )`;

  const rows = await unwrapDb(db).execute<{
    key: string;
    day: string;
    value: string;
  }>(sql`
    WITH matched AS (
      SELECT
        ${expense.id} AS expense_id,
        ${spendingCategory.shortcode} AS category_key,
        date_trunc(${ctx.granularity}::text, ${day}::timestamp)::date::text AS bucket_day,
        ${expense.cost}::bigint AS cost_cents
      FROM ${expense}
      LEFT JOIN ${purchase}
        ON ${purchase.id} = ${expense.purchaseId} AND ${notDeleted(purchase)}
      INNER JOIN ${spendingCategory}
        ON ${spendingCategory.id} = ${category}
      WHERE ${notDeleted(expense)}
        AND ${notDeleted(spendingCategory)}
        AND ${actualExpense()}
        AND ${expense.cost} IS NOT NULL
        AND ${day} between ${ctx.dateFrom}::date and ${ctx.dateTo}::date
        AND ${spendingCategory.shortcode} = ANY(${textArrayParam(keys)})
    ),
    w AS (${weightsSql}),
    seeded AS (
      SELECT
        m.expense_id,
        m.category_key,
        m.bucket_day,
        m.cost_cents,
        coalesce(w."partyKey", ${unattributedKey}) AS party_key,
        w."partyKind" AS party_kind,
        coalesce(w.weight::numeric, 1::numeric) AS weight,
        sum(coalesce(w.weight::numeric, 1::numeric)) OVER (PARTITION BY m.expense_id) AS total_weight
      FROM matched m
      LEFT JOIN w ON w."expenseId" = m.expense_id
    ),
    based AS (
      SELECT
        s.*,
        floor(abs(s.cost_cents)::numeric * s.weight / s.total_weight)::bigint AS base_cents,
        mod(abs(s.cost_cents)::numeric * s.weight, s.total_weight) AS rem
      FROM seeded s
    ),
    raw_allocated AS (
      SELECT
        b.expense_id,
        b.category_key,
        b.bucket_day,
        b.cost_cents,
        b.party_key,
        b.party_kind,
        (b.base_cents + CASE WHEN b.r <= abs(b.cost_cents) - b.assigned THEN 1 ELSE 0 END)::bigint AS abs_party_cents
      FROM (
        SELECT
          based.*,
          sum(based.base_cents) OVER (PARTITION BY based.expense_id)::bigint AS assigned,
          row_number() OVER (
            PARTITION BY based.expense_id
            ORDER BY based.rem DESC, based.party_key ASC
          ) AS r
        FROM based
      ) b
    ),
    ${effectiveAllocCtes}
    SELECT
      a.category_key AS key,
      a.bucket_day AS day,
      sum(a.attributed_cents)::text AS value
    FROM allocated a
    ${partyFilter}
    GROUP BY a.category_key, a.bucket_day
  `);
  return rows.rows.map((row) => ({
    key: row.key,
    day: row.day,
    value: Number(row.value),
  }));
}

function resolveRequestedDimensions(
  ctx: PlotSourceContext,
): ExpensePlotDimension[] {
  if (ctx.request.dimensions && ctx.request.dimensions.length > 0) {
    return ctx.request.dimensions as ExpensePlotDimension[];
  }
  if (ctx.request.groupBy) {
    return [ctx.request.groupBy as ExpensePlotDimension];
  }
  return [];
}

export async function runExpensePlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  if (
    ctx.request.metric === "expense.purchased_weight" ||
    ctx.request.metric === "expense.purchased_weight_unknown_count"
  ) {
    return runPurchasedWeightPlotSource(ctx);
  }
  const db = ctx.operationContext.db;
  const dimensions = resolveRequestedDimensions(ctx);
  const metric = ctx.request.metric as ExpensePlotMetricId;
  const categoryParent = dimensions.includes("spendingCategory")
    ? ctx.request.filters?.spendingCategoryParent
    : undefined;
  const bucketExpr = expensePlotBucketExpr(ctx.granularity);

  const resolvedCategoryScope = await resolveExpenseCategoryScope(
    db,
    ctx.request.filters,
  );
  if (resolvedCategoryScope.kind === "empty") {
    const plan = planExpensePivotTree({
      dimensions,
      metric,
      topN: ctx.request.topN ?? 7,
      spine: ctx.spine,
      compareSpine: ctx.compareSpine,
      currentRows: [],
      previousRows: ctx.compareRange && ctx.compareSpine ? [] : null,
    });
    return {
      series: materializeExpensePivotSeries({
        plan,
        ctx,
        resolvedCategoryScope,
      }),
      warnings: [],
    };
  }

  const currentDerived = await prepareExpenseDerivedRead(
    db,
    buildExpensePlotFilters(
      ctx.request.filters,
      ctx.dateFrom,
      ctx.dateTo,
      resolvedCategoryScope,
    ),
  );
  const currentScopeCond = currentDerived.scope
    ? expenseAllocationScopeConditionSql("allocation", currentDerived.scope)
    : undefined;

  const previousDerived =
    ctx.compareRange && ctx.compareSpine
      ? await prepareExpenseDerivedRead(
          db,
          buildExpensePlotFilters(
            ctx.request.filters,
            ctx.compareRange.dateFrom,
            ctx.compareRange.dateTo,
            resolvedCategoryScope,
          ),
        )
      : null;
  const previousScopeCond = previousDerived?.scope
    ? expenseAllocationScopeConditionSql("allocation", previousDerived.scope)
    : undefined;

  const [currentAttribution, previousAttribution] = await Promise.all([
    prepareExpenseAttribution({
      db,
      filters: ctx.request.filters,
      dimensions,
      dateFrom: ctx.dateFrom,
      dateTo: ctx.dateTo,
    }),
    previousDerived && ctx.compareRange
      ? prepareExpenseAttribution({
          db,
          filters: ctx.request.filters,
          dimensions,
          dateFrom: ctx.compareRange.dateFrom,
          dateTo: ctx.compareRange.dateTo,
        })
      : Promise.resolve(undefined),
  ]);

  // Limit the combined projection before PostgreSQL serializes the batch.
  // Uneven periods can share the full budget without truncating either.
  const batch = await executeExpenseDerivedBatches(
    db,
    previousDerived
      ? { current: currentDerived, previous: previousDerived }
      : { current: currentDerived },
    (reads) => {
      const current = buildExpensePivotQuery(
        db,
        reads.current!,
        dimensions,
        bucketExpr,
        and(currentDerived.where, currentScopeCond),
        categoryParent,
        false,
        currentAttribution,
      );
      const combined = previousDerived
        ? current.unionAll(
            buildExpensePivotQuery(
              db,
              reads.previous!,
              dimensions,
              bucketExpr,
              and(previousDerived.where, previousScopeCond),
              categoryParent,
              true,
              previousAttribution,
            ),
          )
        : current;
      return { rows: combined.limit(MAX_EXPENSE_PIVOT_SQL_ROWS + 1) };
    },
    { suggested: dimensions.includes("spendingCategory") },
  );
  if (batch.rows.length > MAX_EXPENSE_PIVOT_SQL_ROWS) {
    constraintViolation(
      `This expense pivot returned more than ${formatCount(MAX_EXPENSE_PIVOT_SQL_ROWS)} aggregated rows across the selected periods. Narrow the date range, add a filter, use fewer breakdown dimensions, or choose a coarser interval.`,
    );
  }
  const currentRows = toPivotAggRows(batch.rows.filter((row) => !row.previous));
  const previousRows = previousDerived
    ? toPivotAggRows(batch.rows.filter((row) => row.previous))
    : null;

  const plan = planExpensePivotTree({
    dimensions,
    metric,
    topN: ctx.request.topN ?? 7,
    spine: ctx.spine,
    compareSpine: ctx.compareSpine,
    currentRows,
    previousRows,
  });

  const [otherCounts, compareOtherCounts, emojiMap] = await Promise.all([
    queryExactOtherCounts({
      db,
      derivedRead: currentDerived,
      scopeCond: currentScopeCond,
      dimensions,
      specs: plan.otherCountSpecs,
      metric,
      bucketExpr,
      spine: ctx.spine,
      categoryParent,
      attribution: currentAttribution,
    }),
    previousDerived &&
    ctx.compareSpine &&
    plan.compareOtherCountSpecs.length > 0
      ? queryExactOtherCounts({
          db,
          derivedRead: previousDerived,
          scopeCond: previousScopeCond,
          dimensions,
          specs: plan.compareOtherCountSpecs,
          metric,
          bucketExpr,
          spine: ctx.compareSpine,
          categoryParent,
          attribution: previousAttribution,
        })
      : Promise.resolve(new Map<string, ExpenseOtherCountResult>()),
    loadPivotEmojis(db, plan.emojiLookups, categoryParent),
  ]);

  return {
    series: materializeExpensePivotSeries({
      plan,
      ctx,
      otherCounts,
      compareOtherCounts,
      emojis: emojiMap,
      resolvedCategoryScope,
    }),
    warnings: [],
  };
}

async function loadPivotEmojis(
  db: Database,
  lookups: ReadonlyArray<{
    dimension: "spendingCategory" | "project";
    key: string;
  }>,
  categoryParent?: string,
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const categoryKeys = lookups
    .filter((l) => l.dimension === "spendingCategory")
    .map((l) => l.key);
  const projectKeys = lookups
    .filter((l) => l.dimension === "project")
    .map((l) => l.key);

  if (categoryParent) {
    categoryKeys.push(categoryParent);
  }

  const [catEmojis, projEmojis] = await Promise.all([
    categoryKeys.length > 0
      ? recordEmojiByCode(db, "spendingCategory", categoryKeys)
      : Promise.resolve(new Map<string, string | null>()),
    projectKeys.length > 0
      ? recordEmojiByCode(db, "project", projectKeys)
      : Promise.resolve(new Map<string, string | null>()),
  ]);

  for (const [key, emoji] of catEmojis) {
    result.set(`spendingCategory:${key}`, emoji);
    if (categoryParent && key === categoryParent) {
      result.set(`spendingCategory:${DIRECT_PARENT_BUCKET}`, emoji);
    }
  }
  for (const [key, emoji] of projEmojis) {
    result.set(`project:${key}`, emoji);
  }
  return result;
}
