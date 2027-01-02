import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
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
import { refreshedExpenseIdsSql } from "~/domains/expense/server/repo/expense-share-store";
import {
  DELETED_PARTY_ALLOCATION_PREFIX,
  expenseAllocationSeedsSql,
  type ExpenseAllocationRow,
  type ExpenseAllocationScope,
} from "~/domains/household-contribution/server/repo/allocation-seeds";
import type { Database, DrizzleTransaction } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { expense, expenseAttribution } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  derivedSink,
  type DerivedPublishOptions,
} from "~/server/generic/derived/repo/compute";

const expenseContributionInputs = (() => {
  const declaration = entityStoredDerivedDeclarations().find(
    (entry) => entry.compute === "expense.contributions",
  );
  if (!declaration?.inputs) {
    throw new Error(
      "Missing stored derived declaration inputs for expense.contributions",
    );
  }
  return declaration.inputs;
})();

const contributionInputColumns = (
  table: string,
  predicate?: (input: (typeof expenseContributionInputs)[number]) => boolean,
): readonly string[] => {
  const matched = expenseContributionInputs.filter(
    (input) => input.table === table && (predicate ? predicate(input) : true),
  );
  const columns = [...new Set(matched.flatMap((input) => input.columns ?? []))];
  if (columns.length === 0) {
    throw new Error(
      `Missing stored derived columns for ${table} in expense.contributions`,
    );
  }
  return columns;
};

const BROAD_CONTRIBUTION_TABLES = [
  {
    compute: "table:LedgerParty",
    columns: contributionInputColumns("LedgerParty"),
  },
  // VendorAccount capture omits a column allowlist in beneficiary-inputs.ts; keep
  // broad-dirty invalidation narrowed to the two columns affecting contributions.
  { compute: "table:VendorAccount", columns: ["ledgerPartyId", "deletedAt"] },
  {
    compute: "table:Project",
    columns: contributionInputColumns("Project"),
  },
  {
    compute: "table:ProductCategory",
    columns: contributionInputColumns("ProductCategory"),
  },
  {
    compute: "table:Product",
    columns: contributionInputColumns("Product"),
  },
] as const;

const CONTRIBUTION_FINANCIAL_ACCOUNT_COLUMNS =
  contributionInputColumns("FinancialAccount");

const CONTRIBUTION_IMPORT_SOURCE_CLAIM_COLUMNS =
  contributionInputColumns("ImportSourceClaim");

const CONTRIBUTION_SOURCE_ORDER_OBSERVATION_COLUMNS = contributionInputColumns(
  "SourceOrderObservation",
);

// Derive from the purchase-sibling Expense input (omitting `name`), keeping
// `productQuantityUnit` until beneficiary-inputs.ts declares it directly.
const CONTRIBUTION_EXPENSE_COLUMNS = [
  ...new Set([
    ...contributionInputColumns(
      "Expense",
      (input) => input.match.purchaseId === "purchaseId",
    ),
    "productQuantityUnit",
  ]),
];

/**
 * Largest-remainder rounding CTE chain (`weighted` -> `based` -> `ranked`)
 * shared by materialized refresh, project-scoped reads, and live allocation reads.
 */
export const largestRemainderRoundingCtesSql = (
  sourceCte: "seeded" | "stored",
): SQL => {
  const source = sql.raw(sourceCte);
  return sql`weighted AS (
      SELECT
        ${source}.*,
        sum(weight) OVER (PARTITION BY "expenseId", role) AS total_weight
      FROM ${source}
    ), based AS (
      SELECT
        weighted.*,
        floor(abs(cost_cents)::numeric * weight / total_weight)::bigint AS base_cents,
        /* Keep this numerator numeric: multiplying a near-bigint cost by an
           int32-max accepted weight can overflow before mod reduces it. */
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
    )`;
};

