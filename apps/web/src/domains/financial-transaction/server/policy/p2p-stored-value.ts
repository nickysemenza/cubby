/**
 * Payment-app (stored-value) rows under the household ledger model
 * (`.agents/skills/purchase-import/references/household-ledger.md`): a row
 * that mirrors a card or bank charge is the same money and is ignored; a
 * cash-out or top-up is a transfer; a member repayment is a Ledger Transfer;
 * a non-member's repayment is a reimbursement Credit; the household's share
 * paid to a person is spending on the payment app's own Vendor, never on a
 * Vendor named for the person.
 */
import { HIGH_CONFIDENCE_PROBABILITY } from "@cubby/schemas/ai-evaluation";
import type { FinancialTransactionKind } from "@cubby/schemas/financial-transaction";

import { withinPostingDateWindow } from "~/domains/financial-transaction/server/policy/settlement-window";
import { plainDateDaysBetween } from "~/lib/household-date";
import { isAutoApplyEligible } from "~/server/ai/policy/triage-features";

const PAYMENT_APPS = [
  { vendorName: "Venmo", pattern: /\bvenmo\b/iu },
  { vendorName: "Apple Cash", pattern: /\bapple ?cash\b/iu },
  { vendorName: "PayPal", pattern: /\bpaypal\b|^[ \t]*pp[ \t]*\*/iu },
  { vendorName: "Splitwise", pattern: /\bsplitwise\b/iu },
] as const;

export type PaymentAppVendorName = (typeof PAYMENT_APPS)[number]["vendorName"];

/** The payment app the first label naming one names, or null. */
export function paymentAppVendorName(
  labels: readonly (string | null | undefined)[],
): PaymentAppVendorName | null {
  for (const label of labels) {
    const app = PAYMENT_APPS.find(({ pattern }) => pattern.test(label ?? ""));
    if (app) return app.vendorName;
  }
  return null;
}

/** A stored-value Financial Account held at a payment app. */
export function isStoredValueP2pAccount(account: {
  kind: string;
  names: readonly (string | null | undefined)[];
}): boolean {
  return (
    account.kind === "stored_value" &&
    paymentAppVendorName(account.names) !== null
  );
}

const foldWhitespace = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

/**
 * Whether `value` names a payment app itself (case- and whitespace-folded exact
 * match against `PAYMENT_APPS`), as opposed to a merchant paid through one
 * such as `"PP*Something"`.
 */
export function isPaymentAppVendorName(
  value: string | null | undefined,
): boolean {
  if (!value) return false;
  const folded = foldWhitespace(value);
  return PAYMENT_APPS.some(
    ({ vendorName }) => folded === vendorName.toLowerCase(),
  );
}

/**
 * Extracts `(counterparty, memo)` from common P2P aggregator descriptor formats:
 * - Monarch: `Person Name "memo text"`
 * - Copilot / Mint: `memo text from Person Name` (optional trailing `paid you`)
 *   or `memo text to Person Name`, when `merchant` is absent, a payment app,
 *   or echoes `rawDescription`.
 */
export function parseP2pDescriptor(
  merchant: string | null,
  rawDescription: string | null,
): { counterparty: string; memo: string } | null {
  const raw = (rawDescription ?? "").trim();
  const merch = (merchant ?? "").trim();
  if (!raw) return null;

  const quoted = /^(.+?)\s+"([^"]+)"\s*$/u.exec(raw);
  if (quoted) {
    const counterparty = quoted[1]?.trim() ?? "";
    const memo = quoted[2]?.trim() ?? "";
    if (counterparty && memo && !isPaymentAppVendorName(counterparty)) {
      return { counterparty, memo };
    }
  }

  const merchantIsGenericP2p =
    !merch ||
    isPaymentAppVendorName(merch) ||
    foldWhitespace(merch) === foldWhitespace(raw);
  if (merchantIsGenericP2p) {
    const fromTo = /^(.+?)\s+(?:from|to)\s+(.+?)(?:\s+paid\s+you)?\s*$/iu.exec(
      raw,
    );
    if (fromTo) {
      const memo = fromTo[1]?.trim() ?? "";
      const counterparty = fromTo[2]?.trim() ?? "";
      // Guard against bank transfer phrases like "Transfer from Checking"
      if (
        memo &&
        counterparty &&
        !isPaymentAppVendorName(counterparty) &&
        !/\b(checking|savings|bank|account|credit|card)\b/iu.test(counterparty)
      ) {
        return { counterparty, memo };
      }
    }
  }

  return null;
}

