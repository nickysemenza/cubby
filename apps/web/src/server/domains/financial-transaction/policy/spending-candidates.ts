import { plainDateDaysBetween } from "~/lib/household-date";

export const PURCHASE_CANDIDATE_DAYS = 14;

type SpendingCandidate = {
  id: string;
  date: string | null;
  vendorId: string | null;
  decided: boolean;
  payments: { amountMinor: bigint; chargedDate: string | null }[];
};

/** An exact payment date can identify a nearby charge for an older order. */
export function decideSpendingCandidates<T extends SpendingCandidate>(
  input: {
    date: string;
    amountMinor: bigint;
    refund: boolean;
    vendorId: string;
  },
  purchases: readonly T[],
): T[] {
  const gap = (date: string) =>
    Math.abs(plainDateDaysBetween(date, input.date));
  return purchases
    .filter((row) => {
      if (row.decided) return true;
      if (row.vendorId !== input.vendorId) return false;
      if (
        row.date &&
        gap(row.date) <= PURCHASE_CANDIDATE_DAYS &&
        (!input.refund || row.date <= input.date)
      )
        return true;
      return row.payments.some(
        (payment) =>
          payment.amountMinor === input.amountMinor &&
          payment.chargedDate !== null &&
          gap(payment.chargedDate) <= 3,
      );
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}
