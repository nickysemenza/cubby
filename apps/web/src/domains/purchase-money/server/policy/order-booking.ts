import { plainDate } from "@cubby/schemas/base-entity";
import { moneyToMinor } from "@cubby/schemas/values/money";

import {
  importLineWritePolicy,
  sourceMinorOrNull,
} from "~/domains/purchase-money/server/policy/import-plan";
import { householdLocalDate } from "~/lib/household-date";
import type { sourceOrderObservation } from "~/server/db/retained-tables";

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

/** The household's day of a printed order date or instant. */
export const printedOrderDate = (ordered: string) =>
  plainDate.safeParse(ordered).success
    ? ordered
    : householdLocalDate(new Date(ordered));

/**
 * What a refund prints, whatever source it came from. One that prints only what
 * the order bought, and no money given back, proves its order and books
 * nothing. One with both is an exchange: it may open its own Purchase, but
 * never changes what another one bought.
 */
function refundKind(candidate: OrderExtraction["candidate"]) {
  if (candidate?.sourceEvent !== "refunded") return null;
  const { lines, payments, printedGrandTotal } = candidate;
  const buys =
    (printedGrandTotal ?? 0) > 0 ||
    lines.some(
      ({ lineKind, amount }) => lineKind === "principal" && (amount ?? 0) > 0,
    );
  const givesBack =
    payments.some(({ amount }) => (amount ?? 0) < 0) ||
    lines.some(
      ({ lineKind, amount }) => lineKind !== "discount" && (amount ?? 0) < 0,
    );
  if (givesBack) return buys ? "exchange" : null;
  return buys || printedGrandTotal === 0 ? "restated" : null;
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
    ordered && !repeatsReceiptTime ? printedOrderDate(ordered) : null;
  const receivedDate =
    datable && context.receivedAt
      ? householdLocalDate(context.receivedAt)
      : null;
  const date =
    printedDate ?? (datable ? (context.purchaseDate ?? receivedDate) : null);
  const refund = refundKind(candidate);
  const restated = refund === "restated";
  const linePolicy = importLineWritePolicy(
    candidate && !candidate.orderedAt && date
      ? {
          ...observation.extraction,
          candidate: { ...candidate, orderedAt: date },
        }
      : observation.extraction,
  );
  const policy = {
    ...linePolicy,
    writesLines: linePolicy.writesLines && !restated,
  };
  const totalMinor =
    candidate?.currency !== "USD" || candidate.printedGrandTotal == null
      ? null
      : moneyToMinor(candidate.printedGrandTotal);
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
    restatesOrder: restated,
    exchange: refund === "exchange",
    date,
    dateFromReceipt:
      !printedDate && !context.purchaseDate && receivedDate !== null,
    // Money given back still dates its refund.
    totalMinor: restated && (totalMinor ?? 0n) >= 0n ? null : totalMinor,
    lines: (policy.openTotal || restated ? [] : (candidate?.lines ?? [])).map(
      (line, lineIndex) => ({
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
      }),
    ),
  };
}
