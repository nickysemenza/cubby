import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  aggregateReplacementSnapshot,
  replacementLineAttribution,
  type ExtractedPurchaseLine,
} from "@cubby/schemas/purchase-import";
import {
  nullableMinorToMoney,
  moneyToMinor,
  minorToMoney,
} from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  loadExpenseAllocations,
  type ExpenseAllocationRow,
} from "~/domains/household-contribution/server/repo/allocation";
import {
  ambiguousCorrespondence,
  boundReplacementAttributions,
  replacementAttributions,
} from "~/domains/purchase-money/server/policy/replacement-attributions";
import type { DrizzleTransaction } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  expenseAttribution,
  financialTransaction as payment,
  financialTransactionAllocation as allocation,
  ledgerSourceClaim,
  purchase,
} from "~/server/db/schema";

/** Split the two signed line totals into party margins, then intersect their
 * cumulative cent intervals. Both the per-line and per-party margins are exact;
 * the resulting allocations are shown before they become recorded weights. */
export async function redistributeReplacementAttributions(
  allocations: readonly Pick<
    ExpenseAllocationRow,
    "role" | "ledgerPartyId" | "allocationKey" | "cents"
  >[],
  lines: readonly ExtractedPurchaseLine[],
) {
  return lineAttributions(
    replacementAttributions({
      allocations,
      lines: lines.map((line) => ({
        amountMinor: line.amount === null ? null : moneyToMinor(line.amount),
      })),
    }),
  );
}

/**
 * {@link redistributeReplacementAttributions} for lines that each reuse an
 * original Expense: a reused Expense keeps its own parties on its lines.
 * Reviewed `targets` for a changed total are laid over every line. Null when
 * the lines' correspondence to differently attributed Expenses is ambiguous.
 */
export function redistributeBoundReplacementAttributions(input: {
  expenses: readonly { shortcode: string; cost: number | null }[];
  allocations: readonly Pick<
    ExpenseAllocationRow,
    "expenseShortcode" | "role" | "ledgerPartyId" | "allocationKey" | "cents"
  >[];
  lines: readonly (ExtractedPurchaseLine & { expenseId: string | null })[];
  targets?: readonly Pick<
    ExpenseAllocationRow,
    "role" | "ledgerPartyId" | "allocationKey" | "cents"
  >[];
}) {
  const allocations = input.allocations.map(({ expenseShortcode, ...row }) => ({
    ...row,
    expenseId: expenseShortcode,
  }));
  const lines = input.lines.map((line) => ({
    expenseId: line.expenseId,
    amountMinor: line.amount === null ? null : moneyToMinor(line.amount),
  }));
  const rows = input.targets
    ? ambiguousCorrespondence(allocations, lines)
      ? null
      : replacementAttributions({ allocations: input.targets, lines })
    : boundReplacementAttributions({
        expenses: input.expenses.map((row) => ({
          expenseId: row.shortcode,
          costMinor: row.cost === null ? null : moneyToMinor(row.cost),
        })),
        allocations,
        lines,
      });
  return rows && lineAttributions(rows);
}

function lineAttributions(rows: ReturnType<typeof replacementAttributions>) {
  return z.array(replacementLineAttribution).parse(
    rows.map(({ weightMinor, amountMinor, ...row }) => ({
      ...row,
      weight: Number(weightMinor),
      amount: minorToMoney(amountMinor),
    })),
  );
}

/**
 * Verify directly inside an atomic commit that redistributed per-line
 * attributions conserve every party's beneficiary and funder cents and the
 * expected total to the exact cent.
 */
export function assertAllocationInvariance(input: {
  original: readonly {
    role: "beneficiary" | "funder";
    partyKey: string;
    cents: bigint;
  }[];
  redistributed: readonly {
    role: "beneficiary" | "funder";
    partyKey: string;
    cents: bigint;
  }[];
  expectedTotalCents: bigint;
}) {
  const sumByRoleParty = (
    rows: readonly {
      role: "beneficiary" | "funder";
      partyKey: string;
      cents: bigint;
    }[],
  ) => {
    const totals = new Map<string, bigint>();
    for (const row of rows) {
      const key = `${row.role}:${row.partyKey}`;
      totals.set(key, (totals.get(key) ?? 0n) + row.cents);
    }
    return totals;
  };
  const before = sumByRoleParty(input.original);
  const after = sumByRoleParty(input.redistributed);
  for (const role of ["beneficiary", "funder"] as const) {
    const beforeRole = input.original
      .filter((row) => row.role === role)
      .reduce((sum, row) => sum + row.cents, 0n);
    const afterRole = input.redistributed
      .filter((row) => row.role === role)
      .reduce((sum, row) => sum + row.cents, 0n);
    if (
      beforeRole !== input.expectedTotalCents ||
      afterRole !== input.expectedTotalCents
    )
      throw new Error(
        `Replacement ${role} attributions do not conserve the replaced total to the cent.`,
      );
  }
  const keys = new Set([...before.keys(), ...after.keys()]);
  for (const key of keys) {
    if ((before.get(key) ?? 0n) !== (after.get(key) ?? 0n))
      throw new Error(
        "Replacement attributions do not preserve each party's beneficiary and funder cents.",
      );
  }
}

