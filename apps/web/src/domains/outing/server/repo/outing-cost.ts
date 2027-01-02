import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type {
  ExpenseId,
  LedgerPartyId,
  OutingId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { allocateProportionalMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { effectiveExpenseOutingSql } from "~/domains/expense/server/repo/expense-inheritance";
import { expenseJointAllocationSql } from "~/domains/expense/server/repo/expense-project-allocation";
import { apportionSharesAcrossParties } from "~/domains/expense/server/repo/flow-sankey";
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
  effectiveTicketPriceCents: number | null;
  /**
   * Strict public-safe confirmed share in cents: ONLY populated when EVERY live
   * vendor expense linked to this outing has explicit recorded beneficiaries
   * (`ExpenseAttribution(role='beneficiary')`). Never uses paying-account or
   * household fallbacks.
   */
  publicEffectiveTicketPriceCents: number | null;
  /** True when at least one live confirmed vendor expense is linked to this outing. */
  hasLinkedExpenses: boolean;
};

type ExpenseRow = {
  id: ExpenseId;
  outingId: OutingId | null;
  purchaseId: PurchaseId | null;
  economicRole?: string;
  lineKind: string;
  costMinor: bigint | null;
};

/** One adjustment's share on one of its Purchase's principals. */
type AllocatedAdjustmentRow = {
  adjustmentExpenseId: ExpenseId;
  /** Null when the Purchase has no principal to carry the share. */
  principalExpenseId: ExpenseId | null;
  attributedCents: bigint;
};

type ExplicitBeneficiaryRow = {
  expenseId: ExpenseId;
  ledgerPartyId: LedgerPartyId | null;
  weight: number;
};

type BeneficiaryCents = { ledgerPartyId: LedgerPartyId | null; cents: bigint };

type PrincipalAdjustments = {
  /** Unassigned adjustment cents, split like the principal itself. */
  sharedCents: bigint;
  /** Cents of adjustments that name their own beneficiaries. */
  assigned: BeneficiaryCents[];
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

const byLedgerParty = <T extends { ledgerPartyId: LedgerPartyId | null }>(
  rows: readonly T[],
) =>
  rows.toSorted((a, b) => compareOptionalId(a.ledgerPartyId, b.ledgerPartyId));

/** Split one Expense amount across its beneficiaries, ties by party id. */
export function splitAcrossBeneficiaries(
  totalMinor: bigint,
  beneficiaries: readonly {
    ledgerPartyId: LedgerPartyId | null;
    weight: number | bigint;
  }[],
): BeneficiaryCents[] {
  const ordered = byLedgerParty(beneficiaries);
  const splits = splitSignedMinor(
    totalMinor,
    ordered.map((entry) => BigInt(entry.weight)),
  );
  return ordered.map((entry, index) => ({
    ledgerPartyId: entry.ledgerPartyId,
    cents: splits[index]!,
  }));
}

/**
 * Purchase adjustments per principal. One that names its own beneficiaries is
 * charged only to them; any other follows the principal's own split. An
 * assigned adjustment is apportioned across every principal of its Purchase,
 * in scope or not, so its rounding never depends on which outings were read.
 */
export function splitAdjustmentsByPrincipal(
  allocated: readonly AllocatedAdjustmentRow[],
  explicitBeneficiaries: readonly ExplicitBeneficiaryRow[],
): Map<ExpenseId, PrincipalAdjustments> {
  const result = new Map<ExpenseId, PrincipalAdjustments>();
  const at = (principalExpenseId: ExpenseId) => {
    const entry = result.get(principalExpenseId) ?? {
      sharedCents: 0n,
      assigned: [],
    };
    result.set(principalExpenseId, entry);
    return entry;
  };
  const explicitByExpense = groupBy(
    explicitBeneficiaries,
    (row) => row.expenseId,
  );
  const sharesByAdjustment = groupBy(
    allocated,
    (row) => row.adjustmentExpenseId,
  );
  for (const [adjustmentId, shares] of Object.entries(sharesByAdjustment)) {
    const parties = byLedgerParty(
      explicitByExpense[adjustmentId as ExpenseId] ?? [],
    );
    const cells = parties.length
      ? apportionSharesAcrossParties(
          shares.map((share) => share.attributedCents),
          parties.map((party) => BigInt(party.weight)),
        )
      : null;
    shares.forEach((share, shareIndex) => {
      if (!share.principalExpenseId) return;
      const entry = at(share.principalExpenseId);
      if (!cells) {
        entry.sharedCents += share.attributedCents;
        return;
      }
      parties.forEach((party, partyIndex) => {
        entry.assigned.push({
          ledgerPartyId: party.ledgerPartyId,
          cents: cells[shareIndex]![partyIndex]!,
        });
      });
    });
  }
  return result;
}

/**
 * Pure computation of per-(outingId, ledgerPartyId) ticket costs from loaded
 * ledger rows and canonical purchase-adjustment shares.
 */
export function computeOutingTicketCosts(input: {
  outingExpenses: readonly ExpenseRow[];
  allocatedAdjustments: readonly AllocatedAdjustmentRow[];
  explicitBeneficiaries: readonly ExplicitBeneficiaryRow[];
  contributions: readonly ContributionRow[];
}): Map<string, OutingMemberTicketCost> {
  const expensesByOuting = new Map<OutingId, ExpenseRow[]>();
  for (const row of input.outingExpenses) {
    if (!row.outingId) continue;
    const list = expensesByOuting.get(row.outingId) ?? [];
    list.push(row);
    expensesByOuting.set(row.outingId, list);
  }

  const adjustmentsByPrincipal = splitAdjustmentsByPrincipal(
    input.allocatedAdjustments,
    input.explicitBeneficiaries,
  );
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
    const pricedRows = rows.filter(
      (r): r is typeof r & { costMinor: bigint } => r.costMinor !== null,
    );
    // One incomplete line keeps the entire outing on the public historical fallback.
    outingAllExplicit.set(
      outingId,
      rows.every(
        (row) =>
          row.costMinor !== null &&
          explicitByExpense[row.id]?.some((entry) => entry.weight > 0),
      ),
    );

    const addCents = (shares: readonly BeneficiaryCents[]) => {
      for (const { ledgerPartyId, cents } of shares) {
        if (!ledgerPartyId) continue;
        const key = `${outingId}:${ledgerPartyId}`;
        confirmedByKey.set(key, (confirmedByKey.get(key) ?? 0n) + cents);
      }
    };
    for (const row of pricedRows) {
      const adjustments =
        row.economicRole !== expenseEconomicRoleSchema.enum.reimbursement &&
        row.lineKind === expenseLineKindSchema.enum.principal
          ? adjustmentsByPrincipal.get(row.id)
          : undefined;
      // A fee can name someone who holds no ticket, so it counts on its own.
      addCents(adjustments?.assigned ?? []);
      addCents(
        splitAcrossBeneficiaries(
          row.costMinor + (adjustments?.sharedCents ?? 0n),
          explicitByExpense[row.id] ?? contributionsByExpense[row.id] ?? [],
        ),
      );
    }
  }

  const result = new Map<string, OutingMemberTicketCost>();
  for (const [key, confirmedRaw] of confirmedByKey) {
    const [outingId] = key.split(":") as [OutingId, LedgerPartyId];
    const effectiveTicketPriceCents = Number(confirmedRaw);
    const publicEffectiveTicketPriceCents = outingAllExplicit.get(outingId)
      ? effectiveTicketPriceCents
      : null;

    result.set(key, {
      effectiveTicketPriceCents,
      publicEffectiveTicketPriceCents,
      hasLinkedExpenses: true,
    });
  }
  return result;
}

/**
 * Every share of the vendor adjustments on `purchaseIds` that `scope` admits,
 * with the beneficiaries those adjustments name. `scope` filters the
 * adjustment, aliased `adj`; each caller leaves out the ones it already counts
 * as expenses of their own.
 */
export async function loadPurchaseAdjustments(
  queryDb: ReturnType<typeof repositoryQueries>,
  purchaseIds: readonly PurchaseId[],
  scope: SQL,
): Promise<{
  allocatedAdjustments: AllocatedAdjustmentRow[];
  adjustmentBeneficiaries: ExplicitBeneficiaryRow[];
}> {
  if (purchaseIds.length === 0)
    return { allocatedAdjustments: [], adjustmentBeneficiaries: [] };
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
  const { rows } = await queryDb.execute<{
    adjustmentExpenseId: ExpenseId;
    principalExpenseId: ExpenseId | null;
    attributedCents: string;
  }>(sql`
    SELECT
      alloc."expenseId" AS "adjustmentExpenseId",
      alloc."principalExpenseId",
      sum(alloc."attributedCents"::bigint)::text AS "attributedCents"
    FROM (${expenseJointAllocationSql(
      {
        select: sql`
          SELECT adj."id"
          FROM "Expense" adj
          WHERE adj."purchaseId" = ANY(${uuidArrayParam(purchaseIds)})
            AND ${scope}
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
    WHERE alloc."attributedCents" IS NOT NULL
    GROUP BY alloc."expenseId", alloc."principalExpenseId"
    ORDER BY alloc."expenseId", alloc."principalExpenseId" NULLS LAST
  `);
  const allocatedAdjustments = rows.map((row) => ({
    ...row,
    attributedCents: BigInt(row.attributedCents),
  }));
  return {
    allocatedAdjustments,
    adjustmentBeneficiaries: await loadExplicitBeneficiaries(queryDb, [
      ...new Set(allocatedAdjustments.map((row) => row.adjustmentExpenseId)),
    ]),
  };
}

/** The beneficiaries recorded on each Expense itself, without any fallback. */
export async function loadExplicitBeneficiaries(
  queryDb: ReturnType<typeof repositoryQueries>,
  expenseIds: readonly ExpenseId[],
): Promise<ExplicitBeneficiaryRow[]> {
  if (expenseIds.length === 0) return [];
  return queryDb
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
    );
}

/**
 * Load ledger-derived ticket costs for a batch of outings, including both
 * directly attributed expenses (`Expense.outingId`) and expenses inheriting
 * `Purchase.defaultOutingId`.
 */
export async function loadOutingTicketCosts(
  db: Database | DrizzleTransaction,
  outingIds: readonly OutingId[],
): Promise<Map<string, OutingMemberTicketCost>> {
  if (outingIds.length === 0) return new Map();
  const queryDb = repositoryQueries(db);
  const effectiveOutingId = effectiveExpenseOutingSql('"Expense"');

  const outingExpenses = await queryDb
    .select({
      id: expense.id,
      outingId: effectiveOutingId,
      purchaseId: expense.purchaseId,
      economicRole: expense.economicRole,
      lineKind: expense.lineKind,
      costMinor: expense.cost,
    })
    .from(expense)
    .where(
      and(
        sql`${effectiveOutingId} = ANY(${uuidArrayParam(outingIds)})`,
        inArray(expense.economicRole, [
          expenseEconomicRoleSchema.enum.vendor,
          expenseEconomicRoleSchema.enum.reimbursement,
        ]),
        actualExpense(expense.future),
        notDeleted(expense),
      ),
    );

  const expenseIds = outingExpenses.map((row) => row.id);
  const outingPrincipals = outingExpenses.filter(
    (row) =>
      row.economicRole === expenseEconomicRoleSchema.enum.vendor &&
      row.lineKind === expenseLineKindSchema.enum.principal &&
      row.purchaseId !== null,
  );
  const purchaseIds = [
    ...new Set(
      outingPrincipals
        .map((row) => row.purchaseId)
        .filter((id): id is PurchaseId => id !== null),
    ),
  ];

  const [adjustments, explicitBeneficiaries, contributions] = await Promise.all(
    [
      // An adjustment with its own outing is already one of that outing's rows.
      loadPurchaseAdjustments(
        queryDb,
        purchaseIds,
        sql`adj."outingId" IS NULL`,
      ),
      loadExplicitBeneficiaries(queryDb, expenseIds),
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
              ),
            )
        : Promise.resolve([]),
    ],
  );

  return computeOutingTicketCosts({
    outingExpenses,
    allocatedAdjustments: adjustments.allocatedAdjustments,
    explicitBeneficiaries: [
      ...explicitBeneficiaries,
      ...adjustments.adjustmentBeneficiaries,
    ],
    contributions,
  });
}
