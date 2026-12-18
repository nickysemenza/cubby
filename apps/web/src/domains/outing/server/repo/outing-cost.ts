import type {
  ExpenseId,
  LedgerPartyId,
  OutingId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  expenseContribution,
} from "~/server/db/schema";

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
  /** True when at least one live vendor expense is linked to this outing. */
  hasLinkedExpenses: boolean;
};

type ExpenseRow = {
  id: ExpenseId;
  outingId: OutingId | null;
  purchaseId: PurchaseId | null;
  lineKind: string;
  costMinor: bigint | null;
};

type ExplicitBeneficiaryRow = {
  expenseId: ExpenseId;
  ledgerPartyId: LedgerPartyId | null;
  weight: number;
};

type ContributionRow = {
  expenseId: ExpenseId;
  ledgerPartyId: LedgerPartyId | null;
  amountCents: bigint;
};

/**
 * Largest-remainder integer cents split across positive weights, preserving
 * the exact signed sum.
 */
export function splitCentsByWeights(
  totalCents: bigint,
  weights: readonly bigint[],
): bigint[] {
  if (weights.length === 0) return [];
  const totalWeight = weights.reduce((acc, w) => acc + w, 0n);
  if (totalWeight <= 0n || totalCents === 0n) {
    return weights.map(() => 0n);
  }
  const sign = totalCents < 0n ? -1n : 1n;
  const absTotal = totalCents < 0n ? -totalCents : totalCents;
  const shares = weights.map((weight, index) => {
    const numerator = absTotal * weight;
    return {
      index,
      floor: numerator / totalWeight,
      remainder: numerator % totalWeight,
    };
  });
  let leftover =
    absTotal - shares.reduce((acc, entry) => acc + entry.floor, 0n);
  const byRemainder = [...shares].sort((a, b) => {
    if (b.remainder !== a.remainder) return b.remainder > a.remainder ? 1 : -1;
    return a.index - b.index;
  });
  for (let i = 0; i < byRemainder.length && leftover > 0n; i += 1) {
    byRemainder[i]!.floor += 1n;
    leftover -= 1n;
  }
  const out = Array.from({ length: weights.length }, () => 0n);
  for (const entry of shares) {
    out[entry.index] = entry.floor * sign;
  }
  return out;
}

/**
 * Pure computation of per-(outingId, ledgerPartyId) ticket costs from loaded
 * ledger rows and historical fallback cents.
 */
