import { decisionChannel } from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  type ExpenseId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import {
  contributionRole,
  ledgerPartyKind,
  type ContributionRole,
} from "@cubby/schemas/ledger-party";
import { and, gte, isNotNull, isNull, lte, sql, type SQL } from "drizzle-orm";

import { expenseDerivedCostsSql } from "~/domains/expense/server/repo/expense-derived-read";
import {
  DELETED_PARTY_ALLOCATION_PREFIX,
  expenseAllocationSeedsSql,
  type ExpenseAllocationRow,
  type ExpenseAllocationScope,
} from "~/domains/household-contribution/server/repo/allocation-seeds";
import type { Database, DrizzleTransaction } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { expense, expenseAttribution } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { derivedSink } from "~/server/generic/derived/repo/compute";

const BROAD_CONTRIBUTION_TABLES = [
  {
    compute: "table:LedgerParty",
    columns: ["kind", "name", "shortcode", "activeFrom", "deletedAt"],
  },
  {
    compute: "table:ImportSourceClaim",
    columns: ["canonicalClaimId", "ledgerPartyId", "kind", "externalKey"],
  },
  { compute: "table:VendorAccount", columns: ["ledgerPartyId", "deletedAt"] },
  { compute: "table:Project", columns: ["deletedAt"] },
  { compute: "table:ProductCategory", columns: ["parentId", "deletedAt"] },
  { compute: "table:Product", columns: ["categoryId", "deletedAt"] },
] as const;

const CONTRIBUTION_EXPENSE_COLUMNS = [
  "costMinor",
  "date",
  "future",
  "purchaseId",
  "projectId",
  "productId",
  "productQuantity",
  "lineKind",
  "economicRole",
  "bookingTransactionCode",
  "offsetsExpenseId",
  "deletedAt",
] as const;

const dirtyMatchesColumns = (
  alias: string,
  columns: readonly string[] | null,
): SQL => {
  if (columns === null) return sql`true`;
  const a = sql.identifier(alias);
  return sql`(${a}.op <> ${sqlEnumConstant(derivedWriteOpSchema, "update")} OR ${a}.columns IS NULL OR EXISTS (SELECT 1 FROM unnest(${a}.columns) AS col WHERE col = ANY(${textArrayParam(columns)})))`;
};

const broadContributionDirtyConditionSql = (): SQL =>
  sql.join(
    [
      sql`d.compute = 'sweep:expense.contributions'`,
      sql`(d.compute IN ('table:Expense', 'table:ExpenseAttribution', 'table:Purchase', 'table:FinancialTransactionAllocation', 'table:FinancialTransaction', 'table:FinancialAccount', 'table:ImportSourceOrder', 'table:Decision') AND d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid)`,
      ...BROAD_CONTRIBUTION_TABLES.map(
        (entry) =>
          sql`(d.compute = ${entry.compute} AND ${dirtyMatchesColumns("d", entry.columns)})`,
      ),
    ],
    sql` OR `,
  );

/**
 * Recompute and materialize `"ExpenseContribution"` rows for the given
 * Expenses plus all sibling Expenses sharing their Purchases (because
 * `not_charged` depends on Purchase-wide cancellation integrity). Soft-deleted
 * or unpriced Expenses have their rows removed.
 */
