import {
  replacementLineAttribution,
  type ExtractedPurchaseLine,
} from "@cubby/schemas/purchase-import";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { z } from "zod";

import type { ExpenseAllocationRow } from "~/domains/household-contribution/server/repo/allocation";
import {
  ambiguousCorrespondence,
  boundReplacementAttributions,
  replacementAttributions,
} from "~/domains/purchase-money/server/policy/replacement-attributions";

/**
 * Splits the signed line totals into party margins, exact per line and per
 * party. A line that reuses an original Expense keeps that Expense's parties.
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
