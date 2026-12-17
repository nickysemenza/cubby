import { expenseBeneficiaryEvidence } from "@cubby/schemas/expense-beneficiaries";
import { parseEntityId, type ExpenseId } from "@cubby/schemas/identifiers";
import { contributionRole } from "@cubby/schemas/ledger-party";
import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import {
  DELETED_PARTY_ALLOCATION_PREFIX,
  expenseAllocationSeedsSql,
  explicitAttributionAllocationKey,
  type ExpenseAllocationRow,
  type ExpenseAllocationScope,
} from "~/domains/household-contribution/server/repo/allocation-seeds";
import { loadStoredOrLiveExpenseAllocations } from "~/domains/household-contribution/server/repo/expense-contribution-store";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, purchase } from "~/server/db/schema";

export {
  DELETED_PARTY_ALLOCATION_PREFIX,
  explicitAttributionAllocationKey,
  type ExpenseAllocationRow,
  type ExpenseAllocationScope,
};

type RawAllocationRow = Omit<ExpenseAllocationRow, "cents"> & {
  cents: string | number;
};

/** Live cost selection and largest-remainder rounding (used by materializer, parity tests, and dirty-row fallback). */
export async function loadExpenseAllocationsLive(
  db: Database | DrizzleTransaction,
  scope: ExpenseAllocationScope,
): Promise<ExpenseAllocationRow[]> {
  if (scope.projectIds?.length === 0 || scope.expenseIds?.length === 0)
    return [];
  const result = await unwrapDb(db).execute<RawAllocationRow>(sql`
    ${expenseAllocationSeedsSql(scope)}, weighted AS (
      SELECT
        seeded.*,
        sum(weight) OVER (PARTITION BY "expenseId", role) AS total_weight
      FROM seeded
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
          ORDER BY fractional_remainder DESC,
            "allocationKey" ASC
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
  `);
  return result.rows.map((row) => ({ ...row, cents: BigInt(row.cents) }));
}

/** Serves materialized `"ExpenseContribution"` rows with targeted live fallback for dirty rows. */
export async function loadExpenseAllocations(
  db: Database | DrizzleTransaction,
  scope: ExpenseAllocationScope,
): Promise<ExpenseAllocationRow[]> {
  return loadStoredOrLiveExpenseAllocations(
    db,
    scope,
    loadExpenseAllocationsLive,
  );
}

const beneficiarySeedRow = expenseBeneficiaryEvidence
  .omit({ contributors: true })
  .extend({
    expenseId: z.string(),
    expenseShortcode: z.string(),
    expenseName: z.string(),
    purchaseShortcode: z.string().nullable(),
    purchaseName: z.string().nullable(),
  });

/** Same seed policy as monetary allocation; unpriced lines retain only recorded identities. */
export async function loadExpenseBeneficiaryPortions(
  db: Database | DrizzleTransaction,
  ids: readonly ExpenseId[],
): Promise<Map<ExpenseId, z.output<typeof expenseBeneficiaryEvidence>[]>> {
  if (ids.length === 0) return new Map();
  const result = await unwrapDb(db).execute(
    sql`
    ${expenseAllocationSeedsSql({ expenseIds: ids, includeFuture: true }, { includeUnpriced: true })}
    SELECT s."expenseId", s."expenseShortcode", e.name AS "expenseName",
      p.shortcode AS "partyId", p.name AS "partyName", s."allocationKey",
      s.weight::text AS weight, s.basis,
      purchase.shortcode AS "purchaseShortcode", purchase."displayLabel" AS "purchaseName"
    FROM seeded s
    JOIN "Expense" e ON e.id = s."expenseId"
    LEFT JOIN "LedgerParty" p ON p.id = s."ledgerPartyId" AND ${notDeleted(alias(ledgerParty, "p"))}
    LEFT JOIN "Purchase" purchase ON purchase.id = e."purchaseId" AND ${notDeleted(alias(purchase, "purchase"))}
    WHERE s.role = ${contributionRole.enum.beneficiary}
      AND (s.cost_cents IS NOT NULL OR s.basis = ${expenseBeneficiaryEvidence.shape.basis.enum.recorded})
    ORDER BY s."expenseId", s."allocationKey"`,
    "objects",
  );
  const out = new Map<
    ExpenseId,
    z.output<typeof expenseBeneficiaryEvidence>[]
  >();
  for (const row of z.array(beneficiarySeedRow).parse(result)) {
    const id = parseEntityId("expense", row.expenseId);
    const portions = out.get(id) ?? [];
    portions.push(
      expenseBeneficiaryEvidence.parse({
        ...row,
        contributors: [
          {
            entityKind: "expense",
            entityId: row.expenseShortcode,
            name: row.expenseName,
          },
          ...(row.basis !== "recorded" && row.purchaseShortcode
            ? [
                {
                  entityKind: "purchase",
                  entityId: row.purchaseShortcode,
                  name: row.purchaseName,
                },
              ]
            : []),
        ],
      }),
    );
    out.set(id, portions);
  }
  return out;
}