export async function loadAggregateReplacementSnapshot(
  tx: DrizzleTransaction,
  purchaseId: string,
  expenseId: string,
) {
  const id = parseEntityId("expense", expenseId);
  const [parent] = await tx
    .select({
      id: purchase.id,
      date: purchase.date,
      defaultProjectId: purchase.defaultProjectId,
      defaultTrade: purchase.defaultTrade,
      spendingCategoryId: purchase.spendingCategoryId,
      itemizationExpectation: purchase.itemizationExpectation,
      statedTotal: sql<
        number | null
      >`${minorToDollarsSql(purchase.statedTotal, "numeric")}`.mapWith(Number),
    })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", purchaseId)),
        notDeleted(purchase),
      ),
    )
    .for("update");
  const [lockedRow] = await tx
    .select()
    .from(expense)
    .where(and(eq(expense.id, id), notDeleted(expense)))
    .for("update");
  // The replacement fingerprint and snapshot keep the dollar-number shape.
  const row = lockedRow && {
    ...lockedRow,
    cost: nullableMinorToMoney(lockedRow.cost),
  };
  if (!parent || !row || row.purchaseId !== parent.id || row.cost === null)
    throw new Error("The aggregate no longer belongs to this live Purchase.");
  const [claim] = await tx
    .select({ id: ledgerSourceClaim.id })
    .from(ledgerSourceClaim)
    .where(
      and(eq(ledgerSourceClaim.expenseId, id), notDeleted(ledgerSourceClaim)),
    )
    .limit(1);
  if (claim)
    throw new Error(
      "A source-claimed Expense cannot be replaced by multiple receipt lines.",
    );
  const attributions = await tx
    .select()
    .from(expenseAttribution)
    .where(
      and(eq(expenseAttribution.expenseId, id), notDeleted(expenseAttribution)),
    )
    .orderBy(
      expenseAttribution.role,
      expenseAttribution.ledgerPartyId,
      expenseAttribution.id,
    )
    .for("update");
  const allocations = await loadExpenseAllocations(tx, {
    expenseIds: [id],
    includeFuture: true,
  });
  // Party margins can survive a different bank match or a corrected merchant.
  // Bind the review to the payment evidence without exposing it in the preview.
  const settlements = await tx
    .select({
      allocation: allocation.id,
      applied: sql<string>`${allocation.amountMinor}::text`,
      transaction: payment.id,
      account: payment.accountId,
      merchant: payment.merchant,
      date: payment.transactionDate,
      posted: payment.postedDate,
      kind: payment.kind,
      status: payment.status,
      amount: sql<string>`${payment.amount}::text`,
    })
    .from(allocation)
    .innerJoin(payment, eq(payment.id, allocation.transactionId))
    .where(
      and(
        eq(allocation.purchaseId, parent.id),
        notDeleted(allocation),
        notDeleted(payment),
      ),
    )
    .orderBy(allocation.id)
    .for("share");
  const fingerprint = await sha256Hex(
    JSON.stringify({
      parent,
      ...(settlements.length ? { settlements } : {}),
      row,
      attributions,
      allocations: allocations.map((allocation) => ({
        ...allocation,
        cents: allocation.cents.toString(),
      })),
    }),
  );
  const labels = await tx.execute(
    sql`SELECT
    (SELECT p.name FROM "Project" p WHERE p.id = COALESCE(${row.projectId}::uuid, ${parent.defaultProjectId}::uuid) AND ${notDeleted("p")}) AS "projectName",
    (SELECT c.name FROM "SpendingCategory" c WHERE c.id = COALESCE(${row.spendingCategoryId}::uuid, ${parent.spendingCategoryId}::uuid) AND ${notDeleted("c")}) AS "categoryName"
  `,
    "objects",
  );
  const label = z
    .object({
      projectName: z.string().nullable(),
      categoryName: z.string().nullable(),
    })
    .parse(labels[0]);
  return {
    row,
    parent,
    attributions,
    allocations,
    snapshot: aggregateReplacementSnapshot.parse({
      fingerprint,
      expenseCode: row.shortcode,
      title: row.name,
      amount: row.cost,
      notes: row.notes,
      date: row.date,
      ...label,
      costType: row.costType,
      trade: row.trade,
      bookingTransactionCode: row.bookingTransactionCode,
    }),
  };
}
