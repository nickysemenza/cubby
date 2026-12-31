import type { FinancialAccountIdentity } from "@cubby/schemas/financial-account-fields";
import {
  financialTransactionSettlementViolation,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import type {
  StatementCounterparty,
  StatementKindVotes,
} from "@cubby/schemas/statement-answers";

import { paymentAppVendorName } from "~/domains/financial-transaction/server/policy/p2p-stored-value";
import { type StatementEffectiveMovement } from "~/domains/transaction-import/server/policy/statement-effective-movement";

type KindRule = {
  kind: FinancialTransactionKind;
  /** The category only implies this kind for money moving in this direction. */
  direction?: "inflow" | "outflow";
  /** The kind the category implies for money coming in, when that differs. */
  inflow?: FinancialTransactionKind;
};

/** A statement charge's kind and whether a rule chose it. */
export type StatementTransactionKind = {
  kind: FinancialTransactionKind;
  kindSource: "rule" | "sign";
};

/**
 * Provider categories that name a non-spending movement. Keys are normalized
 * (lowercase, `&`/`and` folded) so Monarch and Copilot spellings share a rule.
 */
const CATEGORY_RULES = new Map<string, KindRule>(
  Object.entries({
    paychecks: { kind: "income", direction: "inflow" },
    "other income": { kind: "income", direction: "inflow" },
    "business income": { kind: "income", direction: "inflow" },
    income: { kind: "income", direction: "inflow" },
    "dividends capital gains": { kind: "income", direction: "inflow" },
    // A reversed fee is an adjustment (a refund is goods returned).
    interest: { kind: "interest" },
    transfer: { kind: "account_transfer" },
    transfers: { kind: "account_transfer" },
    "internal transfer": { kind: "account_transfer" },
    // A loan or mortgage payment moves money onto a liability account.
    "loan repayment": { kind: "account_transfer" },
    mortgage: { kind: "account_transfer" },
    "mortgage payment": { kind: "account_transfer" },
    "student loans": { kind: "account_transfer" },
    "student loan": { kind: "account_transfer" },
    "auto loan": { kind: "account_transfer" },
    "car loan": { kind: "account_transfer" },
    "credit card payment": { kind: "credit_card_payment" },
    payment: { kind: "credit_card_payment" },
    payments: { kind: "credit_card_payment" },
    credit: { kind: "refund", direction: "inflow" },
    "balance adjustments": { kind: "adjustment" },
    "financial fees": { kind: "fee", inflow: "adjustment" },
    fees: { kind: "fee", inflow: "adjustment" },
  } satisfies Record<string, KindRule>),
);

/**
 * Categories that mix spending with money moves (rent vs. a mortgage
 * payment, cash withdrawn vs. spent, a check to anyone), so they never imply
 * a kind in either direction.
 */
const AMBIGUOUS_CATEGORIES = new Set([
  "mortgage rent",
  "cash atm",
  "atm",
  "check",
  "checks",
]);

/**
 * Inflow categories too generic to say what a credit-card credit is; a
 * concrete spending category on one reads as a retail refund.
 */
const GENERIC_INFLOW_CATEGORIES = new Set([
  "other",
  "uncategorized",
  "misc",
  "miscellaneous",
  "general",
  "unknown",
]);

/** A stored-value account funding from or withdrawing to a bank. */
const STORED_VALUE_MOVE =
  /\b(withdrawal|instant\s+transfer|bank\s+transfer|transfer\s+to\s+bank|add\s+money|cash\s+out)\b/i;
/** A bank descriptor naming a move to or from the member's own account. */
const BANK_SELF_TRANSFER =
  /\b(requested\s+transfer\s+to|transfer\s+(to|from)\b.*\b(checking|savings|bank))\b/i;
/** Explicit ATM operator fee on a bank account. */
const BANK_ATM_FEE = /\batm\s+(?:fee|surcharge)\b/i;
/** Explicit ATM cash withdrawal on a bank account (move to pocket cash, not spending). */
const BANK_ATM_WITHDRAWAL = /\batm\s+withdrawal\b|^pai\s+iso\b/i;
/** Seller payout from a marketplace into checking (eBay managed payments / EDI). */
const BANK_MARKETPLACE_PAYOUT =
  /\bebay\s+(?:payout|edi\s+pymnts?|com\w*\s+payments)\b/i;
const PAYMENT_APP = /\b(venmo|apple\s*cash|cash\s*app|paypal)\b/i;
/** A merchant that is only the payment app, optionally with a move word. */
const PAYMENT_APP_ONLY =
  /^(venmo|apple\s*cash|cash\s*app|paypal)(\s+(cashout|transfer|payment|withdrawal|deposit|instant\s+transfer))?$/i;
const PAYMENT_APP_MOVE =
  /\b(venmo|apple\s*cash|cash\s*app|paypal)\b.*\b(cashout|transfer|payment|withdrawal|deposit)\b/i;
/** Categories a bank-side payment-app cash-out is filed under. */
const CASHOUT_CATEGORIES = new Set([
  "other",
  "transfers",
  "transfer",
  "uncategorized",
]);
/** A federal or state income-tax payment: spending, never a transfer. */
const TAX_PAYMENT =
  /\b(irs\s*usataxpymt|internal\s+revenue\s+service|franchise\s+tax\s+bo(?:ard)?)\b/i;
/** Explicit credit-card bill payment inflow on a card statement. */
const CREDIT_CARD_PAYMENT =
  /\b(?:payment\s+thank\s+you|pymt\s+thank\s+you|payment\s+received|autopay\s+payment|automatic\s+payment|online\s+payment|mobile\s+payment|credit\s+card\s+payment|bill\s+payment)\b/i;
/** Credit-card perk, cashback, or statement credit (legitimate card income). */
const CREDIT_CARD_REWARD_CREDIT =
  /\b(?:cash\s*back|rewards?\s+credit|statement\s+credit|stmnt\s+crdt|resy\s+credit|platinum\b.*\bcredit|membership\s+credit|travel\s+credit|airline\s+fee\s+credit|loyalty\s+credit|credit\s+adjustment)\b/i;

/**
 * A bank inflow from a payment app that names no other seller: the member
 * cashing out their own balance.
 */
const isPaymentAppCashout = (
  text: string,
  rawDescription: string,
  merchant: string,
) =>
  PAYMENT_APP.test(text) &&
  (!merchant ||
    PAYMENT_APP_ONLY.test(merchant) ||
    PAYMENT_APP_MOVE.test(rawDescription) ||
    PAYMENT_APP_ONLY.test(rawDescription));

/** What each recognized loan-statement movement records. */
const LOAN_MOVEMENT_KINDS: Partial<
  Record<StatementEffectiveMovement["movementClass"], FinancialTransactionKind>
> = {
  loan_payment: "account_transfer",
  escrow_interest: "interest",
  escrow_refund: "adjustment",
  // Property tax or homeowners insurance paid out of escrow is real spending.
  escrow_disbursement: "purchase",
};

const foldProviderCategory = (category: string) =>
  category
    .normalize("NFKC")
    .toLowerCase()
    .replace(/&|\band\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const descriptorKindRule = (input: {
  accountKind?: FinancialAccountIdentity["kind"];
  direction: "inflow" | "outflow";
  category: string | null;
  rawDescription: string;
  merchant: string;
}): FinancialTransactionKind | null => {
  const text = `${input.rawDescription} ${input.merchant}`.trim();
  if (input.accountKind === "stored_value" && STORED_VALUE_MOVE.test(text))
    return "account_transfer";
  if (input.accountKind === "bank_account") {
    if (BANK_SELF_TRANSFER.test(text)) return "account_transfer";
    if (input.direction === "outflow") {
      if (BANK_ATM_FEE.test(text)) return "fee";
      if (BANK_ATM_WITHDRAWAL.test(text)) return "account_transfer";
    }
    if (input.direction === "inflow" && BANK_MARKETPLACE_PAYOUT.test(text))
      return "income";
    if (
      input.direction === "inflow" &&
      (!input.category || CASHOUT_CATEGORIES.has(input.category)) &&
      isPaymentAppCashout(text, input.rawDescription, input.merchant)
    )
      return "account_transfer";
  }
  if (
    input.accountKind === "credit_card" &&
    input.direction === "inflow" &&
    (CREDIT_CARD_PAYMENT.test(text) ||
      input.merchant.toLowerCase() === "payment")
  )
    return "credit_card_payment";
  if (input.direction === "outflow" && TAX_PAYMENT.test(text))
    return "purchase";
  return null;
};

function admitsStatementKind(
  kind: FinancialTransactionKind,
  amountMinor: bigint,
) {
  return !financialTransactionSettlementViolation({
    linked: false,
    kind,
    amount: amountMinor < 0n ? -1 : amountMinor > 0n ? 1 : 0,
  });
}

/**
 * The kind a statement charge would be recorded as, and whether a rule chose
 * it. `sign` means no category spoke to it: only the amount's direction did,
 * so a model or member must label it before bulk acceptance.
 */
export function statementTransactionKind(input: {
  sourceCategory: string | null;
  accountKind?: FinancialAccountIdentity["kind"];
  rawDescription?: string | null;
  merchant?: string | null;
  /** Cubby convention: positive is money out of the account. */
  amountMinor: bigint;
  /** The loan-statement class `statementEffectiveMovement` read off the row. */
  movementClass?: StatementEffectiveMovement["movementClass"];
}): StatementTransactionKind {
  const direction = input.amountMinor > 0n ? "outflow" : "inflow";
  const signKind: FinancialTransactionKind =
    direction === "outflow" ? "purchase" : "refund";
  const ruled = (kind: FinancialTransactionKind): StatementTransactionKind =>
    // A rule never proposes a kind the transaction schema would refuse.
    admitsStatementKind(kind, input.amountMinor)
      ? { kind, kindSource: "rule" }
      : { kind: signKind, kindSource: "sign" };
  const loanKind = input.movementClass
    ? LOAN_MOVEMENT_KINDS[input.movementClass]
    : undefined;
  if (loanKind) return ruled(loanKind);
  // A loan row whose movement went unread is never spending by default.
  const loan = input.accountKind === "loan";
  if (
    direction === "inflow" &&
    input.accountKind === "bank_account" &&
    /\binterest\b/i.test(input.rawDescription ?? "")
  )
    return { kind: "interest", kindSource: "rule" };
  const category = input.sourceCategory
    ? foldProviderCategory(input.sourceCategory)
    : null;
  const rawDescription = (input.rawDescription ?? "").trim();
  const merchant = (input.merchant ?? "").trim();
  if (!loan) {
    // Before the ambiguous categories: providers file a payment-app
    // withdrawal under Cash & ATM or Other, and card payments under Income.
    const byDescriptor = descriptorKindRule({
      accountKind: input.accountKind,
      direction,
      category,
      rawDescription,
      merchant,
    });
    if (byDescriptor) return ruled(byDescriptor);
  }
  if (!category) return { kind: signKind, kindSource: "sign" };
  if (AMBIGUOUS_CATEGORIES.has(category))
    return { kind: signKind, kindSource: "sign" };
  const rule = CATEGORY_RULES.get(category);
  if (rule && (!rule.direction || rule.direction === direction)) {
    const proposed =
      direction === "inflow" && rule.inflow ? rule.inflow : rule.kind;
    // Providers occasionally file retail returns on credit cards under generic
    // income categories (e.g. Paychecks, Other Income); only honor income on a
    // card when the descriptor names a card reward or statement credit.
    if (
      input.accountKind === "credit_card" &&
      direction === "inflow" &&
      proposed === "income" &&
      !CREDIT_CARD_REWARD_CREDIT.test(`${rawDescription} ${merchant}`.trim())
    ) {
      return { kind: signKind, kindSource: "sign" };
    }
    return ruled(proposed);
  }
  if (rule) return { kind: signKind, kindSource: "sign" };
  // A card credit under a concrete spending category is goods returned.
  if (
    input.accountKind === "credit_card" &&
    direction === "inflow" &&
    !GENERIC_INFLOW_CATEGORIES.has(category)
  )
    return ruled("refund");
  // Any other category is read as spending, which settles an outflow as a
  // purchase, except on a loan. An inflow under one may still be a payment,
  // transfer or income the provider filed under a generic category, so it
  // waits for a label.
  return {
    kind: signKind,
    kindSource: direction === "outflow" && !loan ? "rule" : "sign",
  };
}

type KindDecision = {
  kind: FinancialTransactionKind;
  kindSource: "rule" | "model" | "sign";
  votes: StatementKindVotes;
  counterparty: StatementCounterparty;
};
export type StatementDescriptor = {
  rawDescription: string | null;
  merchant: string | null;
};
type OwnAccountMove = {
  accountId: string | null;
  ledgerTransfer: boolean;
} | null;

/** Rails a person can pay or be paid through: payment apps and checks. */
const P2P_RAIL =
  / (venmo|zelle|cash ?app|square cash|paypal|apple cash|(check|chk) [0-9]+) /;

/**
 * Whether a person can be on the other side of a row: it is on a stored-value
 * (payment-app) account or its descriptor names a payment app or a check.
 * Cards and banks pay people only through such a rail; elsewhere a person-like
 * name is a seller, such as a Square or Shopify shop, or a bill naming the
 * member.
 */
function statementP2PRail(
  descriptor: StatementDescriptor,
  counterparty: Pick<StatementCounterparty, "storedValue">,
) {
  return (
    counterparty.storedValue ||
    P2P_RAIL.test(
      words(`${descriptor.rawDescription ?? ""} ${descriptor.merchant ?? ""}`),
    )
  );
}

/** Explicit payment wording is sufficient to withhold a merchant suggestion. */
export function statementNamesPayment(
  descriptor: StatementDescriptor & {
    accountKind?: FinancialAccountIdentity["kind"] | null;
    accountType?:
      | Extract<
          FinancialAccountIdentity,
          { kind: "bank_account" }
        >["accountType"]
      | null;
    accountDescriptor?: string;
  },
) {
  const text = `${descriptor.rawDescription ?? ""} ${descriptor.merchant ?? ""}`;
  const account = descriptor.accountKind
    ? ""
    : (descriptor.accountDescriptor ?? "");
  const railText = `${text} ${account}`;
  // PayPal checkout carries a merchant after PP*, unlike peer-payment rows.
  const peerText = /\bPP\*\s*[\p{L}\p{N}]/iu.test(text)
    ? railText.replace(/\bpaypal\b/gi, "")
    : railText;
  const checking =
    descriptor.accountKind === "bank_account" &&
    descriptor.accountType === "checking";
  return (
    P2P_RAIL.test(words(peerText)) ||
    /\bsplitwise\b/i.test(peerText) ||
    CREDIT_CARD_PAYMENT.test(text) ||
    BANK_SELF_TRANSFER.test(text) ||
    (descriptor.accountKind === "bank_account" &&
      /\b(?:epayment\s+ach\s+pmt|applecard\s+gsbank\s+payment|(?:online|ach|wire|internal)\s+transfer\s+(?:to|from))\b/i.test(
        text,
      )) ||
    (checking &&
      /\b(?:credit\s+crd\s+(?:autopay|epay)|crcardpmt|amex\s+epayment|(?:online|ach|wire|internal)\s+transfer)\b/i.test(
        text,
      ))
  );
}

/**
 * The kind a create records, from the sources' votes. An own-account move is
 * a transfer; a confident person label makes an outflow your share of a
 * shared cost (purchase) and an inflow a repayment (income); otherwise two
 * agreeing votes outrank the rule, which outranks the label. Off a
 * peer-payment rail a person label or history reads as a business.
 */
export function decideStatementKind(input: {
  /** Cubby convention: positive is money out of the account. */
  amountMinor: bigint;
  votes: StatementKindVotes;
  counterparty: StatementCounterparty;
  transfer: OwnAccountMove;
  descriptor: StatementDescriptor;
}): KindDecision {
  const { votes, transfer } = input;
  const counterparty: StatementCounterparty = statementP2PRail(
    input.descriptor,
    input.counterparty,
  )
    ? input.counterparty
    : {
        ...input.counterparty,
        label:
          input.counterparty.label === "person"
            ? "business"
            : input.counterparty.label,
        history:
          input.counterparty.history === "person"
            ? null
            : input.counterparty.history,
      };
  const decided = (
    kind: FinancialTransactionKind,
    kindSource: KindDecision["kindSource"],
  ): KindDecision => ({ kind, kindSource, votes, counterparty });
  if (transfer) return decided("account_transfer", "rule");
  if (counterparty.label === "person")
    return decided(input.amountMinor > 0n ? "purchase" : "income", "model");
  // A kind the transaction schema refuses at this sign is never proposed.
  const cast = [votes.rule, votes.label, votes.history].filter(
    (vote): vote is FinancialTransactionKind =>
      vote !== null &&
      vote !== "mixed" &&
      admitsStatementKind(vote, input.amountMinor),
  );
  const majority = cast.find(
    (kind) => cast.filter((vote) => vote === kind).length >= 2,
  );
  if (majority)
    return decided(majority, votes.rule === majority ? "rule" : "model");
  if (votes.rule && cast.includes(votes.rule))
    return decided(votes.rule, "rule");
  if (votes.label && cast.includes(votes.label))
    return decided(votes.label, "model");
  return decided(input.amountMinor > 0n ? "purchase" : "refund", "sign");
}

/** Kinds that move money between accounts rather than spend it. */
const MONEY_MOVE_KINDS = ["account_transfer", "credit_card_payment"] as const;
const MONEY_MOVES = new Set<KindDecision["kind"]>(MONEY_MOVE_KINDS);

const isMoneyMoveKind = (kind: KindDecision["kind"]) => MONEY_MOVES.has(kind);

/**
 * Spending needs agreeing evidence and a supported business counterparty.
 * An undisputed non-spending rule or confident label can record a standalone
 * transaction. A discovered pair must be clean; person-to-person rails and
 * cross-owner movements still require their own evidence and review.
 */
export function kindAgreed(
  create: KindDecision & Partial<StatementDescriptor>,
  /** The judgment's own-account move, stored or as listed. */
  transfer: Pick<NonNullable<OwnAccountMove>, "ledgerTransfer"> | null,
  pair: Pick<{ clean: boolean }, "clean"> | null = null,
): boolean {
  const { votes, counterparty } = create;
  let isP2pRail: boolean | undefined;
  if (isMoneyMoveKind(create.kind)) {
    if (pair) return pair.clean;
    if (transfer?.ledgerTransfer) return false;
    if (create.rawDescription !== undefined) {
      isP2pRail = statementP2PRail(
        {
          rawDescription: create.rawDescription,
          merchant: create.merchant ?? null,
        },
        counterparty,
      );
      if (isP2pRail) return false;
    }
  } else if (transfer) return false;
  const cast = [votes.rule, votes.label, votes.history].filter(
    (vote) => vote !== null,
  );
  if (cast.some((vote) => vote !== create.kind)) return false;
  if (counterparty.label === "person" || counterparty.history === "person")
    return false;
  const nonSpending = [
    "interest",
    "income",
    "account_transfer",
    "credit_card_payment",
    "adjustment",
  ].includes(create.kind);
  if (
    nonSpending &&
    (votes.rule === create.kind || votes.label === create.kind) &&
    (counterparty.label === "business" || Boolean(transfer)) &&
    create.rawDescription !== undefined &&
    !(
      isP2pRail ??
      statementP2PRail(
        {
          rawDescription: create.rawDescription,
          merchant: create.merchant ?? null,
        },
        counterparty,
      )
    )
  )
    return true;
  if (cast.length < 2) return false;
  if (counterparty.storedValue) return counterparty.history === "business";
  return counterparty.label === "business";
}

export type OwnAccount = {
  id: string;
  kind: FinancialAccountIdentity["kind"];
  /** Provider, institution and provider-Vendor names a descriptor may use. */
  names: string[];
  ledgerPartyId: string | null;
};

/** Balance accounts money can be cashed out of or funded into. */
const BALANCE_KINDS = new Set<OwnAccount["kind"]>([
  "stored_value",
  "bank_account",
]);
/** Words a cash-out or funding descriptor uses; a payment to someone has none. */
const MOVE_WORDS =
  /\b(cash ?out|transfer|trnsfr|xfer|withdrawal|withdraw|add ?funds|top ?up|deposit)\b/;

const words = (text: string) =>
  ` ${text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()} `;

const statementMayNameOwnAccount = (descriptor: string) =>
  MOVE_WORDS.test(words(descriptor));

/**
 * The member's own balance account a cash-out or funding descriptor names,
 * when the charge's account and the named one are both balance accounts and
 * at least one holds stored value. Several fits prefer the charge account's
 * owner; a fit still ambiguous names no account.
 */
export function ownAccountNamed(
  descriptor: string,
  account: OwnAccount,
  accounts: readonly OwnAccount[],
): OwnAccountMove {
  if (!BALANCE_KINDS.has(account.kind)) return null;
  const text = words(descriptor);
  if (!MOVE_WORDS.test(text)) return null;
  const named = accounts.filter(
    (other) =>
      other.id !== account.id &&
      BALANCE_KINDS.has(other.kind) &&
      (other.kind === "stored_value" || account.kind === "stored_value") &&
      other.names.some((name) => {
        const key = words(name);
        return key.trim().length >= 3 && text.includes(key);
      }),
  );
  if (!named.length) return null;
  const sameOwner = named.filter(
    (other) => other.ledgerPartyId === account.ledgerPartyId,
  );
  const [only] = sameOwner.length ? sameOwner : named;
  // Every fit belonging to another owner still owes a LedgerTransfer.
  if ((sameOwner.length || named.length) !== 1)
    return { accountId: null, ledgerTransfer: !sameOwner.length };
  return {
    accountId: only!.id,
    ledgerTransfer:
      only!.ledgerPartyId !== null &&
      account.ledgerPartyId !== null &&
      only!.ledgerPartyId !== account.ledgerPartyId,
  };
}

/**
 * Whether a charge books the same under either of two descriptions: one kind
 * from the same rule. A movement between accounts, or a row a person can be on
 * the other side of, never qualifies, because its description can name them.
 */
export function statementWordingsBookAlike(
  charge: Omit<
    Parameters<typeof statementTransactionKind>[0],
    "rawDescription" | "accountKind"
  > & { accountKind: FinancialAccountIdentity["kind"] },
  before: string,
  after: string,
): boolean {
  const read = (rawDescription: string) => {
    const merchant = charge.merchant ?? null;
    const { kind, kindSource } = statementTransactionKind({
      ...charge,
      rawDescription,
    });
    return {
      kind,
      kindSource,
      namesOtherSide:
        isMoneyMoveKind(kind) ||
        statementMayNameOwnAccount(`${rawDescription} ${merchant ?? ""}`) ||
        statementP2PRail(
          { rawDescription, merchant },
          { storedValue: charge.accountKind === "stored_value" },
        ) ||
        paymentAppVendorName([rawDescription, merchant]) !== null,
    };
  };
  const [was, is] = [read(before), read(after)];
  return (
    !was.namesOtherSide &&
    !is.namesOtherSide &&
    was.kind === is.kind &&
    was.kindSource === is.kindSource
  );
}
