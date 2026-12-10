import type { ProofTier } from "./fungible-dedup";

/** A new merchant's first charge alerts from `$100`. */
const UNRECOGNIZED_MERCHANT_ALERT_MIN_MINOR = 10_000n;
/** A best-guess (`assumed`) charge alerts from `$500`. */
const LARGE_ASSUMED_ALERT_MIN_MINOR = 50_000n;
/** A missing fact is worth asking for from `$250` on one row… */
export const MISSING_FACT_SINGLE_ROW_MIN_MINOR = 25_000n;
/** …or `$500` across the rows one answer resolves. */
const MISSING_FACT_CLUSTER_MIN_MINOR = 50_000n;
/** One file drop resolving this many rows earns a bulk-export hint. */
const BULK_EVIDENCE_DROP_MIN_ROWS = 5;
/** A recurring charge jumps when it beats its trailing median by 25%… */
const PRICE_JUMP_MIN_RATIO = 0.25;
/** …and by at least `$25`. */
const PRICE_JUMP_MIN_DELTA_MINOR = 2_500n;
/** Identical same-day charges under `$10` are taps (transit, tolls), not double bills. */
const DOUBLE_BILL_MIN_MINOR = 1_000n;

type WorldAnomalyKind =
  | "unrecognized_new_merchant"
  | "merchant_double_bill"
  | "recurring_price_jump"
  | "large_assumed_charge";

export type WorldAnomalyFinding = {
  kind: WorldAnomalyKind;
  /** One sentence naming what looks wrong, for the alert card. */
  summary: string;
};

const abs = (value: bigint) => (value < 0n ? -value : value);

const dollars = (minor: bigint) => {
  const cents = abs(minor);
  return `$${(cents / 100n).toString()}.${(cents % 100n).toString().padStart(2, "0")}`;
};

/**
 * The real-world surprises in one booked charge that deserve a member's
 * attention, at any date: a new merchant's first sizable charge with no
 * receipt, one source posting identical charges more often than orders
 * explain, a recurring charge jumping above its trailing median, and a large
 * charge booked only on a best guess. Everything else books quietly.
 */
export function detectWorldAnomalies(input: {
  kind: string;
  amountMinor: bigint;
  proofTier: ProofTier;
  merchant: string | null;
  priorMerchantTxCount: number;
  hasReceiptWithin3Days: boolean;
  sameSnapshotSameDayIdenticalCount: number;
  distinctOrderCountWithin3Days: number;
  trailingMedianAmountMinor: bigint | null;
  trailingSeriesCount: number;
}): WorldAnomalyFinding[] {
  const amount = abs(input.amountMinor);
  const merchant = input.merchant?.trim() ?? "";
  const purchase = input.kind === "purchase";
  const findings: WorldAnomalyFinding[] = [];

  if (
    purchase &&
    merchant !== "" &&
    amount >= UNRECOGNIZED_MERCHANT_ALERT_MIN_MINOR &&
    input.priorMerchantTxCount === 0 &&
    !input.hasReceiptWithin3Days
  ) {
    findings.push({
      kind: "unrecognized_new_merchant",
      summary: `First charge from ${merchant} (${dollars(amount)}) with no matching receipt or order.`,
    });
  }

  if (
    purchase &&
    amount >= DOUBLE_BILL_MIN_MINOR &&
    input.sameSnapshotSameDayIdenticalCount >= 2 &&
    input.distinctOrderCountWithin3Days <
      input.sameSnapshotSameDayIdenticalCount
  ) {
    findings.push({
      kind: "merchant_double_bill",
      summary: `${merchant || "A merchant"} posted ${input.sameSnapshotSameDayIdenticalCount} identical ${dollars(amount)} charges on one day but only ${input.distinctOrderCountWithin3Days} order(s) explain them.`,
    });
  }

  const median = input.trailingMedianAmountMinor;
  if (
    purchase &&
    median !== null &&
    median > 0n &&
    input.trailingSeriesCount >= 3
  ) {
    const delta = amount - median;
    if (
      delta >= PRICE_JUMP_MIN_DELTA_MINOR &&
      Number(delta) / Number(median) >= PRICE_JUMP_MIN_RATIO
    ) {
      findings.push({
        kind: "recurring_price_jump",
        summary: `${merchant || "A recurring charge"} billed ${dollars(amount)}, up from its usual ${dollars(median)}.`,
      });
    }
  }

  if (
    input.proofTier === "assumed" &&
    amount >= LARGE_ASSUMED_ALERT_MIN_MINOR
  ) {
    findings.push({
      kind: "large_assumed_charge",
      summary: `A ${dollars(amount)} charge${merchant ? ` from ${merchant}` : ""} is booked on a best guess.`,
    });
  }

  return findings;
}

/** File drops that resolve many rows of one account or app at once. */
const BULK_DROP_HINTS: readonly {
  pattern: RegExp;
  hint: (rows: number) => string;
}[] = [
  {
    pattern: /venmo/iu,
    hint: (rows) =>
      `Export your Venmo statement CSV to resolve all ${rows} rows with memos and counterparties.`,
  },
  {
    pattern: /apple ?cash/iu,
    hint: (rows) =>
      `Export your Apple Cash monthly statement PDF/CSV to resolve all ${rows} rows.`,
  },
  {
    pattern: /cash ?app/iu,
    hint: (rows) =>
      `Export your Cash App statement CSV to resolve all ${rows} rows with notes and counterparties.`,
  },
  {
    pattern: /paypal/iu,
    hint: (rows) =>
      `Export your PayPal activity CSV to resolve all ${rows} rows with notes and counterparties.`,
  },
  {
    pattern: /zelle/iu,
    hint: (rows) =>
      `Upload the bank statement PDFs listing your Zelle transfers to resolve all ${rows} rows with memos.`,
  },
  {
    pattern: /\bchecks?\b|cheque/iu,
    hint: (rows) =>
      `Upload bank statement PDFs or check images to resolve all ${rows} check rows.`,
  },
];

/**
 * Whether a missing fact is worth a member's time, and the one file that
 * would answer it in bulk. Material from `$250` on one row or `$500` across
 * the cluster one answer resolves; from five rows the hint names the export
 * for the account or app (`accountOrAppName`, else `sourceCategory`).
 */
export function evaluateMissingFactMateriality(input: {
  singleRowMinor: bigint;
  clusterTotalMinor: bigint;
  rowCount: number;
  accountOrAppName?: string | null;
  sourceCategory?: string | null;
}): {
  material: boolean;
  materialityMinor: bigint;
  suggestedDrop: string | null;
} {
  const single = abs(input.singleRowMinor);
  const cluster = abs(input.clusterTotalMinor);
  const material =
    single >= MISSING_FACT_SINGLE_ROW_MIN_MINOR ||
    cluster >= MISSING_FACT_CLUSTER_MIN_MINOR;
  const materialityMinor = cluster > single ? cluster : single;
  if (input.rowCount < BULK_EVIDENCE_DROP_MIN_ROWS) {
    return { material, materialityMinor, suggestedDrop: null };
  }
  const subject = [input.accountOrAppName, input.sourceCategory]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(" ");
  const named = BULK_DROP_HINTS.find(({ pattern }) => pattern.test(subject));
  const account = input.accountOrAppName?.trim();
  const suggestedDrop = named
    ? named.hint(input.rowCount)
    : `Upload the ${account ? `${account} ` : ""}statement CSV or PDF covering these dates to resolve all ${input.rowCount} rows.`;
  return { material, materialityMinor, suggestedDrop };
}