export async function refreshExpenseContributions(
  db: Database | DrizzleTransaction,
  expenseIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(expenseIds)].map((id) =>
    parseEntityId("expense", id),
  );
  if (uniqueIds.length === 0) return;

  const q = unwrapDb(db);
  await q.execute(sql`
    DELETE FROM "ExpenseContribution"
    WHERE "expenseId" = ANY(${uuidArrayParam(uniqueIds)})
       OR "expenseId" IN (
         SELECT sibling.id
         FROM "Expense" sibling
         WHERE sibling."purchaseId" IN (
           SELECT DISTINCT target."purchaseId"
           FROM "Expense" target
           WHERE target.id = ANY(${uuidArrayParam(uniqueIds)})
             AND target."purchaseId" IS NOT NULL
         )
       )
  `);

  await q.execute(sql`
    ${expenseAllocationSeedsSql({ expenseIds: uniqueIds, expandPurchaseSiblings: true, includeFuture: true })},
    weighted AS (
      SELECT
        seeded.*,
        sum(weight) OVER (PARTITION BY "expenseId", role) AS total_weight
      FROM seeded
    ), based AS (
      SELECT
        weighted.*,
        floor(abs(cost_cents)::numeric * weight / total_weight)::bigint AS base_cents,
        mod(
          abs(cost_cents)::numeric * weight::numeric,
          total_weight::numeric
        ) AS fractional_remainder
      FROM weighted
    ), ranked AS (
      SELECT
        based.*,
        sum(base_cents) OVER (PARTITION BY "expenseId", role) AS assigned_cents,
        row_number() OVER (
          PARTITION BY "expenseId", role
          ORDER BY fractional_remainder DESC, "allocationKey" ASC
        ) AS remainder_rank
      FROM based
    )
    INSERT INTO "ExpenseContribution" (
      "expenseId", role, "allocationKey", "purchaseId", "projectId",
      "ledgerPartyId", "partyDeleted", basis, weight, "amountCents", "updatedAt"
    )
    SELECT
      r."expenseId",
      r.role,
      r."allocationKey",
      e."purchaseId",
      r."projectId",
      r."ledgerPartyId",
      r."partyDeleted",
      r.basis,
      r.weight,
      (
        CASE WHEN r.cost_cents < 0 THEN -1 ELSE 1 END
        * (r.base_cents + CASE
            WHEN r.remainder_rank <= abs(r.cost_cents) - r.assigned_cents THEN 1
            ELSE 0
          END)
      )::bigint AS "amountCents",
      now()
    FROM ranked r
    JOIN "Expense" e ON e.id = r."expenseId"
    ON CONFLICT ("expenseId", role, "allocationKey") DO UPDATE SET
      "purchaseId" = EXCLUDED."purchaseId",
      "projectId" = EXCLUDED."projectId",
      "ledgerPartyId" = EXCLUDED."ledgerPartyId",
      "partyDeleted" = EXCLUDED."partyDeleted",
      basis = EXCLUDED.basis,
      weight = EXCLUDED.weight,
      "amountCents" = EXCLUDED."amountCents",
      "updatedAt" = EXCLUDED."updatedAt"
  `);
}

