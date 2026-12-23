import {
  isBrowserReviewHeld,
  type ImportWriterInput,
} from "@cubby/schemas/purchase-import";
import { sourceMajorToMinor } from "@cubby/schemas/values/money";

/** ISO-4217 codes that are funds, metals or test codes, never a fiat price. */
const NON_FIAT_CURRENCIES = new Set([
  "XAG",
  "XAU",
  "XBA",
  "XBB",
  "XBC",
  "XBD",
  "XDR",
  "XPD",
  "XPT",
  "XSU",
  "XTS",
  "XUA",
  "XXX",
]);

let knownCurrencies: ReadonlySet<string> | null | undefined;
const isoCurrencies = (): ReadonlySet<string> | null => {
  if (knownCurrencies === undefined) {
    try {
      knownCurrencies = new Set(Intl.supportedValuesOf("currency"));
    } catch {
      // SILENT: a runtime without ICU currency data falls back to the code shape.
      knownCurrencies = null;
    }
  }
  return knownCurrencies;
};

/**
 * A non-USD ISO-4217 fiat code Cubby can store source amounts in and estimate
 * through the reference-rate feed. Unrecognized or non-fiat codes stay
 * blocked as `foreign_currency`.
 */
function isSupportedForeignCurrency(code: string | null): boolean {
  if (code === null || code === "USD" || !/^[A-Z]{3}$/u.test(code))
    return false;
  if (NON_FIAT_CURRENCIES.has(code)) return false;
  return isoCurrencies()?.has(code) ?? true;
}

/** A source-currency amount in minor units, or null when it is not exact. */
export function sourceMinorOrNull(
  amount: number | null,
  currency: string,
): number | null {
  if (amount === null) return null;
  try {
    return sourceMajorToMinor(amount, currency);
  } catch {
    // SILENT: an amount finer than the currency's minor unit is not exact.
    return null;
  }
}

type Candidate = NonNullable<ImportWriterInput["extraction"]["candidate"]>;

/** A refund or cancellation in a foreign currency: no source line is written. */
const isForeignReversal = (candidate: Candidate | undefined) =>
  candidate?.currency !== "USD" &&
  (candidate?.sourceEvent === "refunded" ||
    candidate?.sourceEvent === "cancelled" ||
    candidate?.lines.some(
      (line) =>
        line.lineKind === "principal" &&
        line.amount !== null &&
        line.amount < 0,
    ));

/**
 * A foreign order complete enough to book in its source currency: a
 * supported fiat code, a printed total and every line priced exactly in that
 * currency's minor units. Its USD figures come from the FX layer.
 */
const isWritableForeignOrder = (candidate: Candidate) =>
  candidate.currency !== null &&
  isSupportedForeignCurrency(candidate.currency) &&
  !isForeignReversal(candidate) &&
  sourceMinorOrNull(candidate.printedGrandTotal, candidate.currency) !== null &&
  candidate.lines.length > 0 &&
  candidate.lines.every(
    (line) => sourceMinorOrNull(line.amount, candidate.currency!) !== null,
  );

/**
 * Deterministic semantic projection shared by the writer and validation.
 * It deliberately excludes evidence bytes and mutable source-claim state.
 */
export function buildPurchaseImportPlan(
  extraction: ImportWriterInput["extraction"],
) {
  const candidate = extraction.candidate;
  const foreignWritable =
    !!candidate &&
    candidate.currency !== "USD" &&
    isWritableForeignOrder(candidate);
  // A held Browser Companion clip books nothing (no Purchase, Expense,
  // allocation or enrichment) until a member releases it.
  const writeBlockReason = isBrowserReviewHeld(extraction)
    ? "browser_review_hold"
    : !candidate
      ? "unreadable"
      : candidate.currency === null
        ? "missing_currency"
        : candidate.orderedAt === null &&
            (candidate.lines.some((line) => line.amount !== 0) ||
              (extraction.status === "needs_review" &&
                ["unpriced_itemization", "open_total"].includes(
                  extraction.reason,
                )))
          ? "missing_date"
          : candidate.printedGrandTotal === null
            ? "missing_total"
            : candidate.currency !== "USD" && !foreignWritable
              ? "foreign_currency"
              : extraction.status === "needs_review" &&
                  [
                    "sum_mismatch",
                    "unpriced_itemization",
                    "open_total",
                    "missing_total",
                    // A writable foreign order's `foreign_currency` flag is
                    // informational: it books in its source currency.
                    ...(foreignWritable ? [] : ["foreign_currency"]),
                  ].includes(extraction.reason)
                ? extraction.reason
                : null;
  return {
    orderId: candidate?.orderId ?? null,
    currency: candidate?.currency ?? null,
    statedTotal: candidate?.printedGrandTotal ?? null,
    writeBlockReason,
    lines: (candidate?.lines ?? []).map((line) => ({
      title: line.title,
      amount: line.amount,
      lineKind: line.lineKind,
      quantity: line.quantity ?? null,
    })),
  };
}

/** Books its printed total alone: the priced items stay evidence. */
export const isOpenTotal = (extraction: ImportWriterInput["extraction"]) =>
  extraction.status === "needs_review" && extraction.reason === "open_total";

/** Accepted extraction decides pricing and identity-only writes; foreign reversals carry no USD cost. */
export function importLineWritePolicy(
  extraction: ImportWriterInput["extraction"],
) {
  const semanticPlan = buildPurchaseImportPlan(extraction);

  const skipsLineWrites = semanticPlan.writeBlockReason !== null;
  const foreignReversal = isForeignReversal(extraction.candidate);
  // A priced foreign order books in its source currency. Its lines carry
  // `sourceCostMinor` and no USD cost of their own: the FX layer estimates
  // the USD, then snaps it to the settled charge, and later imports keep
  // that USD rather than clearing it.
  const foreignPriced =
    semanticPlan.writeBlockReason === null &&
    semanticPlan.currency !== null &&
    semanticPlan.currency !== "USD";
  // An unsupported currency (or one whose lines are not exact in it) still
  // writes its items unpriced beside any USD settlement, as before.
  const unpricedForeign =
    semanticPlan.writeBlockReason === "foreign_currency" &&
    /^[A-Z]{3}$/.test(extraction.candidate?.currency ?? "") &&
    !foreignReversal &&
    (extraction.status === "ready" ||
      (extraction.status === "needs_review" &&
        extraction.reason === "foreign_currency"));
  // A USD order with a printed total and unpriced items: the total books as
  // one aggregate Expense and the items as unpriced lines beside it.
  // An open total books that aggregate alone: its items are still to be read.
  const openTotal = semanticPlan.writeBlockReason === "open_total";
  const booksTotal =
    openTotal || semanticPlan.writeBlockReason === "unpriced_itemization";
  // "Unpriced" is the USD valuation: a source-priced foreign line has none
  // until the FX layer supplies it.
  const unpriced = unpricedForeign || booksTotal || foreignPriced;
  const writesLines = !skipsLineWrites || unpriced;
  const valuation: "unknown" | "USD" = unpriced ? "unknown" : "USD";
  const identityOnly =
    !unpricedForeign &&
    !foreignReversal &&
    [
      "missing_currency",
      "foreign_currency",
      "missing_date",
      "missing_total",
    ].includes(semanticPlan.writeBlockReason ?? "");
  return {
    semanticPlan,
    skipsLineWrites,
    foreignReversal,
    foreignPriced,
    unpricedForeign,
    openTotal,
    booksTotal,
    unpriced,
    writesLines,
    valuation,
    identityOnly,
  };
}
