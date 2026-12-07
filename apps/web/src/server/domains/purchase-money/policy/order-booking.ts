import { plainDate } from "@cubby/schemas/base-entity";
import { moneyToMinor } from "@cubby/shared";

import { householdLocalDate } from "~/lib/household-date";
import type { sourceOrderObservation } from "~/server/db/retained-tables";
import {
  importLineWritePolicy,
  sourceMinorOrNull,
} from "~/server/domains/purchase-money/policy/import-plan";

type OrderExtraction =
  (typeof sourceOrderObservation.$inferSelect)["extraction"];

/**
 * Whether the order's date may fall back to the existing Purchase date or the
 * Email's receipt time. Confirmations always can; delivered grocery receipts
 * and billing/other receipts with parsed lines book on the day their Email
 * arrived instead of holding on `missing_date` forever, while shipping and
 * reversal lifecycle mail (`shipped`, `refunded`, `cancelled`) stay separate.
 */
export function orderDateFallsBackToReceipt(extraction: OrderExtraction) {
  const event = extraction.candidate?.sourceEvent ?? "confirmation";
  if (event === "confirmation") return true;
  return (
    extraction.status === "ready" &&
    (event === "delivered" || event === "other") &&
    (extraction.candidate?.lines.length ?? 0) > 0
  );
}

/** Decode source wire amounts once, before the money reconciler runs. */
export function orderBookingInput(
  observation: typeof sourceOrderObservation.$inferSelect & {
    orderVendorId?: string;
  },
  context: {
    purchaseDate: string | null;
    receivedAt: Date | null;
    purchaseOwner?: { id: string; scope: string };
  },
) {
  const candidate = observation.extraction.candidate;
  const ordered = candidate?.orderedAt;
  const confirmation =
    (candidate?.sourceEvent ?? "confirmation") === "confirmation";
  const datable = orderDateFallsBackToReceipt(observation.extraction);
  // Retained confirmation captures can carry the verified receipt instant
  // in orderedAt even though the sender gave no order date.
  const repeatsReceiptTime =
    confirmation &&
    !!ordered &&
    context.purchaseDate !== null &&
    ordered === context.receivedAt?.toISOString();
  const printedDate =
    ordered && !repeatsReceiptTime
      ? plainDate.safeParse(ordered).success
        ? ordered
        : householdLocalDate(new Date(ordered))
      : null;
  const receivedDate =
    datable && context.receivedAt
      ? householdLocalDate(context.receivedAt)
      : null;
  const date =
    printedDate ?? (datable ? (context.purchaseDate ?? receivedDate) : null);
  const policy = importLineWritePolicy(
    candidate && !candidate.orderedAt && date
      ? {
          ...observation.extraction,
          candidate: { ...candidate, orderedAt: date },
        }
      : observation.extraction,
  );
  // A priced foreign order books its source amounts; its USD stays unknown
  // here and is filled by the FX layer (estimated, then settled).
  const sourceCurrency =
    policy.foreignPriced && candidate?.currency && candidate.currency !== "USD"
      ? candidate.currency
      : null;
  return {
    purchaseOwner: context.purchaseOwner,
    sourceCurrency,
    sourceStatedTotalMinor:
      sourceCurrency === null
        ? null
        : sourceMinorOrNull(
            candidate?.printedGrandTotal ?? null,
            sourceCurrency,
          ),
    observation,
    policy,
    refund: candidate?.sourceEvent === "refunded",
    cancelled: candidate?.sourceEvent === "cancelled",
    date,
    dateFromReceipt:
      !printedDate && !context.purchaseDate && receivedDate !== null,
    totalMinor:
      candidate?.currency !== "USD" || candidate.printedGrandTotal == null
        ? null
        : moneyToMinor(candidate.printedGrandTotal),
    lines: (candidate?.lines ?? []).map((line, lineIndex) => ({
      ...line,
      lineIndex,
      binding: observation.productBindings.find(
        (binding) => binding.lineIndex === lineIndex,
      ),
      amountMinor:
        policy.valuation === "unknown" || line.amount === null
          ? null
          : moneyToMinor(line.amount),
      sourceCostMinor:
        sourceCurrency === null
          ? null
          : sourceMinorOrNull(line.amount, sourceCurrency),
      productId:
        observation.productBindings.find(
          (binding) => binding.lineIndex === lineIndex,
        )?.productId ?? null,
    })),
  };
}
export type OrderBookingInput = ReturnType<typeof orderBookingInput>;