/** Refresh `"ExpenseContribution"` rows for every Expense on the given Purchases. */
export async function refreshExpenseContributionsForPurchases(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<void> {
  const unique = [...new Set(purchaseIds)];
  if (unique.length === 0) return;
  const rows = await unwrapDb(db).execute<{ id: string }>(sql`
    SELECT e.id::text AS id
    FROM "Expense" e
    WHERE e."purchaseId" = ANY(${uuidArrayParam(unique)})
  `);
  await refreshExpenseContributions(
    db,
    rows.rows.map((r) => r.id),
  );
}

type RawStoredAllocationRow = Omit<ExpenseAllocationRow, "cents"> & {
  cents: string | number;
};

const storedScopeCondition = (scope: ExpenseAllocationScope): SQL =>
  and(
    notDeleted(expense),
    scope.expenseIds
      ? sql`${expense.id} = ANY(${uuidArrayParam(scope.expenseIds)})`
      : undefined,
    scope.since ? gte(expense.date, scope.since) : undefined,
    scope.asOf ? lte(expense.date, scope.asOf) : undefined,
    scope.includeFuture ? undefined : actualExpense(),
    isNotNull(expense.cost),
  ) ?? sql`true`;

/**
 * `storedOrLive` contribution reader: serves fresh priced Expenses straight
 * from `"ExpenseContribution"` (combining stored weights with `"ExpenseShare"`
 * project costs when `projectIds` is scoped) and unions a live fallback only
 * for Expenses currently dirty in `"DerivedDirtyTarget"` or missing rows.
 */
export async function loadStoredOrLiveExpenseAllocations(
  db: Database | DrizzleTransaction,
  scope: ExpenseAllocationScope,
  loadLive: (
    db: Database | DrizzleTransaction,
    scope: ExpenseAllocationScope,
  ) => Promise<ExpenseAllocationRow[]>,
): Promise<ExpenseAllocationRow[]> {
  if (scope.projectIds?.length === 0 || scope.expenseIds?.length === 0)
    return [];

  const q = unwrapDb(db);
  const { isBroad, dirtyIds } = await checkDirtyExpenseContributions(db, scope);
  if (isBroad) {
    return loadLive(db, scope);
  }
  const condition = storedScopeCondition(scope);
  const excludeDirty = dirtyIds.length
    ? sql`AND ec."expenseId" <> ALL(${uuidArrayParam(dirtyIds)})`
    : sql``;

  const storedPromise = scope.projectIds
    ? q.execute<RawStoredAllocationRow>(sql`
        WITH derived_cost AS (
          ${expenseDerivedCostsSql({ projectIds: scope.projectIds }, scope.expenseIds)}
        ), stored AS (
          SELECT
            ec."expenseId",
            ${expense.shortcode} AS "expenseShortcode",
            dc."projectId",
            ec.role,
            ec."ledgerPartyId",
            ec."allocationKey",
            ec."partyDeleted",
            ec.basis,
            ec.weight,
            dc."costCents" AS cost_cents
          FROM "ExpenseContribution" ec
          JOIN ${expense} ON ${expense.id} = ec."expenseId"
          JOIN derived_cost dc ON dc."expenseId" = ec."expenseId"
          WHERE ${condition} ${excludeDirty}
        ), weighted AS (
          SELECT
            stored.*,
            sum(weight) OVER (PARTITION BY "expenseId", role) AS total_weight
          FROM stored
        ), based AS (
          SELECT
            weighted.*,
            floor(abs(cost_cents)::numeric * weight / total_weight)::bigint AS base_cents,
            mod(
              abs(cost_cents)::numeric * weight::numeric,
              total_weight::numeric
            ) AS fractional_remainder
          FROM weighted
        ), ranked AS (
          SELECT
            based.*,
            sum(base_cents) OVER (PARTITION BY "expenseId", role) AS assigned_cents,
            row_number() OVER (
              PARTITION BY "expenseId", role
              ORDER BY fractional_remainder DESC, "allocationKey" ASC
            ) AS remainder_rank
          FROM based
        )
        SELECT
          "expenseId",
          "expenseShortcode",
          "projectId",
          role,
          "ledgerPartyId",
          "allocationKey",
          "partyDeleted",
          basis,
          (
            CASE WHEN cost_cents < 0 THEN -1 ELSE 1 END
            * (base_cents + CASE
                WHEN remainder_rank <= abs(cost_cents) - assigned_cents THEN 1
                ELSE 0
              END)
          )::text AS cents
        FROM ranked
        ORDER BY "expenseId", role, "allocationKey"
      `)
    : q.execute<RawStoredAllocationRow>(sql`
        SELECT
          ec."expenseId",
          ${expense.shortcode} AS "expenseShortcode",
          ec."projectId",
          ec.role,
          ec."ledgerPartyId",
          ec."allocationKey",
          ec."partyDeleted",
          ec.basis,
          ec."amountCents"::text AS cents
        FROM "ExpenseContribution" ec
        JOIN ${expense} ON ${expense.id} = ec."expenseId"
        WHERE ${condition} ${excludeDirty}
        ORDER BY ec."expenseId", ec.role, ec."allocationKey"
      `);

  const [storedResult, liveRows] = await Promise.all([
    storedPromise,
    dirtyIds.length > 0
      ? loadLive(db, { ...scope, expenseIds: dirtyIds })
      : Promise.resolve<ExpenseAllocationRow[]>([]),
  ]);

  const storedRows: ExpenseAllocationRow[] = storedResult.rows.map((row) => ({
    ...row,
    cents: BigInt(row.cents),
  }));

  if (liveRows.length === 0) return storedRows;
  return [...storedRows, ...liveRows].sort(
    (a, b) =>
      a.expenseId.localeCompare(b.expenseId) ||
      a.role.localeCompare(b.role) ||
      a.allocationKey.localeCompare(b.allocationKey),
  );
}

export async function checkDirtyExpenseContributions(
  db: Database | DrizzleTransaction,
  scope: ExpenseAllocationScope,
): Promise<{ isBroad: boolean; dirtyIds: ExpenseId[] }> {
  const q = unwrapDb(db);
  const condition = storedScopeCondition(scope);
  const dirtyCheck = await q.execute<{
    isBroad: boolean;
    dirtyIds: string[] | null;
  }>(sql`
    WITH dirty_broad AS MATERIALIZED (
      SELECT EXISTS (
        SELECT 1 FROM "DerivedDirtyTarget" d
        WHERE ${broadContributionDirtyConditionSql()}
      ) AS is_broad
    ), scoped_ids AS MATERIALIZED (
      SELECT ${expense.id} AS id, ${expense.purchaseId} AS "purchaseId"
      FROM ${expense}
      WHERE ${condition}
    ), dirty_purchases AS MATERIALIZED (
      SELECT d."entityId" AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:Purchase'
      UNION
      SELECT fta."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "FinancialTransactionAllocation" fta ON fta.id = d."entityId"
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:FinancialTransactionAllocation'
      UNION
      SELECT NULLIF(val, '')::uuid
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'purchaseId', '[]'::jsonb)) AS val
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:FinancialTransactionAllocation'
        AND NULLIF(val, '') IS NOT NULL
      UNION
      SELECT fta."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "FinancialTransactionAllocation" fta ON fta."transactionId" = d."entityId"
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:FinancialTransaction'
      UNION
      SELECT fta."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "FinancialTransaction" ft ON ft."accountId" = d."entityId"
      JOIN "FinancialTransactionAllocation" fta ON fta."transactionId" = ft.id AND ${notDeleted("fta")}
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:FinancialAccount'
      UNION
      SELECT (dec.value->>'purchaseId')::uuid
      FROM "DerivedDirtyTarget" d
      JOIN "Decision" dec ON dec.id = d."entityId"
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:Decision'
        AND dec.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
        AND (dec.value->>'purchaseId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      UNION
      SELECT NULLIF(val, '')::uuid
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'value.purchaseId', '[]'::jsonb)) AS val
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:Decision'
        AND val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      UNION
      SELECT iso."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "ImportSourceOrder" iso ON iso.id = d."entityId"
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:ImportSourceOrder'
        AND iso."purchaseId" IS NOT NULL
      UNION
      SELECT e."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "Expense" e ON e.id = d."entityId"
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:Expense'
        AND ${dirtyMatchesColumns("d", CONTRIBUTION_EXPENSE_COLUMNS)}
        AND e."purchaseId" IS NOT NULL
      UNION
      SELECT NULLIF(val, '')::uuid
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'purchaseId', '[]'::jsonb)) AS val
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:Expense'
        AND ${dirtyMatchesColumns("d", CONTRIBUTION_EXPENSE_COLUMNS)}
        AND NULLIF(val, '') IS NOT NULL
      UNION
      SELECT e."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "ExpenseAttribution" a ON a.id = d."entityId"
      JOIN "Expense" e ON e.id = a."expenseId"
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:ExpenseAttribution'
        AND e."purchaseId" IS NOT NULL
      UNION
      SELECT e."purchaseId"
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'expenseId', '[]'::jsonb)) AS val
      JOIN "Expense" e ON e.id = NULLIF(val, '')::uuid
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:ExpenseAttribution'
        AND NULLIF(val, '') IS NOT NULL
        AND e."purchaseId" IS NOT NULL
      UNION
      SELECT NULLIF(val, '')::uuid
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'purchaseId', '[]'::jsonb)) AS val
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND d.compute = 'table:ImportSourceOrder'
        AND NULLIF(val, '') IS NOT NULL
    ), dirty_ids AS MATERIALIZED (
      SELECT s.id
      FROM scoped_ids s
      WHERE NOT (SELECT is_broad FROM dirty_broad)
        AND (
          NOT EXISTS (SELECT 1 FROM "ExpenseContribution" ec WHERE ec."expenseId" = s.id)
          OR EXISTS (
            SELECT 1 FROM "DerivedDirtyTarget" d
            WHERE (
              d.compute = 'expense.contributions'
              OR (d.compute = 'table:Expense' AND ${dirtyMatchesColumns("d", CONTRIBUTION_EXPENSE_COLUMNS)})
            ) AND d."entityId" = s.id
          )
          OR EXISTS (
            SELECT 1 FROM "DerivedDirtyTarget" d
            JOIN "ExpenseAttribution" a ON a.id = d."entityId"
            WHERE d.compute = 'table:ExpenseAttribution' AND a."expenseId" = s.id
          )
          OR EXISTS (
            SELECT 1 FROM "DerivedDirtyTarget" d
            WHERE d.compute = 'table:ExpenseAttribution'
              AND d.previous->'expenseId' ? s.id::text
          )
          OR (s."purchaseId" IS NOT NULL AND s."purchaseId" IN (SELECT "purchaseId" FROM dirty_purchases))
        )
    )
    SELECT
      (SELECT is_broad FROM dirty_broad) AS "isBroad",
      (SELECT array_agg(id::text) FROM dirty_ids) AS "dirtyIds"
  `);

  const check = dirtyCheck.rows[0];
  return {
    isBroad: Boolean(check?.isBroad),
    dirtyIds: (check?.dirtyIds ?? []).map((id) => parseEntityId("expense", id)),
  };
}

/**
 * True when at least one `guest` LedgerParty (live or soft-deleted) has any
 * recorded or derived contribution row for `role`. Used by expense reports to
 * avoid running the attribution CTE when no guest shares exist to exclude.
 */
export async function hasGuestExpenseAttribution(
  db: Database | DrizzleTransaction,
  role: ContributionRole,
): Promise<boolean> {
  const roleSql = sqlEnumConstant(contributionRole, role);
  const guestKindSql = sqlEnumConstant(
    ledgerPartyKind,
    ledgerPartyKind.enum.guest,
  );
  const result = await unwrapDb(db).execute<{ hasGuestRows: boolean }>(sql`
    -- includes-deleted: retained attributions for soft-deleted guests must still trigger exclusion
    SELECT EXISTS (
      SELECT 1
      FROM "LedgerParty" lp
      WHERE lp.kind = ${guestKindSql}
        AND (
          EXISTS (
            SELECT 1
            FROM "ExpenseContribution" ec
            WHERE ec."ledgerPartyId" = lp.id
              AND ec.role = ${roleSql}
          )
          OR EXISTS (
            SELECT 1
            FROM ${expenseAttribution} ea
            WHERE ea."ledgerPartyId" = lp.id
              AND ea.role = ${roleSql}
              AND ${notDeleted("ea")}
          )
        )
    ) AS "hasGuestRows"
  `);
  return Boolean(result.rows[0]?.hasGuestRows);
}

/**
 * Return beneficiary attribution weights SQL when any guest beneficiary
 * attribution exists, or `undefined` when no guest shares exist to exclude.
 */
export async function prepareGuestBeneficiaryExclusionWeightsSql(
  db: Database | DrizzleTransaction,
): Promise<SQL | undefined> {
  if (!(await hasGuestExpenseAttribution(db, "beneficiary"))) {
    return undefined;
  }
  const scope: ExpenseAllocationScope = { includeFuture: true };
  const dirty = await checkDirtyExpenseContributions(db, scope);
  return buildExpenseContributionWeightsSql({
    role: "beneficiary",
    scope,
    dirty,
    unattributedKey: "__unattributed_beneficiary__",
    unattributedLabel: "Unattributed",
  });
}

/**
 * Active household members ordered deterministically by shortcode for
 * largest-remainder redistribution of already-allocated Household cents.
 */
export function activeHouseholdMembersSql(): SQL {
  const memberKindSql = sqlEnumConstant(
    ledgerPartyKind,
    ledgerPartyKind.enum.member,
  );
  return sql`
    SELECT
      m.shortcode AS _member_key,
      m.name AS _member_label,
      row_number() OVER (ORDER BY m.shortcode ASC) AS _member_rank,
      count(*) OVER ()::bigint AS _member_count
    FROM "LedgerParty" m
    WHERE m.kind = ${memberKindSql}
      AND ${notDeleted("m")}
  `;
}

/**
 * Stored-or-live SQL subquery yielding raw integer weights
 * `(expenseId, partyKey, partyLabel, partyKind, weight)` for one contribution
 * role (`beneficiary` or `funder`).
 *
 * Soft-deleted `guest` parties retain their shortcode and `"guest"` kind so
 * callers apportion across all recorded weights and drop guest shares instead
 * of collapsing them into the unattributed bucket.
 *
 * Callers implementing `effectiveHouseholdSplit` must allocate cents across
 * these raw parties first, then redistribute only Household's awarded cents
 * across {@link activeHouseholdMembersSql} so expanding Household can never
 * shift rounded cents away from a guest or direct member share.
 */
export function buildExpenseContributionWeightsSql(params: {
  role: ContributionRole;
  scope: ExpenseAllocationScope;
  dirty: { isBroad: boolean; dirtyIds: readonly ExpenseId[] };
  unattributedKey: string;
  unattributedLabel: string;
}): SQL {
  const { role, scope, dirty, unattributedKey, unattributedLabel } = params;
  const roleSql = sqlEnumConstant(contributionRole, role);
  const guestKindSql = sqlEnumConstant(
    ledgerPartyKind,
    ledgerPartyKind.enum.guest,
  );
  const condition = storedScopeCondition(scope);

  const unpricedCondition =
    and(
      notDeleted(expense),
      scope.expenseIds
        ? sql`${expense.id} = ANY(${uuidArrayParam(scope.expenseIds)})`
        : undefined,
      scope.since ? gte(expense.date, scope.since) : undefined,
      scope.asOf ? lte(expense.date, scope.asOf) : undefined,
      scope.includeFuture ? undefined : actualExpense(),
      isNull(expense.cost),
    ) ?? sql`true`;

  const unpricedExplicitSource = sql`
    SELECT
      ea."expenseId",
      ea."ledgerPartyId",
      (ea."ledgerPartyId" IS NOT NULL AND lp_check.id IS NULL) AS "partyDeleted",
      ea.weight::bigint AS weight
    FROM ${expenseAttribution} ea
    JOIN ${expense} ON ${expense.id} = ea."expenseId"
    LEFT JOIN "LedgerParty" lp_check
      ON lp_check.id = ea."ledgerPartyId"
     AND ${notDeleted("lp_check")}
    WHERE ea.role = ${roleSql}
      AND ${notDeleted("ea")}
      AND ${unpricedCondition}
  `;

  const rawSource: SQL = dirty.isBroad
    ? sql`
        ${expenseAllocationSeedsSql({
          since: scope.since,
          asOf: scope.asOf,
          includeFuture: scope.includeFuture,
          expenseIds: scope.expenseIds,
          expandPurchaseSiblings: scope.expandPurchaseSiblings,
        })}
        SELECT
          seeded."expenseId",
          seeded."ledgerPartyId",
          seeded."partyDeleted",
          seeded.weight
        FROM seeded
        WHERE seeded.role = ${roleSql}
        UNION ALL
        ${unpricedExplicitSource}
      `
    : dirty.dirtyIds.length === 0
      ? sql`
          SELECT
            ec."expenseId",
            ec."ledgerPartyId",
            ec."partyDeleted",
            ec.weight
          FROM "ExpenseContribution" ec
          JOIN ${expense} ON ${expense.id} = ec."expenseId"
          WHERE ec.role = ${roleSql}
            AND ${condition}
          UNION ALL
          ${unpricedExplicitSource}
        `
      : sql`
          SELECT
            ec."expenseId",
            ec."ledgerPartyId",
            ec."partyDeleted",
            ec.weight
          FROM "ExpenseContribution" ec
          JOIN ${expense} ON ${expense.id} = ec."expenseId"
          WHERE ec.role = ${roleSql}
            AND ${condition}
            AND ec."expenseId" <> ALL(${uuidArrayParam(dirty.dirtyIds)})
          UNION ALL
          SELECT
            live."expenseId",
            live."ledgerPartyId",
            live."partyDeleted",
            live.weight
          FROM (
            ${expenseAllocationSeedsSql({
              expenseIds: dirty.dirtyIds,
              expandPurchaseSiblings: true,
              includeFuture: true,
            })}
            SELECT
              seeded."expenseId",
              seeded."ledgerPartyId",
              seeded."partyDeleted",
              seeded.weight
            FROM seeded
            WHERE seeded.role = ${roleSql}
              AND seeded."expenseId" = ANY(${uuidArrayParam(dirty.dirtyIds)})
          ) live
          UNION ALL
          ${unpricedExplicitSource}
        `;

  const isLive = sql`lp.id IS NOT NULL AND NOT raw."partyDeleted" AND ${notDeleted("lp")}`;
  const isDeletedGuest = sql`lp.id IS NOT NULL AND lp.kind = ${guestKindSql} AND (raw."partyDeleted" OR NOT (${notDeleted("lp")}))`;
  return sql`
    -- includes-deleted: soft-deleted guests keep their canonical deleted-party tiebreak key and guest kind so callers apportion identically to allocation-seeds and drop their shares
    SELECT
      raw."expenseId",
      CASE
        WHEN ${isLive} THEN lp.shortcode
        WHEN ${isDeletedGuest} THEN ${DELETED_PARTY_ALLOCATION_PREFIX} || lp.shortcode
        ELSE ${unattributedKey}
      END AS "partyKey",
      CASE
        WHEN ${isLive} OR ${isDeletedGuest} THEN lp.name
        ELSE ${unattributedLabel}
      END AS "partyLabel",
      CASE
        WHEN ${isLive} OR ${isDeletedGuest} THEN lp.kind::text
        ELSE NULL::text
      END AS "partyKind",
      sum(raw.weight)::bigint AS weight
    FROM (${rawSource}) raw
    LEFT JOIN "LedgerParty" lp
      ON lp.id = raw."ledgerPartyId"
    GROUP BY 1, 2, 3, 4
  `;
}

export const expenseContributionsSink = derivedSink({
  preparationBatchSize: 200,
  prepare: async (_db, ids) => ids,
  publish: async (tx, ids) => {
    await refreshExpenseContributions(tx, ids);
  },
});
