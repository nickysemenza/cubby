import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type {
  ExpenseId,
  LedgerPartyId,
  OutingId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { allocateProportionalMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { expenseJointAllocationSql } from "~/domains/expense/server/repo/expense-project-allocation";
import type { Database, DrizzleTransaction } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  expenseContribution,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

export type OutingMemberTicketCost = {
  /** Confirmed net ledger share in cents for this member (null if no linked expenses for this member). */
  confirmedTicketPriceCents: number | null;
  /**
   * Strict public-safe confirmed share in cents: ONLY populated when EVERY live
   * vendor expense linked to this outing has explicit recorded beneficiaries
   * (`ExpenseAttribution(role='beneficiary')`). Never uses paying-account or
   * household fallbacks.
   */
  strictPublicConfirmedTicketPriceCents: number | null;
  /** Effective ticket price in cents for internal UI (confirmed wins over historical). */
  effectiveTicketPriceCents: number | null;
  /** Effective ticket price in cents for public export (strict confirmed wins over historical). */
  publicEffectiveTicketPriceCents: number | null;
  ticketPriceSource: "expense" | "historical" | "none";
  hasDualTicketPrice: boolean;
  /** True when at least one live confirmed vendor expense is linked to this outing. */
  hasLinkedExpenses: boolean;
};

type ExpenseRow = {
  id: ExpenseId;
  outingId: OutingId | null;
  purchaseId: PurchaseId | null;
  lineKind: string;
  costMinor: bigint | null;
};

type AllocatedAdjustmentRow = {
  principalExpenseId: ExpenseId;
  attributedCents: bigint;
};

type ExplicitBeneficiaryRow = {
  expenseId: ExpenseId;
  ledgerPartyId: LedgerPartyId | null;
  weight: number;
};

type ContributionRow = {
  expenseId: ExpenseId;
  ledgerPartyId: LedgerPartyId | null;
  weight: bigint;
};

function compareOptionalId(a: string | null, b: string | null): number {
  const left = a ?? "";
  const right = b ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Split a signed minor-unit total across non-negative weights via the shared
 * `allocateProportionalMinor` helper. Magnitude is rounded before reapplying
 * sign so negative ties break identically to `ExpenseContribution` and
 * `expenseJointAllocationSql` (and full refunds cancel tied charges to 0n).
 */
function splitSignedMinor(
  totalMinor: bigint,
  weights: readonly bigint[],
): bigint[] {
  if (weights.length === 0 || totalMinor === 0n) {
    return weights.map(() => 0n);
  }
  const totalWeight = weights.reduce((acc, weight) => acc + weight, 0n);
  if (totalWeight <= 0n) {
    return weights.map(() => 0n);
  }
  if (totalMinor < 0n) {
    return allocateProportionalMinor(-totalMinor, weights).map(
      (share) => -share,
    );
  }
  return allocateProportionalMinor(totalMinor, weights);
}

/**
 * Pure computation of per-(outingId, ledgerPartyId) ticket costs from loaded
 * ledger rows, canonical purchase-adjustment shares, and historical fallbacks.
 */
export function computeOutingTicketCosts(input: {
  outingExpenses: readonly ExpenseRow[];
  allocatedAdjustments: readonly AllocatedAdjustmentRow[];
  explicitBeneficiaries: readonly ExplicitBeneficiaryRow[];
  contributions: readonly ContributionRow[];
  historicalByOutingParty: ReadonlyMap<string, number | null>;
}): Map<string, OutingMemberTicketCost> {
  const expensesByOuting = new Map<OutingId, ExpenseRow[]>();
  for (const row of input.outingExpenses) {
    if (!row.outingId) continue;
    const list = expensesByOuting.get(row.outingId) ?? [];
    list.push(row);
    expensesByOuting.set(row.outingId, list);
  }

  const allocatedAdjustmentByExpenseId = new Map<ExpenseId, bigint>();
  for (const row of input.allocatedAdjustments) {
    allocatedAdjustmentByExpenseId.set(
      row.principalExpenseId,
      (allocatedAdjustmentByExpenseId.get(row.principalExpenseId) ?? 0n) +
        row.attributedCents,
    );
  }

  const explicitByExpense = groupBy(
    input.explicitBeneficiaries,
    (row) => row.expenseId,
  );
  const contributionsByExpense = groupBy(
    input.contributions,
    (row) => row.expenseId,
  );
  const confirmedByKey = new Map<string, bigint>();
  const outingAllExplicit = new Map<OutingId, boolean>();

  for (const [outingId, rows] of expensesByOuting) {
    const pricedRows = rows.filter((r) => r.costMinor !== null);
    // One incomplete line keeps the entire outing on the public historical fallback.
    outingAllExplicit.set(
      outingId,
      rows.every(
        (row) =>
          row.costMinor !== null &&
          explicitByExpense[row.id]?.some((entry) => entry.weight > 0),
      ),
    );

    for (const row of pricedRows) {
      const baseCents = row.costMinor ?? 0n;
      const adjustmentCents =
        row.lineKind === expenseLineKindSchema.enum.principal
          ? (allocatedAdjustmentByExpenseId.get(row.id) ?? 0n)
          : 0n;
      const lineTotalCents = baseCents + adjustmentCents;

      const beneficiaries =
        explicitByExpense[row.id] ?? contributionsByExpense[row.id];
      if (!beneficiaries) continue;
      const ordered = beneficiaries.toSorted((a, b) =>
        compareOptionalId(a.ledgerPartyId, b.ledgerPartyId),
      );
      const splits = splitSignedMinor(
        lineTotalCents,
        ordered.map((entry) => BigInt(entry.weight)),
      );
      ordered.forEach((entry, index) => {
        if (!entry.ledgerPartyId) return;
        const key = `${outingId}:${entry.ledgerPartyId}`;
        confirmedByKey.set(
          key,
          (confirmedByKey.get(key) ?? 0n) + splits[index]!,
        );
      });
    }
  }

  // Collect every (outingId, ledgerPartyId) key that has either confirmed or historical data.
  const allKeys = new Set<string>([
    ...confirmedByKey.keys(),
    ...input.historicalByOutingParty.keys(),
  ]);

  const result = new Map<string, OutingMemberTicketCost>();
  for (const key of allKeys) {
    const [outingId] = key.split(":") as [OutingId, LedgerPartyId];
    const hasLinkedExpenses = expensesByOuting.has(outingId);
    const confirmedRaw = confirmedByKey.get(key);
    const confirmedTicketPriceCents =
      confirmedRaw !== undefined ? Number(confirmedRaw) : null;
    const strictPublicConfirmedTicketPriceCents = outingAllExplicit.get(
      outingId,
    )
      ? confirmedTicketPriceCents
      : null;
    const historical = input.historicalByOutingParty.get(key) ?? null;

    const effectiveTicketPriceCents =
      confirmedTicketPriceCents !== null
        ? confirmedTicketPriceCents
        : historical;
    const publicEffectiveTicketPriceCents =
      strictPublicConfirmedTicketPriceCents !== null
        ? strictPublicConfirmedTicketPriceCents
        : historical;
    const ticketPriceSource: "expense" | "historical" | "none" =
      confirmedTicketPriceCents !== null
        ? "expense"
        : historical !== null
          ? "historical"
          : "none";
    const hasDualTicketPrice =
      confirmedTicketPriceCents !== null && historical !== null;

    result.set(key, {
      confirmedTicketPriceCents,
      strictPublicConfirmedTicketPriceCents,
      effectiveTicketPriceCents,
      publicEffectiveTicketPriceCents,
      ticketPriceSource,
      hasDualTicketPrice,
      hasLinkedExpenses,
    });
  }
  return result;
}

/**
 * Load dual-layer ticket costs for a batch of outings and historical attendance fallbacks.
 */
export async function loadOutingTicketCosts(
  db: Database | DrizzleTransaction,
  outingIds: readonly OutingId[],
  historicalByOutingParty: ReadonlyMap<string, number | null>,
): Promise<Map<string, OutingMemberTicketCost>> {
  if (outingIds.length === 0) return new Map();
  const queryDb = repositoryQueries(db);

  const outingExpenses = await queryDb
    .select({
      id: expense.id,
      outingId: expense.outingId,
      purchaseId: expense.purchaseId,
      lineKind: expense.lineKind,
      costMinor: expense.cost,
    })
    .from(expense)
    .where(
      and(
        inArray(expense.outingId, [...outingIds]),
        eq(expense.economicRole, "vendor"),
        actualExpense(expense.future),
        notDeleted(expense),
      ),
    );

  const expenseIds = outingExpenses.map((row) => row.id);
  const outingPrincipals = outingExpenses.filter(
    (row) =>
      row.lineKind === expenseLineKindSchema.enum.principal &&
      row.purchaseId !== null,
  );
  const outingPrincipalIds = outingPrincipals.map((row) => row.id);
  const purchaseIds = [
    ...new Set(
      outingPrincipals
        .map((row) => row.purchaseId)
        .filter((id): id is PurchaseId => id !== null),
    ),
  ];

  const vendorRole = sqlEnumConstant(
    expenseEconomicRoleSchema,
    expenseEconomicRoleSchema.enum.vendor,
  );
  const principalKind = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.principal,
  );
  const unclassifiedKind = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.unclassified,
  );

  const [allocatedAdjustments, explicitBeneficiaries, contributions] =
    await Promise.all([
      purchaseIds.length > 0 && outingPrincipalIds.length > 0
        ? queryDb
            .execute<{
              principalExpenseId: ExpenseId;
              attributedCents: string;
            }>(sql`
              SELECT
                alloc."principalExpenseId",
                sum(alloc."attributedCents"::bigint)::text AS "attributedCents"
              FROM (${expenseJointAllocationSql(
                {
                  select: sql`
                    SELECT adj."id"
                    FROM "Expense" adj
                    WHERE adj."purchaseId" = ANY(${uuidArrayParam(purchaseIds)})
                      AND adj."outingId" IS NULL
                      AND adj."economicRole" = ${vendorRole}
                      AND ${actualExpense(sql`adj."future"`)}
                      AND ${notDeleted("adj")}
                      AND adj."lineKind" NOT IN (${principalKind}, ${unclassifiedKind})
                  `,
                },
                undefined,
                {
                  categories: false,
                  productCategories: false,
                  trades: false,
                  projects: false,
                  actualVendorPrincipalsOnly: true,
                },
              )}) alloc
              WHERE alloc."principalExpenseId" = ANY(${uuidArrayParam(outingPrincipalIds)})
                AND alloc."attributedCents" IS NOT NULL
              GROUP BY alloc."principalExpenseId"
            `)
            .then((result) =>
              result.rows.map((row) => ({
                principalExpenseId: row.principalExpenseId,
                attributedCents: BigInt(row.attributedCents),
              })),
            )
        : Promise.resolve<AllocatedAdjustmentRow[]>([]),
      expenseIds.length > 0
        ? queryDb
            .select({
              expenseId: expenseAttribution.expenseId,
              ledgerPartyId: expenseAttribution.ledgerPartyId,
              weight: expenseAttribution.weight,
            })
            .from(expenseAttribution)
            .where(
              and(
                inArray(expenseAttribution.expenseId, expenseIds),
                eq(expenseAttribution.role, "beneficiary"),
                notDeleted(expenseAttribution),
              ),
            )
        : Promise.resolve([]),
      expenseIds.length > 0
        ? queryDb
            .select({
              expenseId: expenseContribution.expenseId,
              ledgerPartyId: expenseContribution.ledgerPartyId,
              weight: expenseContribution.weight,
            })
            .from(expenseContribution)
            .where(
              and(
                inArray(expenseContribution.expenseId, expenseIds),
                eq(expenseContribution.role, "beneficiary"),
                isNull(expenseContribution.projectId),
              ),
            )
        : Promise.resolve([]),
    ]);

  return computeOutingTicketCosts({
    outingExpenses,
    allocatedAdjustments,
    explicitBeneficiaries,
    contributions,
    historicalByOutingParty,
  });
}