/**
 * Matches a payment-app row whose counterparty is another household member:
 * matches a multi-word full name case-insensitively, or an exact single-token
 * party name when the counterparty itself is a single token (so "Alex Smith"
 * never falsely matches a member named "Alex Rivera").
 */
export function matchHouseholdMemberP2p(input: {
  merchant: string | null;
  rawDescription: string | null;
  memberFullNames: readonly string[];
  memberShortNames?: readonly string[];
}): { memberName: string; memo: string | null } | null {
  const parsed = parseP2pDescriptor(input.merchant, input.rawDescription);
  const merch = (input.merchant ?? "").trim();
  const counterparty =
    parsed?.counterparty ??
    (merch && !isPaymentAppVendorName(merch) ? merch : null);
  if (!counterparty) return null;

  const folded = foldWhitespace(counterparty);
  for (const full of input.memberFullNames) {
    const target = foldWhitespace(full);
    if (target.includes(" ") && folded === target) {
      return { memberName: full.trim(), memo: parsed?.memo ?? null };
    }
  }
  if (!folded.includes(" ")) {
    for (const short of input.memberShortNames ?? []) {
      const target = foldWhitespace(short);
      if (target && !target.includes(" ") && folded === target) {
        return { memberName: short.trim(), memo: parsed?.memo ?? null };
      }
    }
  }
  return null;
}

/** A card or bank transaction that may be the same money as a payment-app row. */
export type P2pMirror = {
  accountId: string;
  accountKind: string;
  date: string;
  /** Cubby convention: positive is money out of the account. */
  amountMinor: bigint;
  rawDescription: string | null;
  merchant: string | null;
};

const PASS_THROUGH_WINDOW_DAYS = 3;

/**
 * Whether a payment-app row only passes a card or bank charge through: a
 * non-stored-value account records the same signed amount within 3 days
 * under a descriptor naming the same app (a payment funded by card). A
 * cash-out or top-up moves the opposite sign and is a transfer instead.
 * `rivals` counts the app's other rows of that amount in the window; each
 * needs its own mirror, so a mirror never hides two rows.
 */
export function matchesP2pPassThrough(
  row: {
    accountId: string;
    statementDate: string;
    amountMinor: bigint;
    vendorName: PaymentAppVendorName;
  },
  mirrors: readonly P2pMirror[],
  rivals = 0,
): boolean {
  const matching = mirrors.filter(
    (mirror) =>
      mirror.accountId !== row.accountId &&
      mirror.accountKind !== "stored_value" &&
      mirror.amountMinor === row.amountMinor &&
      withinPostingDateWindow(
        row.statementDate,
        mirror.date,
        PASS_THROUGH_WINDOW_DAYS,
      ) &&
      paymentAppVendorName([mirror.rawDescription, mirror.merchant]) ===
        row.vendorName,
  );
  return matching.length > 0 && matching.length > rivals;
}

/** The P2P counterparty classifier's answer for one row. */
export type P2pClassification = {
  counterparty: "own_account" | "member" | "person" | "business" | "uncertain";
  personName: string | null;
  memo: string | null;
  confidence: number;
};

/** The days around a repayment a household charge it repaid may fall. */
const CREDIT_MATCH_WINDOW = { daysBefore: 14, daysAfter: 2 } as const;

type P2pApplied =
  | {
      kind: "pass_through_ignore";
      disposition: "ignored";
      dispositionReason: "duplicate_of_other_source";
      dispositionNote: string;
    }
  | { kind: "own_account_transfer"; transactionKind: "account_transfer" }
  | {
      kind: "member_transfer";
      transactionKind: "account_transfer";
      ledgerTransfer: true;
    }
  | {
      kind: "person_reimbursement_credit";
      transactionKind: "income";
      economicRole: "reimbursement";
      /** The settle-up Purchase's Vendor when no one household charge matches. */
      settleUpVendorName: PaymentAppVendorName;
      orderEvidence: "not_expected";
      matchWindow: typeof CREDIT_MATCH_WINDOW;
      name: string;
    }
  | {
      kind: "person_settle_up_expense";
      transactionKind: "purchase";
      vendorName: PaymentAppVendorName;
      orderEvidence: "not_expected";
      expenseName: string;
    }
  | {
      kind: "business_purchase";
      transactionKind: Extract<FinancialTransactionKind, "purchase" | "refund">;
    };