export const largestRemainderSignedCentsSql = (alias?: "r"): SQL => {
  const prefix = alias ? `${alias}.` : "";
  const costCents = sql.raw(`${prefix}cost_cents`);
  const baseCents = sql.raw(`${prefix}base_cents`);
  const remainderRank = sql.raw(`${prefix}remainder_rank`);
  const assignedCents = sql.raw(`${prefix}assigned_cents`);
  return sql`(
        CASE WHEN ${costCents} < 0 THEN -1 ELSE 1 END
        * (${baseCents} + CASE
            WHEN ${remainderRank} <= abs(${costCents}) - ${assignedCents} THEN 1
            ELSE 0
          END)
      )`;
};

const dirtyMatchesColumns = (
  alias: string,
  columns: readonly string[],
): SQL => {
  const a = sql.identifier(alias);
  return sql`(${a}.op <> ${sqlEnumConstant(derivedWriteOpSchema, "update")} OR ${a}.columns IS NULL OR EXISTS (SELECT 1 FROM unnest(${a}.columns) AS col WHERE col = ANY(${textArrayParam(columns)})))`;
};

const broadContributionDirtyConditionSql = (): SQL =>
  sql.join(
    [
      sql`d.compute = 'sweep:expense.contributions'`,
      sql`(d.compute IN ('table:Expense', 'table:ExpenseAttribution', 'table:Purchase', 'table:FinancialTransactionAllocation', 'table:FinancialTransaction', 'table:ImportSourceOrder', 'table:Decision') AND d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid)`,
      sql`(d.compute = 'table:FinancialAccount' AND d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid AND ${dirtyMatchesColumns("d", CONTRIBUTION_FINANCIAL_ACCOUNT_COLUMNS)})`,
      sql`(d.compute = 'table:ImportSourceClaim' AND d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid AND ${dirtyMatchesColumns("d", CONTRIBUTION_IMPORT_SOURCE_CLAIM_COLUMNS)})`,
      sql`(d.compute = 'table:SourceOrderObservation' AND d."entityId" = ${DERIVED_BROAD_ENTITY_ID}::uuid AND ${dirtyMatchesColumns("d", CONTRIBUTION_SOURCE_ORDER_OBSERVATION_COLUMNS)})`,
      ...BROAD_CONTRIBUTION_TABLES.map(
        (entry) =>
          sql`(d.compute = ${entry.compute} AND ${dirtyMatchesColumns("d", entry.columns)})`,
      ),
    ],
    sql` OR `,
  );

/**
 * Recompute and materialize `"ExpenseContribution"` rows for the given
 * Expenses plus, outside an exhaustive pass, all sibling Expenses sharing
 * their Purchases (because `not_charged` depends on Purchase-wide cancellation
 * integrity, which every scope reads in full). Soft-deleted or unpriced
 * Expenses have their rows removed.
 */
