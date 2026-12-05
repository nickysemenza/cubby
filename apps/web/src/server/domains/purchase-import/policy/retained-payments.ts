import { groupBy } from "es-toolkit";

import type { purchasePaymentEvidence } from "~/server/db/retained-tables";
import { uniquePaymentAssignment } from "~/server/domains/purchase-import/policy/payment-match";

type RetainedPayment = Readonly<
  Pick<
    typeof purchasePaymentEvidence.$inferSelect,
    "amountMinor" | "chargedAt" | "cardLastFour" | "tender"
  >
>;

export type RetainedPaymentRow = RetainedPayment &
  Pick<
    typeof purchasePaymentEvidence.$inferSelect,
    "sourceClaimId" | "id" | "evidenceIndex"
  > & { orderObservationId?: string | null };

type NormalizedPayment = RetainedPayment & {
  facts: readonly Pick<RetainedPaymentRow, "id" | "evidenceIndex">[];
};

// Sources record the same payment at different precision (a full timestamp
// and card on the page, a date only in an export), so they agree on amount
// and charge day.
// The UTC day on purpose: date-only sources arrive as UTC-midnight
// timestamps, and the deferred-settlement SQL compares `chargedAt::date`.
const paymentKey = (payment: RetainedPayment) =>
  // oxlint-disable-next-line cubby/no-ad-hoc-calendar-day -- same UTC day as the SQL side
  `${payment.amountMinor}|${payment.chargedAt?.toISOString().slice(0, 10) ?? ""}`;

const compatible = (left: RetainedPayment, right: RetainedPayment) =>
  (left.tender === right.tender ||
    left.tender === "unknown" ||
    right.tender === "unknown") &&
  (left.cardLastFour === right.cardLastFour ||
    left.cardLastFour === null ||
    right.cardLastFour === null);

const proofDetail = (set: readonly RetainedPayment[]) =>
  set.reduce(
    (count, row) =>
      count +
      Number(row.tender !== "unknown") +
      Number(row.cardLastFour !== null),
    0,
  );

export function normalizePaymentSet(
  rows: readonly RetainedPaymentRow[],
): NormalizedPayment[] | "conflicting_sources" {
  const sources = Object.values(
    groupBy(
      rows,
      (row) => row.sourceClaimId ?? row.orderObservationId ?? row.id,
    ),
  );
  const split = sources.find((set) => set.length > 1);
  const total = split?.reduce((sum, row) => sum + row.amountMinor, 0n);
  // An undifferentiated total corroborates the set, never an individual leg.
  const detailed = sources.filter(
    (set) =>
      !(
        set.length === 1 &&
        set[0]?.tender === "unknown" &&
        set[0].cardLastFour === null &&
        set[0].amountMinor === total
      ),
  );
  const sourceCount = detailed.length;
  const byLeg = Object.values(groupBy(detailed.flat(), paymentKey));
  const payments: NormalizedPayment[] = [];
  for (const group of byLeg) {
    const [first, ...others] = Object.values(
      groupBy(
        group,
        (row) => row.sourceClaimId ?? row.orderObservationId ?? row.id,
      ),
    ).sort((left, right) => proofDetail(right) - proofDetail(left));
    if (
      !first ||
      others.length + 1 !== sourceCount ||
      others.some((set) => set.length !== first.length)
    )
      return "conflicting_sources";

    const legs: NormalizedPayment[] = first.map((row) => ({
      amountMinor: row.amountMinor,
      chargedAt: row.chargedAt,
      cardLastFour: row.cardLastFour,
      tender: row.tender,
      facts: [{ id: row.id, evidenceIndex: row.evidenceIndex }],
    }));
    for (const set of others) {
      const assignment = uniquePaymentAssignment(
        legs.map((leg) =>
          set.flatMap((row, index) => (compatible(leg, row) ? [index] : [])),
        ),
      );
      if (assignment === "incomplete") return "conflicting_sources";
      // A second source can enrich a leg only when it identifies that leg
      // uniquely. Its fact cannot be bound to an interchangeable leg.
      if (assignment === "ambiguous") {
        const represented = uniquePaymentAssignment(
          legs.map((leg) =>
            set.flatMap((row, index) =>
              (row.tender === "unknown" || row.tender === leg.tender) &&
              (row.cardLastFour === null ||
                row.cardLastFour === leg.cardLastFour)
                ? [index]
                : [],
            ),
          ),
        );
        if (represented === "incomplete") return "conflicting_sources";
        continue;
      }
      for (const [index, other] of assignment) {
        const leg = legs[index]!;
        const row = set[other]!;
        legs[index] = {
          ...leg,
          tender: leg.tender === "unknown" ? row.tender : leg.tender,
          cardLastFour: leg.cardLastFour ?? row.cardLastFour,
          facts: [
            ...leg.facts,
            { id: row.id, evidenceIndex: row.evidenceIndex },
          ],
        };
      }
    }
    payments.push(...legs);
  }
  return payments;
}

/**
 * A wholly undated payment set stands at its order date: charges for such
 * orders post within the posting window of the order date. A dated line keeps
 * its instant, and its undated siblings stay bounded by it. Without either
 * there is no window, and an amount alone is coincidence, not evidence.
 */
export const anchorPayments = (
  payments: readonly NormalizedPayment[],
  orderDate: string | null,
): NormalizedPayment[] =>
  !orderDate || payments.some((payment) => payment.chargedAt)
    ? [...payments]
    : payments.map((payment) => ({
        ...payment,
        chargedAt: new Date(`${orderDate}T12:00:00.000Z`),
      }));