type P2pBookingPlan =
  | P2pApplied
  | {
      kind: "hold_for_review";
      reason: "low_confidence" | "over_cap" | "unnamed_person";
      /** What the row would book as, for a member's one-click approval. */
      recommendation: Exclude<
        P2pApplied,
        { kind: "pass_through_ignore" }
      > | null;
    };

/** `Person — memo`, the Expense or Credit name for a person's payment. */
function personLine(personName: string, memo: string | null): string {
  const note = memo?.trim();
  return note ? `${personName.trim()} — ${note}` : personName.trim();
}

/**
 * How one payment-app row books. A pass-through is ignored before any
 * classification. Otherwise the classifier's counterparty decides, and the
 * row books only when that answer is confident and under its cap: a person
 * outflow below $1,000 (spending), an inflow or transfer below $5,000.
 * Anything else holds with the plan as its recommendation.
 */
export function planP2pBooking(input: {
  /** Cubby convention: positive is money out of the account. */
  amountMinor: bigint;
  vendorName: PaymentAppVendorName;
  passThrough: boolean;
  classification: P2pClassification | null;
  threshold?: number;
}): P2pBookingPlan {
  if (input.passThrough) {
    return {
      kind: "pass_through_ignore",
      disposition: "ignored",
      dispositionReason: "duplicate_of_other_source",
      dispositionNote: `${input.vendorName} row mirrors a card or bank charge.`,
    };
  }
  const { classification } = input;
  if (!classification || classification.counterparty === "uncertain") {
    return {
      kind: "hold_for_review",
      reason: "low_confidence",
      recommendation: null,
    };
  }
  const outflow = input.amountMinor > 0n;
  const absAmountMinor = outflow ? input.amountMinor : -input.amountMinor;

  let plan: Exclude<P2pApplied, { kind: "pass_through_ignore" }>;
  let gate: Parameters<typeof isAutoApplyEligible>[0]["kind"];
  switch (classification.counterparty) {
    case "own_account":
      plan = {
        kind: "own_account_transfer",
        transactionKind: "account_transfer",
      };
      gate = "account_transfer";
      break;
    case "member":
      plan = {
        kind: "member_transfer",
        transactionKind: "account_transfer",
        ledgerTransfer: true,
      };
      gate = "account_transfer";
      break;
    case "business":
      plan = {
        kind: "business_purchase",
        transactionKind: outflow ? "purchase" : "refund",
      };
      gate = outflow ? "purchase" : "refund";
      break;
    case "person": {
      if (!classification.personName?.trim()) {
        return {
          kind: "hold_for_review",
          reason: "unnamed_person",
          recommendation: null,
        };
      }
      const name = personLine(classification.personName, classification.memo);
      plan = outflow
        ? {
            kind: "person_settle_up_expense",
            transactionKind: "purchase",
            vendorName: input.vendorName,
            orderEvidence: "not_expected",
            expenseName: name,
          }
        : {
            kind: "person_reimbursement_credit",
            transactionKind: "income",
            economicRole: "reimbursement",
            settleUpVendorName: input.vendorName,
            orderEvidence: "not_expected",
            matchWindow: CREDIT_MATCH_WINDOW,
            name,
          };
      gate = outflow ? "p2p_outflow" : "income";
      break;
    }
  }
  const threshold = input.threshold ?? HIGH_CONFIDENCE_PROBABILITY;
  if (classification.confidence < threshold) {
    return {
      kind: "hold_for_review",
      reason: "low_confidence",
      recommendation: plan,
    };
  }
  return isAutoApplyEligible({
    confidence: classification.confidence,
    absAmountMinor,
    kind: gate,
    threshold,
  })
    ? plan
    : { kind: "hold_for_review", reason: "over_cap", recommendation: plan };
}

/** Days around a P2P reimbursement a paid Purchase it repaid may fall. */
export const P2P_REIMBURSEMENT_MATCH_WINDOW = {
  daysBefore: 30,
  daysAfter: 2,
} as const;

const GENERIC_P2P_MEMO_WORDS = new Set([
  "dinner",
  "lunch",
  "brunch",
  "breakfast",
  "drinks",
  "drink",
  "coffee",
  "food",
  "ticket",
  "tickets",
  "pass",
  "passes",
  "deposit",
  "split",
  "share",
  "part",
  "half",
  "paid",
  "payment",
  "reimbursement",
  "venmo",
  "splitwise",
  "thanks",
  "thank",
  "sorry",
  "delay",
  "group",
  "trip",
  "from",
  "with",
  "for",
  "and",
  "the",
]);