export async function refreshExpenseContributions(
  db: Database | DrizzleTransaction,
  expenseIds: readonly string[],
  options: DerivedPublishOptions = {},
): Promise<void> {
  const uniqueIds = [...new Set(expenseIds)].map((id) =>
    parseEntityId("expense", id),
  );
  if (uniqueIds.length === 0) return;

  const q = unwrapDb(db);
  await q.execute(sql`
    ${expenseAllocationSeedsSql({ expenseIds: uniqueIds, expandPurchaseSiblings: !options.exhaustivePass, includeFuture: true })},
    ${largestRemainderRoundingCtesSql("seeded")}, desired AS MATERIALIZED (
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
        ${largestRemainderSignedCentsSql("r")}::bigint AS "amountCents"
      FROM ranked r
      JOIN "Expense" e ON e.id = r."expenseId"
    ), replaced_ids AS MATERIALIZED (
      ${refreshedExpenseIdsSql(uniqueIds, options)}
    ), deleted AS (
      DELETE FROM "ExpenseContribution" ec
      WHERE ec."expenseId" IN (SELECT id FROM replaced_ids)
        AND NOT EXISTS (
          SELECT 1
          FROM desired d
          WHERE d."expenseId" = ec."expenseId"
            AND d.role = ec.role
            AND d."allocationKey" = ec."allocationKey"
        )
    )
    INSERT INTO "ExpenseContribution" (
      "expenseId", role, "allocationKey", "purchaseId", "projectId",
      "ledgerPartyId", "partyDeleted", basis, weight, "amountCents", "updatedAt"
    )
    SELECT
      d."expenseId",
      d.role,
      d."allocationKey",
      d."purchaseId",
      d."projectId",
      d."ledgerPartyId",
      d."partyDeleted",
      d.basis,
      d.weight,
      d."amountCents",
      now()
    FROM desired d
    ON CONFLICT ("expenseId", role, "allocationKey") DO UPDATE SET
      "purchaseId" = EXCLUDED."purchaseId",
      "projectId" = EXCLUDED."projectId",
      "ledgerPartyId" = EXCLUDED."ledgerPartyId",
      "partyDeleted" = EXCLUDED."partyDeleted",
      basis = EXCLUDED.basis,
      weight = EXCLUDED.weight,
      "amountCents" = EXCLUDED."amountCents",
      "updatedAt" = EXCLUDED."updatedAt"
    WHERE (
      "ExpenseContribution"."purchaseId",
      "ExpenseContribution"."projectId",
      "ExpenseContribution"."ledgerPartyId",
      "ExpenseContribution"."partyDeleted",
      "ExpenseContribution".basis,
      "ExpenseContribution".weight,
      "ExpenseContribution"."amountCents"
    ) IS DISTINCT FROM (
      EXCLUDED."purchaseId",
      EXCLUDED."projectId",
      EXCLUDED."ledgerPartyId",
      EXCLUDED."partyDeleted",
      EXCLUDED.basis,
      EXCLUDED.weight,
      EXCLUDED."amountCents"
    )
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
        ), ${largestRemainderRoundingCtesSql("stored")}
        SELECT
          "expenseId",
          "expenseShortcode",
          "projectId",
          role,
          "ledgerPartyId",
          "allocationKey",
          "partyDeleted",
          basis,
          ${largestRemainderSignedCentsSql()}::text AS cents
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

/**
 * Shared dirty-detection CTEs (`dirty_broad`, `scoped_ids`, `dirty_purchases`,
 * `dirty_ids`) for `"ExpenseContribution"`. Passing `gateSql` lets callers
 * short-circuit every CTE inside the same MVCC snapshot when no guest party
 * exists.
 */
const dirtyExpenseContributionsCtesSql = (
  condition: SQL,
  gateSql?: SQL,
): SQL => {
  const gateAnd = gateSql ? sql`${gateSql} AND ` : sql``;
  const narrowGuard = sql`${gateAnd}NOT (SELECT is_broad FROM dirty_broad)`;
  return sql`
    dirty_broad AS MATERIALIZED (
      SELECT ${gateAnd}EXISTS (
        SELECT 1 FROM "DerivedDirtyTarget" d
        WHERE ${broadContributionDirtyConditionSql()}
      ) AS is_broad
    ), scoped_ids AS MATERIALIZED (
      SELECT ${expense.id} AS id, ${expense.purchaseId} AS "purchaseId"
      FROM ${expense}
      WHERE ${gateAnd}${condition}
    ), written_purchases AS MATERIALIZED (
      SELECT d."entityId" AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      WHERE ${narrowGuard}
        AND d.compute = 'table:Purchase'
      UNION
      SELECT fta."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "FinancialTransactionAllocation" fta ON fta.id = d."entityId"
      WHERE ${narrowGuard}
        AND d.compute = 'table:FinancialTransactionAllocation'
      UNION
      SELECT parsed.purchase_id AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'purchaseId', '[]'::jsonb)) AS val
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN val::uuid
        END AS purchase_id
      ) parsed
      WHERE ${narrowGuard}
        AND d.compute = 'table:FinancialTransactionAllocation'
        AND parsed.purchase_id IS NOT NULL
      UNION
      SELECT fta."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "FinancialTransactionAllocation" fta ON fta."transactionId" = d."entityId"
      WHERE ${narrowGuard}
        AND d.compute = 'table:FinancialTransaction'
      UNION
      SELECT fta."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "FinancialTransaction" ft ON ft."accountId" = d."entityId"
      JOIN "FinancialTransactionAllocation" fta ON fta."transactionId" = ft.id AND ${notDeleted("fta")}
      WHERE ${narrowGuard}
        AND d.compute = 'table:FinancialAccount'
        AND ${dirtyMatchesColumns("d", CONTRIBUTION_FINANCIAL_ACCOUNT_COLUMNS)}
      UNION
      SELECT iso."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "ImportSourceClaim" c ON c.id = d."entityId"
      JOIN "ImportSourceClaim" fam
        ON fam.id = coalesce(c."canonicalClaimId", c.id)
        OR fam."canonicalClaimId" = coalesce(c."canonicalClaimId", c.id)
      JOIN "ImportSourceOrder" iso ON iso."sourceClaimId" = fam.id
      WHERE ${narrowGuard}
        AND d.compute = 'table:ImportSourceClaim'
        AND ${dirtyMatchesColumns("d", CONTRIBUTION_IMPORT_SOURCE_CLAIM_COLUMNS)}
        AND iso."purchaseId" IS NOT NULL
      UNION
      SELECT soo."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "SourceOrderObservation" soo ON soo.id = d."entityId"
      WHERE ${narrowGuard}
        AND d.compute = 'table:SourceOrderObservation'
        AND ${dirtyMatchesColumns("d", CONTRIBUTION_SOURCE_ORDER_OBSERVATION_COLUMNS)}
        AND soo."purchaseId" IS NOT NULL
      UNION
      SELECT parsed.purchase_id AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'purchaseId', '[]'::jsonb)) AS val
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN val::uuid
        END AS purchase_id
      ) parsed
      WHERE ${narrowGuard}
        AND d.compute = 'table:SourceOrderObservation'
        AND ${dirtyMatchesColumns("d", CONTRIBUTION_SOURCE_ORDER_OBSERVATION_COLUMNS)}
        AND parsed.purchase_id IS NOT NULL
      UNION
      SELECT parsed.purchase_id AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "Decision" reimport
        ON reimport.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
       AND reimport.field = 'reimport-purchase'
       AND reimport.kind = ${sqlEnumConstant(decisionKind, decisionKind.enum.set)}
       AND reimport.value->>'observationId' = d."entityId"::text
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN (reimport.value->>'purchaseId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (reimport.value->>'purchaseId')::uuid
        END AS purchase_id
      ) parsed
      WHERE ${narrowGuard}
        AND d.compute = 'table:SourceOrderObservation'
        AND ${dirtyMatchesColumns("d", CONTRIBUTION_SOURCE_ORDER_OBSERVATION_COLUMNS)}
        AND parsed.purchase_id IS NOT NULL
      UNION
      SELECT parsed.purchase_id AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "Decision" dec ON dec.id = d."entityId"
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN (dec.value->>'purchaseId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (dec.value->>'purchaseId')::uuid
        END AS purchase_id
      ) parsed
      WHERE ${narrowGuard}
        AND d.compute = 'table:Decision'
        AND dec.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
        AND parsed.purchase_id IS NOT NULL
      UNION
      SELECT parsed.purchase_id AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'value.purchaseId', '[]'::jsonb)) AS val
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN val::uuid
        END AS purchase_id
      ) parsed
      WHERE ${narrowGuard}
        AND d.compute = 'table:Decision'
        AND parsed.purchase_id IS NOT NULL
      UNION
      SELECT iso."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "ImportSourceOrder" iso ON iso.id = d."entityId"
      WHERE ${narrowGuard}
        AND d.compute = 'table:ImportSourceOrder'
        AND iso."purchaseId" IS NOT NULL
      UNION
      SELECT e."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "Expense" e ON e.id = d."entityId"
      WHERE ${narrowGuard}
        AND d.compute = 'table:Expense'
        AND ${dirtyMatchesColumns("d", CONTRIBUTION_EXPENSE_COLUMNS)}
        AND e."purchaseId" IS NOT NULL
      UNION
      SELECT parsed.purchase_id AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'purchaseId', '[]'::jsonb)) AS val
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN val::uuid
        END AS purchase_id
      ) parsed
      WHERE ${narrowGuard}
        AND d.compute = 'table:Expense'
        AND ${dirtyMatchesColumns("d", CONTRIBUTION_EXPENSE_COLUMNS)}
        AND parsed.purchase_id IS NOT NULL
      UNION
      SELECT e."purchaseId"
      FROM "DerivedDirtyTarget" d
      JOIN "ExpenseAttribution" a ON a.id = d."entityId"
      JOIN "Expense" e ON e.id = a."expenseId"
      WHERE ${narrowGuard}
        AND d.compute = 'table:ExpenseAttribution'
        AND e."purchaseId" IS NOT NULL
      UNION
      SELECT e."purchaseId"
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'expenseId', '[]'::jsonb)) AS val
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN val::uuid
        END AS expense_id
      ) parsed
      JOIN "Expense" e ON e.id = parsed.expense_id
      WHERE ${narrowGuard}
        AND d.compute = 'table:ExpenseAttribution'
        AND parsed.expense_id IS NOT NULL
        AND e."purchaseId" IS NOT NULL
      UNION
      SELECT parsed.purchase_id AS "purchaseId"
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'purchaseId', '[]'::jsonb)) AS val
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN val::uuid
        END AS purchase_id
      ) parsed
      WHERE ${narrowGuard}
        AND d.compute = 'table:ImportSourceOrder'
        AND parsed.purchase_id IS NOT NULL
    ), dirty_purchases AS MATERIALIZED (
      -- Evidence can keep naming an absorbed Purchase, so its survivor is dirty too.
      SELECT "purchaseId" FROM written_purchases
      UNION
      SELECT owner."mergedIntoId" FROM written_purchases written
      JOIN "Entity" owner ON owner.id = written."purchaseId"
      WHERE owner."mergedIntoId" IS NOT NULL
    ), dirty_ids AS MATERIALIZED (
      SELECT s.id
      FROM scoped_ids s
      WHERE ${narrowGuard}
        AND NOT EXISTS (SELECT 1 FROM "ExpenseContribution" ec WHERE ec."expenseId" = s.id)
      UNION
      SELECT s.id
      FROM "DerivedDirtyTarget" d
      JOIN scoped_ids s ON s.id = d."entityId"
      WHERE ${narrowGuard}
        AND (
          d.compute = 'expense.contributions'
          OR (d.compute = 'table:Expense' AND ${dirtyMatchesColumns("d", CONTRIBUTION_EXPENSE_COLUMNS)})
        )
      UNION
      SELECT s.id
      FROM "DerivedDirtyTarget" d
      JOIN "ExpenseAttribution" a ON a.id = d."entityId"
      JOIN scoped_ids s ON s.id = a."expenseId"
      WHERE ${narrowGuard}
        AND d.compute = 'table:ExpenseAttribution'
      UNION
      SELECT s.id
      FROM "DerivedDirtyTarget" d
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(d.previous->'expenseId', '[]'::jsonb)) AS val
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN val::uuid
        END AS expense_id
      ) parsed
      JOIN scoped_ids s ON s.id = parsed.expense_id
      WHERE ${narrowGuard}
        AND d.compute = 'table:ExpenseAttribution'
        AND parsed.expense_id IS NOT NULL
      UNION
      SELECT s.id
      FROM scoped_ids s
      WHERE ${narrowGuard}
        AND s."purchaseId" IS NOT NULL
        AND s."purchaseId" IN (SELECT "purchaseId" FROM dirty_purchases)
    )
  `;
};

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
    WITH ${dirtyExpenseContributionsCtesSql(condition)}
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
 * Build self-contained beneficiary attribution weights SQL for guest exclusion.
 *
 * Performs zero preliminary database queries: guest party existence,
 * `"DerivedDirtyTarget"` state, candidate discovery, and live fallback all run
 * inside the caller's single PostgreSQL MVCC snapshot so concurrent writes
 * cannot split guest presence, dirty scope, or candidate IDs from share reads.
 * When no `guest` LedgerParty exists, every downstream CTE short-circuits to
 * zero rows via a one-time filter.
 */
export async function prepareGuestBeneficiaryExclusionWeightsSql(
  _db: Database | DrizzleTransaction,
): Promise<SQL | undefined> {
  const scope: ExpenseAllocationScope = { includeFuture: true };
  const roleSql = sqlEnumConstant(
    contributionRole,
    contributionRole.enum.beneficiary,
  );
  const guestKindSql = sqlEnumConstant(
    ledgerPartyKind,
    ledgerPartyKind.enum.guest,
  );
  const condition = storedScopeCondition(scope);
  const hasGuestGate = sql`(SELECT has_guest FROM has_guest_party)`;
  const isLive = sql`lp.id IS NOT NULL AND NOT raw."partyDeleted" AND ${notDeleted("lp")}`;
  const isDeletedGuest = sql`lp.id IS NOT NULL AND lp.kind = ${guestKindSql} AND (raw."partyDeleted" OR NOT (${notDeleted("lp")}))`;

  return sql`
    -- includes-deleted: keep guest presence, dirty scope, candidate discovery, and live fallback inside one MVCC snapshot
    WITH guest_parties AS MATERIALIZED (
      SELECT lp.id
      FROM "LedgerParty" lp
      WHERE lp.kind = ${guestKindSql}
    ),
    has_guest_party AS MATERIALIZED (
      SELECT EXISTS (SELECT 1 FROM guest_parties) AS has_guest
    ),
    ${dirtyExpenseContributionsCtesSql(condition, hasGuestGate)},
    guest_candidate_ids AS MATERIALIZED (
      SELECT ec."expenseId" AS id
      FROM "ExpenseContribution" ec
      JOIN guest_parties gp ON gp.id = ec."ledgerPartyId"
      WHERE ${hasGuestGate}
        AND NOT (SELECT is_broad FROM dirty_broad)
        AND ec.role = ${roleSql}
      UNION
      SELECT ea."expenseId" AS id
      FROM ${expenseAttribution} ea
      JOIN guest_parties gp ON gp.id = ea."ledgerPartyId"
      WHERE ${hasGuestGate}
        AND NOT (SELECT is_broad FROM dirty_broad)
        AND ea.role = ${roleSql}
        AND ${notDeleted("ea")}
    ),
    live_target_ids AS MATERIALIZED (
      SELECT s.id
      FROM scoped_ids s
      WHERE ${hasGuestGate}
        AND (SELECT is_broad FROM dirty_broad)
      UNION ALL
      SELECT d.id
      FROM dirty_ids d
      WHERE ${hasGuestGate}
        AND NOT (SELECT is_broad FROM dirty_broad)
    )
    SELECT
      raw."expenseId",
      CASE
        WHEN ${isLive} THEN lp.shortcode
        WHEN ${isDeletedGuest} THEN ${DELETED_PARTY_ALLOCATION_PREFIX} || lp.shortcode
        ELSE ${"__unattributed_beneficiary__"}
      END AS "partyKey",
      CASE
        WHEN ${isLive} OR ${isDeletedGuest} THEN lp.name
        ELSE ${"Unattributed"}
      END AS "partyLabel",
      CASE
        WHEN ${isLive} OR ${isDeletedGuest} THEN lp.kind::text
        ELSE NULL::text
      END AS "partyKind",
      sum(raw.weight)::bigint AS weight
    FROM (
      SELECT
        ec."expenseId",
        ec."ledgerPartyId",
        ec."partyDeleted",
        ec.weight
      FROM "ExpenseContribution" ec
      JOIN guest_candidate_ids gc ON gc.id = ec."expenseId"
      JOIN ${expense} ON ${expense.id} = ec."expenseId"
      WHERE ${hasGuestGate}
        AND NOT (SELECT is_broad FROM dirty_broad)
        AND ec.role = ${roleSql}
        AND ${condition}
        AND NOT EXISTS (
          SELECT 1
          FROM dirty_ids d
          WHERE d.id = ec."expenseId"
        )
      UNION ALL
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
      WHERE ${hasGuestGate}
        AND ea.role = ${roleSql}
        AND ${notDeleted("ea")}
        AND ${notDeleted(expense)}
        AND ${isNull(expense.cost)}
        AND (
          (SELECT is_broad FROM dirty_broad)
          OR EXISTS (
            SELECT 1
            FROM guest_candidate_ids gc
            WHERE gc.id = ea."expenseId"
          )
        )
      UNION ALL
      SELECT
        live."expenseId",
        live."ledgerPartyId",
        live."partyDeleted",
        live.weight
      FROM (
        ${expenseAllocationSeedsSql(
          {
            expenseIdsSql: sql`SELECT id FROM live_target_ids`,
            expandPurchaseSiblings: false,
            includeFuture: true,
          },
          { includeProjectId: false },
        )}
        SELECT
          seeded."expenseId",
          seeded."ledgerPartyId",
          seeded."partyDeleted",
          seeded.weight
        FROM seeded
        WHERE seeded.role = ${roleSql}
          AND seeded."expenseId" IN (SELECT id FROM live_target_ids)
      ) live
      WHERE EXISTS (SELECT 1 FROM live_target_ids)
    ) raw
    LEFT JOIN "LedgerParty" lp
      ON lp.id = raw."ledgerPartyId"
    GROUP BY 1, 2, 3, 4
  `;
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

/** Allocate signed cents before excluding guests or filtering parties. The seeded
 * rows carry each report's purchase, category and date alongside its party weights.
 * Only the household's awarded cents are split among active members. */
export function expenseAllocationCtes(effectiveHouseholdSplit: boolean): SQL {
  const householdKind = ledgerPartyKind.enum.household;
  const memberKind = ledgerPartyKind.enum.member;
  const effectiveAllocCtes = effectiveHouseholdSplit
    ? sql`
    effective_members AS MATERIALIZED (${activeHouseholdMembersSql()}),
    allocated AS (
      SELECT
        expense_id,
        purchase_id,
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
          r.purchase_id,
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
          r.purchase_id,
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
      GROUP BY expense_id, purchase_id, category_key, bucket_day, cost_cents, party_key
    )`
    : sql`
    allocated AS (
      SELECT
        expense_id,
        purchase_id,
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

  return sql`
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
        b.purchase_id,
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
    ${effectiveAllocCtes}`;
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
          ${
            dirty.dirtyIds.length > 0
              ? sql`AND ec."expenseId" <> ALL(${uuidArrayParam(dirty.dirtyIds)})`
              : sql``
          }
        ${
          dirty.dirtyIds.length > 0
            ? sql`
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
              `
            : sql``
        }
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
  publish: async (tx, ids, _prepared, _followUpLimit, options) => {
    await refreshExpenseContributions(tx, ids, options);
  },
});