export function computeOutingTicketCosts(input: {
  outingIds: readonly OutingId[];
  outingExpenses: readonly ExpenseRow[];
  purchasePeerExpenses: readonly ExpenseRow[];
  explicitBeneficiaries: readonly ExplicitBeneficiaryRow[];
  contributions: readonly ContributionRow[];
  historicalByOutingParty: ReadonlyMap<string, number | null>;
}): Map<string, OutingMemberTicketCost> {
  const outingIdsWithExpenses = new Set<OutingId>();
  const expensesByOuting = new Map<OutingId, ExpenseRow[]>();
  for (const row of input.outingExpenses) {
    if (!row.outingId) continue;
    outingIdsWithExpenses.add(row.outingId);
    const list = expensesByOuting.get(row.outingId) ?? [];
    list.push(row);
    expensesByOuting.set(row.outingId, list);
  }

  // Compute purchase-level unattributed adjustment allocation per principal line.
  const peersByPurchase = new Map<PurchaseId, ExpenseRow[]>();
  for (const row of input.purchasePeerExpenses) {
    if (!row.purchaseId) continue;
    const list = peersByPurchase.get(row.purchaseId) ?? [];
    list.push(row);
    peersByPurchase.set(row.purchaseId, list);
  }

  const allocatedAdjustmentByExpenseId = new Map<ExpenseId, bigint>();
  for (const [, rows] of peersByPurchase) {
    const principals = rows.filter(
      (r) =>
        (r.lineKind === "principal" || r.lineKind === "unclassified") &&
        r.costMinor !== null &&
        r.costMinor > 0n,
    );
    const sharedAdjustments = rows.filter(
      (r) =>
        r.outingId === null &&
        r.lineKind !== "principal" &&
        r.lineKind !== "unclassified" &&
        r.costMinor !== null &&
        r.costMinor !== 0n,
    );
    if (principals.length === 0 || sharedAdjustments.length === 0) continue;
    const adjustmentSum = sharedAdjustments.reduce(
      (acc, r) => acc + (r.costMinor ?? 0n),
      0n,
    );
    const weights = principals.map((r) => r.costMinor ?? 0n);
    const splits = splitCentsByWeights(adjustmentSum, weights);
    principals.forEach((principal, idx) => {
      const share = splits[idx] ?? 0n;
      allocatedAdjustmentByExpenseId.set(
        principal.id,
        (allocatedAdjustmentByExpenseId.get(principal.id) ?? 0n) + share,
      );
    });
  }

  // Group explicit beneficiary attributions and materialized contributions by expenseId.
  const explicitByExpense = new Map<ExpenseId, ExplicitBeneficiaryRow[]>();
  for (const row of input.explicitBeneficiaries) {
    const list = explicitByExpense.get(row.expenseId) ?? [];
    list.push(row);
    explicitByExpense.set(row.expenseId, list);
  }

  const contributionsByExpense = new Map<ExpenseId, ContributionRow[]>();
  for (const row of input.contributions) {
    const list = contributionsByExpense.get(row.expenseId) ?? [];
    list.push(row);
    contributionsByExpense.set(row.expenseId, list);
  }

  // Accumulate per-(outingId, ledgerPartyId) totals.
  const confirmedByKey = new Map<string, bigint>();
  const strictConfirmedByKey = new Map<string, bigint>();
  const outingAllExplicit = new Map<OutingId, boolean>();

  for (const [outingId, rows] of expensesByOuting) {
    const pricedRows = rows.filter((r) => r.costMinor !== null);
    const allHaveExplicitBeneficiaries =
      pricedRows.length > 0 &&
      pricedRows.every((r) => {
        const exp = explicitByExpense.get(r.id);
        return exp !== undefined && exp.length > 0;
      });
    outingAllExplicit.set(outingId, allHaveExplicitBeneficiaries);

    for (const row of pricedRows) {
      const baseCents = row.costMinor ?? 0n;
      const adjustmentCents = allocatedAdjustmentByExpenseId.get(row.id) ?? 0n;
      const lineTotalCents = baseCents + adjustmentCents;

      const explicit = explicitByExpense.get(row.id);
      if (explicit && explicit.length > 0) {
        const ordered = [...explicit].sort((a, b) =>
          (a.ledgerPartyId ?? "").localeCompare(b.ledgerPartyId ?? ""),
        );
        const splits = splitCentsByWeights(
          lineTotalCents,
          ordered.map((e) => BigInt(Math.max(0, e.weight))),
        );
        ordered.forEach((entry, idx) => {
          if (!entry.ledgerPartyId) return;
          const key = `${outingId}:${entry.ledgerPartyId}`;
          const share = splits[idx] ?? 0n;
          confirmedByKey.set(key, (confirmedByKey.get(key) ?? 0n) + share);
          if (allHaveExplicitBeneficiaries) {
            strictConfirmedByKey.set(
              key,
              (strictConfirmedByKey.get(key) ?? 0n) + share,
            );
          }
        });
      } else {
        // Fallback for internal UI only: materialized ExpenseContribution rows.
        const contribs = contributionsByExpense.get(row.id) ?? [];
        const contribTotal = contribs.reduce(
          (acc, c) => acc + c.amountCents,
          0n,
        );
        if (contribs.length > 0 && contribTotal !== 0n) {
          const ordered = [...contribs].sort((a, b) =>
            (a.ledgerPartyId ?? "").localeCompare(b.ledgerPartyId ?? ""),
          );
          const weights = ordered.map((c) =>
            c.amountCents < 0n ? -c.amountCents : c.amountCents,
          );
          const splits = splitCentsByWeights(lineTotalCents, weights);
          ordered.forEach((entry, idx) => {
            if (!entry.ledgerPartyId) return;
            const key = `${outingId}:${entry.ledgerPartyId}`;
            const share = splits[idx] ?? 0n;
            confirmedByKey.set(key, (confirmedByKey.get(key) ?? 0n) + share);
          });
        }
      }
    }
  }

  // Collect every (outingId, ledgerPartyId) key that has either confirmed or historical data.
  const allKeys = new Set<string>([
    ...confirmedByKey.keys(),
    ...strictConfirmedByKey.keys(),
    ...input.historicalByOutingParty.keys(),
  ]);

  const result = new Map<string, OutingMemberTicketCost>();
  for (const key of allKeys) {
    const [outingId] = key.split(":") as [OutingId, LedgerPartyId];
    const hasLinkedExpenses = outingIdsWithExpenses.has(outingId);
    const confirmedRaw = confirmedByKey.get(key);
    const confirmedTicketPriceCents =
      confirmedRaw !== undefined ? Number(confirmedRaw) : null;
    const strictRaw = strictConfirmedByKey.get(key);
    const strictPublicConfirmedTicketPriceCents =
      outingAllExplicit.get(outingId) && strictRaw !== undefined
        ? Number(strictRaw)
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
        notDeleted(expense),
      ),
    );

  const expenseIds = outingExpenses.map((row) => row.id);
  const purchaseIds = [
    ...new Set(
      outingExpenses
        .map((row) => row.purchaseId)
        .filter((id): id is PurchaseId => id !== null),
    ),
  ];

  const [purchasePeerExpenses, explicitBeneficiaries, contributions] =
    await Promise.all([
      purchaseIds.length > 0
        ? queryDb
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
                inArray(expense.purchaseId, purchaseIds),
                eq(expense.economicRole, "vendor"),
                notDeleted(expense),
              ),
            )
        : Promise.resolve([]),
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
              amountCents: expenseContribution.amountCents,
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
    outingIds,
    outingExpenses,
    purchasePeerExpenses,
    explicitBeneficiaries,
    contributions,
    historicalByOutingParty,
  });
}