const GENERIC_VENDOR_SUFFIXES =
  /\b(?:inc|llc|co|corp|corporation|restaurant|restaurants|bar|tavern|market|cafe|grill|kitchen|sf|nyc|san francisco|new york)\b/gu;

const normalizeMatchText = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");

const wholePhraseContains = (haystack: string, needle: string) =>
  needle.length >= 4 && ` ${haystack} `.includes(` ${needle} `);

/** Candidate Purchase for automatic P2P reimbursement matching. */
export type P2pReimbursementPurchaseCandidate = {
  id: string;
  shortcode: string;
  date: string;
  vendorName: string | null;
  displayLabel: string | null;
  /** Positive sum of live vendor Expenses on the Purchase (minor units). */
  vendorTotalMinor: bigint;
};

export function reimbursementDescriptor(reimbursement: {
  merchant: string | null;
  rawDescription: string | null;
  notes: string | null;
}) {
  const parsed = parseP2pDescriptor(
    reimbursement.merchant,
    reimbursement.rawDescription,
  );
  let counterparty = parsed?.counterparty ?? null;
  let memo = parsed?.memo ?? null;
  if ((!counterparty || !memo) && reimbursement.notes) {
    const dash = /^(.+?)\s+[—–-]\s+(.+)$/u.exec(reimbursement.notes.trim());
    if (dash) {
      counterparty ??= dash[1]?.trim() ?? null;
      memo ??= dash[2]?.trim() ?? null;
    }
  }
  if (!counterparty || !memo) return null;

  return { memo, name: personLine(counterparty, memo).slice(0, 200) };
}

/**
 * Matches one unallocated P2P `income` transaction to a unique paid Purchase
 * whose vendor/label is explicitly named by the payment memo within the
 * reimbursement window (`daysBefore: 30`..`daysAfter: 2`) at a plausible share
 * (`$1.00 <= repayment <= purchaseTotal`). Never matches on amount alone, and
 * returns `null` if zero or multiple Purchases match.
 */
export function matchP2pReimbursementToPurchase(
  reimbursement: {
    /** Negative minor units (inflow). */
    amountMinor: bigint;
    date: string;
    merchant: string | null;
    rawDescription: string | null;
    notes: string | null;
  },
  purchases: readonly P2pReimbursementPurchaseCandidate[],
): {
  purchaseId: string;
  purchaseShortcode: string;
  expenseName: string;
} | null {
  if (reimbursement.amountMinor >= 0n) return null;
  const absAmount = -reimbursement.amountMinor;
  if (absAmount < 100n) return null;

  const descriptor = reimbursementDescriptor(reimbursement);
  if (!descriptor) return null;
  const { memo } = descriptor;
  const normalizedMemo = normalizeMatchText(memo);
  const memoTokens = normalizedMemo
    .split(" ")
    .filter((token) => token.length >= 4 && !GENERIC_P2P_MEMO_WORDS.has(token));
  const distinctiveMemo = memoTokens.join(" ");
  if (distinctiveMemo.length < 4) return null;

  const matches = purchases.filter((candidate) => {
    if (candidate.vendorTotalMinor < absAmount) return null;
    const daysAfterPurchase = plainDateDaysBetween(
      candidate.date,
      reimbursement.date,
    );
    if (
      daysAfterPurchase < -P2P_REIMBURSEMENT_MATCH_WINDOW.daysAfter ||
      daysAfterPurchase > P2P_REIMBURSEMENT_MATCH_WINDOW.daysBefore
    ) {
      return false;
    }
    const labels = [candidate.vendorName, candidate.displayLabel]
      .filter((label): label is string => Boolean(label?.trim()))
      .flatMap((label) => {
        const full = normalizeMatchText(label);
        const stripped = full
          .replace(GENERIC_VENDOR_SUFFIXES, " ")
          .trim()
          .replace(/\s+/gu, " ");
        return stripped && stripped !== full ? [full, stripped] : [full];
      })
      .filter((label) => label.length >= 4);

    return labels.some(
      (label) =>
        wholePhraseContains(normalizedMemo, label) ||
        wholePhraseContains(label, distinctiveMemo),
    );
  });

  if (matches.length !== 1) return null;
  const winner = matches[0]!;
  return {
    purchaseId: winner.id,
    purchaseShortcode: winner.shortcode,
    expenseName: descriptor.name,
  };
}
