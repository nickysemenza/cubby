import { liveHouseholdLoan } from "~/domains/financial-account/server/policy/purchaser";
import { canonicalDescriptor } from "~/domains/financial-transaction/server/policy/statement-account";

type StatementMovementClass =
  | "standard"
  | "loan_payment"
  | "escrow_interest"
  | "escrow_refund"
  | "escrow_disbursement"
  | "loan_unknown";

export type StatementEffectiveMovement = {
  effectiveAmountMinor: bigint;
  movementClass: StatementMovementClass;
  reviewReason: string | null;
};

type StatementMovementInput = {
  providerAmountMinor: bigint;
  description: string | null;
  merchant: string | null;
  /** `proven: false` is a live household loan whose source/account binding did not verify. */
  loan: { providerVendorNames: readonly string[]; proven: boolean } | null;
};

export type StatementLoanAccount = NonNullable<
  Parameters<typeof liveHouseholdLoan>[0]
> & {
  sourceAliases: {
    source: string;
    alias: string;
    externalAccountId: string | null;
  }[];
  vendorName: string | null;
  vendorAliases: string[] | null;
};

/** Require the resolved account and a unique source/account alias to agree. */
export function statementLoanInput(
  row: { source: string; account: string; providerAccountId?: string | null },
  account: StatementLoanAccount | null | undefined,
  accounts: readonly StatementLoanAccount[],
  observations: readonly { providerAccountId: string | null }[],
): StatementMovementInput["loan"] {
  if (!account || !liveHouseholdLoan(account)) return null;
  // A known loan without a verified binding must stay in review, never read as ordinary.
  const unproven = { providerVendorNames: [], proven: false };
  if (
    row.providerAccountId &&
    observations.some(
      (observation) =>
        observation.providerAccountId !== null &&
        observation.providerAccountId !== row.providerAccountId,
    )
  )
    return unproven;
  const scoped = row.providerAccountId
    ? accounts.filter((candidate) =>
        candidate.sourceAliases.some(
          (alias) =>
            alias.source === row.source &&
            alias.externalAccountId === row.providerAccountId,
        ),
      )
    : [];
  if (
    !scoped.length &&
    row.providerAccountId &&
    accounts.some((candidate) =>
      candidate.sourceAliases.some(
        (alias) =>
          alias.source === row.source &&
          canonicalDescriptor(alias.alias) ===
            canonicalDescriptor(row.account) &&
          alias.externalAccountId !== null &&
          alias.externalAccountId !== row.providerAccountId,
      ),
    )
  )
    return unproven;
  const matches = scoped.length
    ? scoped
    : accounts.filter((candidate) =>
        candidate.sourceAliases.some(
          (alias) =>
            alias.source === row.source &&
            canonicalDescriptor(alias.alias) ===
              canonicalDescriptor(row.account) &&
            (!row.providerAccountId ||
              !alias.externalAccountId ||
              alias.externalAccountId === row.providerAccountId),
        ),
      );
  if (matches.length !== 1 || matches[0]!.id !== account.id) return unproven;
  return {
    providerVendorNames: [
      account.vendorName,
      ...(account.vendorAliases ?? []),
    ].filter((name): name is string => Boolean(name)),
    proven: true,
  };
}

const LOAN_PAYMENT_DESCRIPTORS = new Set([
  "payment",
  "loan payment",
  "mortgage payment",
  "payment received",
  "automatic payment",
]);

function isLoanPaymentDescriptor(
  text: string,
  providerVendorNames: readonly string[],
): boolean {
  if (LOAN_PAYMENT_DESCRIPTORS.has(text)) return true;
  if (text === "" || /\b(refund|interest|disbursement)\b/.test(text)) {
    return false;
  }
  return providerVendorNames.some((name) => canonicalDescriptor(name) === text);
}

function classifyLoanMovement(
  text: string,
  providerAmountMinor: bigint,
  providerVendorNames: readonly string[],
): StatementMovementClass {
  if (providerAmountMinor === 0n) return "loan_unknown";
  const interest =
    text === "interest on esc" || /\bescrow interest\b/.test(text);
  const refund = text === "escrow refund";
  const disbursement =
    /\b(property tax|county tax|tax disbursement|homeowners insurance(?: disbursement)?)\b/.test(
      text,
    );
  const payment = isLoanPaymentDescriptor(text, providerVendorNames);
  // Recognize contradictory class words even when the phrase is not itself an exact class.
  const signals = [
    interest || /\binterest\b/.test(text),
    refund || /\brefund\b/.test(text),
    payment || /\bpayment\b/.test(text),
    disbursement,
  ];
  if (signals.filter(Boolean).length > 1) return "loan_unknown";
  if (interest) return "escrow_interest";
  if (refund) return "escrow_refund";
  if (payment) return "loan_payment";
  if (disbursement) return "escrow_disbursement";
  return "loan_unknown";
}

export function statementEffectiveMovement(
  input: StatementMovementInput,
): StatementEffectiveMovement {
  if (!input.loan)
    return {
      effectiveAmountMinor: -input.providerAmountMinor,
      movementClass: "standard",
      reviewReason: null,
    };
  if (!input.loan.proven)
    return {
      effectiveAmountMinor: -input.providerAmountMinor,
      movementClass: "loan_unknown",
      reviewReason: "Loan account binding requires review.",
    };
  const text =
    canonicalDescriptor(input.description ?? "") ||
    canonicalDescriptor(input.merchant ?? "");
  const movementClass = classifyLoanMovement(
    text,
    input.providerAmountMinor,
    input.loan.providerVendorNames,
  );
  if (movementClass === "loan_unknown") {
    return {
      effectiveAmountMinor: -input.providerAmountMinor,
      movementClass,
      reviewReason: "Loan movement requires review.",
    };
  }
  const magnitude =
    input.providerAmountMinor < 0n
      ? -input.providerAmountMinor
      : input.providerAmountMinor;
  return {
    effectiveAmountMinor:
      movementClass === "escrow_disbursement" ? magnitude : -magnitude,
    movementClass,
    reviewReason: null,
  };
}
