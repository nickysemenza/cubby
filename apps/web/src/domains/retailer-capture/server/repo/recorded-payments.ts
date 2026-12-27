import { PROOF_LAG_DAYS } from "@cubby/schemas/browser-repair";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import type { LedgerPartyId, PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";

import { soleCardAccess } from "~/domains/financial-account/server/policy/purchaser";
import { WALLET_PREFIX } from "~/domains/financial-transaction/server/policy/bipartite-dedup";
import {
  countsAsPosted,
  POSTING_WINDOW_DAYS,
} from "~/domains/financial-transaction/server/policy/settlement-window";
import { resolveAccountPurchaserId } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { plainDateDaysBetween } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  type purchase,
} from "~/server/db/schema";

import { refuse } from "../policy/printed-order";

/** What was paid for a purchase, when, and the cards its account had then. */
export async function recordedPayments(db: Database, purchaseId: PurchaseId) {
  const rows = await repositoryQueries(db)
    .select({
      transaction: financialTransaction,
      date: financialTransaction.transactionDate,
      postedDate: financialTransaction.postedDate,
      status: financialTransaction.status,
      account: financialAccount,
      amountMinor: financialTransactionAllocation.amountMinor,
      confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
      chargeMinor: financialTransaction.amount,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, purchaseId),
        notDeleted(financialTransactionAllocation),
      ),
    );
  return rows.map(({ date, postedDate, ...payment }) => {
    const paidAt = date ?? postedDate;
    const known = cardLastFoursOn(payment.account.cardNumbers, paidAt);
    return { ...payment, paidAt, known };
  });
}

type Payments = Awaited<ReturnType<typeof recordedPayments>>;
const isFinal = ({ transaction }: Payments[number]) =>
  countsAsPosted(transaction);

/** The one final charge among these payments, unless it also paid for other
 * purchases. */
const soleChargeOf = ([payment, ...more]: Payments) =>
  payment &&
  !more.length &&
  isFinal(payment) &&
  payment.transaction.kind === "purchase" &&
  !(payment.transaction.deletedAt ?? payment.account.deletedAt) &&
  payment.amountMinor === payment.transaction.amount
    ? {
        transactionId: payment.transaction.id,
        confirmsMerchant: payment.confirmsMerchant,
        amountMinor: payment.amountMinor,
        paidAt: payment.paidAt,
      }
    : null;

/** Whether another member alone uses the card of one of these payments. The
 * card may be shared, or its holder unknown. */
export async function onAnothersCard(
  db: Database,
  payments: Awaited<ReturnType<typeof recordedPayments>>,
  member: LedgerPartyId,
) {
  const holders = payments.flatMap(({ account }) => [
    account.ledgerPartyId,
    account.primaryCardholderId,
  ]);
  const parties = await repositoryQueries(db)
    .select({
      id: ledgerParty.id,
      kind: ledgerParty.kind,
      shortcode: ledgerParty.shortcode,
    })
    .from(ledgerParty)
    .where(
      inArray(ledgerParty.id, [member, ...holders.filter((id) => id !== null)]),
    );
  const party = (id: LedgerPartyId | null) =>
    parties.find((one) => one.id === id);
  return payments.some(({ account, paidAt }) => {
    const { primaryCardholderId, authorizedUsers } = account;
    const holder =
      party(account.ledgerPartyId)?.kind === "member"
        ? account.ledgerPartyId
        : primaryCardholderId;
    return (
      holder !== null &&
      ![holder, primaryCardholderId].includes(member) &&
      soleCardAccess(
        authorizedUsers.filter(
          (user) => user.ledgerPartyId === party(member)?.shortcode,
        ),
        paidAt,
      )
    );
  });
}

/** Those of these card endings that an account has or had. A phone's wallet
 * prints its own number instead, and a replaced card one that may be lost. */
async function knownCards(db: Database, endings: readonly string[]) {
  const accounts = await repositoryQueries(db)
    .select({ cards: financialAccount.cardNumbers })
    .from(financialAccount)
    .where(notDeleted(financialAccount));
  const known = new Set(
    accounts.flatMap(({ cards }) => cards.map(({ last4 }) => last4)),
  );
  return endings.filter((ending) => known.has(ending));
}

/** That charge of a purchase, unless another member alone uses its card and
 * nothing else says that the purchase is this member's. */
export async function soleCharge(
  db: Database,
  purchaseId: PurchaseId,
  member: LedgerPartyId,
  isMembers = false,
) {
  const payments = await recordedPayments(db, purchaseId);
  return isMembers || !(await onAnothersCard(db, payments, member))
    ? soleChargeOf(payments)
    : null;
}

/**
 * Every card the page or either reading gives must be one of the paying
 * account's. Without an order number that Cubby knew before this page, the card
 * is part of the match, so an account whose cards Cubby does not know cannot
 * settle it.
 *
 * What the page leaves out, the recorded payment must supply on its own: the
 * whole total for a payment printed without its amount or a total labelled
 * estimated or left out, which only a final charge settles, one final charge of
 * the whole total for a payment that a reading does not give, and for a date
 * printed without its year also a day near it on that very card. Where the
 * page alone shows whose login it is, `proof` says if both readings give its
 * card, and the order must be from the week before the recorded date. An order
 * found for a purchase without a number may be on a shared card, and not on one
 * that another member alone uses.
 *
 * Returns whether that card is the member's alone, as only then it shows whose
 * store account this is, and whether one final charge of the whole total on the
 * page's one card is all that was paid.
 */
export async function checkRecordedPayment(
  tx: Database,
  target: typeof purchase.$inferSelect,
  {
    cardEndings,
    yearInferred,
    mailedOn,
    isNumberKnown = target.orderId !== null,
    isTied = false,
    byWallet = false,
    otherMasks = [],
    givenDays = [],
    tenderInferred,
    lacksPayment = false,
    totalEstimated = false,
    proof,
  }: {
    cardEndings: string[];
    yearInferred: boolean;
    /** The day the mail came, when a mail is the evidence. The one final charge
     * is its total. A card on it is one the account had by then, also one it gave
     * up before. */
    mailedOn?: string | undefined;
    /** Whether the purchase had its order number before this evidence. One made
     * for the claim has only the claim's, which proves nothing. */
    isNumberKnown?: boolean | undefined;
    /** Whether that mail is the purchase's own. A known order number then says
     * the rest, and without one only another account's card speaks against it. */
    isTied?: boolean | undefined;
    /** Whether both readings of it say that a wallet paid. */
    byWallet?: boolean;
    /** Those of `cardEndings` that are no card's, as both readings give another. */
    otherMasks?: string[];
    /** The days its readers gave the order. None may be long before a payment. */
    givenDays?: string[];
    tenderInferred: boolean;
    /** Whether a reading gives no payment at all. */
    lacksPayment?: boolean;
    totalEstimated?: boolean;
    proof: { cardAgreed: boolean; ledgerPartyId: LedgerPartyId } | null;
  },
  { orderedAt, totalMinor }: { orderedAt: string; totalMinor: bigint },
) {
  const payments = await recordedPayments(tx, target.id);
  const paidByCard = (known: readonly string[], printed = cardEndings) =>
    printed.length > 0 && printed.every((lastFour) => known.includes(lastFour));
  // Some banks write a phone's payment before the store's name.
  const isDevice =
    byWallet ||
    (!!mailedOn &&
      payments.every(({ transaction: { merchant, rawDescription } }) =>
        [merchant, rawDescription].some((text) =>
          WALLET_PREFIX.test(text ?? ""),
        ),
      ));
  const named =
    isTied || isDevice ? await knownCards(tx, cardEndings) : cardEndings;
  if (
    named.length &&
    !(isTied && isNumberKnown) &&
    payments.some(({ known, account, paidAt }) => {
      const cards = mailedOn
        ? cardLastFoursOn(
            account.cardNumbers.map((card) => ({ ...card, validTo: null })),
            paidAt,
          )
        : known;
      return cards.length
        ? !paidByCard(
            cards,
            named.filter((ending) => !otherMasks.includes(ending)),
          )
        : !isNumberKnown;
    })
  )
    refuse(
      "account_conflict",
      "A card printed on the page is not a known card of the account that paid.",
      "payments",
    );
  const paid = payments.reduce((sum, entry) => sum + entry.amountMinor, 0n);
  const isSoleCharge = soleChargeOf(payments)?.amountMinor === totalMinor;
  if (lacksPayment && !isSoleCharge)
    refuse(
      "needs_member",
      "A reading gives no payment, and no single final charge of the whole total stands for it.",
      "payments",
    );
  const paidInFull =
    isSoleCharge &&
    cardEndings.length === 1 &&
    payments.every(({ known }) => paidByCard(known));
  const near = (day: string | null) =>
    day !== null &&
    Math.abs(plainDateDaysBetween(day, orderedAt)) <=
      ORDER_BANK_MATCH_WINDOW_DAYS;
  const lag = target.date ? plainDateDaysBetween(orderedAt, target.date) : -1;
  if (
    proof &&
    !(
      proof.cardAgreed &&
      payments.length &&
      paid === totalMinor &&
      lag >= 0 &&
      lag <= PROOF_LAG_DAYS &&
      payments.every(({ paidAt, known }) => near(paidAt) && paidByCard(known))
    )
  )
    refuse(
      "needs_member",
      "Nothing but this page shows whose login the browser has, and its total, date and card do not all match the recorded payment.",
      "payments",
    );
  const isLongBefore = (day: string) =>
    payments.some(
      ({ paidAt }) =>
        !paidAt ||
        plainDateDaysBetween(day, paidAt) > ORDER_BANK_MATCH_WINDOW_DAYS,
    );
  if (givenDays.some(isLongBefore))
    refuse(
      "needs_member",
      "A reading dates the order too long before its charge.",
      "orderedAt",
    );
  // A store may charge when it ships. A mail that gives a later day is a receipt
  // only if it came with the charge, or else announces one. An order placed after
  // the payment is a later one, such as a renewal.
  const isDatedAhead = givenDays.some((day) => day > (mailedOn ?? day));
  if (
    mailedOn &&
    !payments.every(
      ({ paidAt }) =>
        paidAt &&
        plainDateDaysBetween(paidAt, orderedAt) <= POSTING_WINDOW_DAYS &&
        (isDatedAhead
          ? Math.abs(plainDateDaysBetween(mailedOn, paidAt)) <=
            POSTING_WINDOW_DAYS
          : plainDateDaysBetween(mailedOn, paidAt) <=
            ORDER_BANK_MATCH_WINDOW_DAYS),
    )
  )
    refuse(
      "needs_member",
      "This purchase's payment is from too long before or after this mail.",
    );
  if (
    (yearInferred || tenderInferred || totalEstimated) &&
    (!payments.length ||
      paid !== totalMinor ||
      (totalEstimated && !payments.every(isFinal)))
  )
    refuse(
      "needs_member",
      "The page leaves out the year or the paid amount, or a final total, and no recorded payment of the whole total supports it.",
    );
  if (
    yearInferred &&
    !payments.every(({ paidAt, known }) => near(paidAt) && paidByCard(known))
  )
    refuse(
      "needs_member",
      "The order's full date is not printed, and no recorded payment near that day on the printed card supports it.",
    );
  if (
    proof &&
    !isNumberKnown &&
    (await onAnothersCard(tx, payments, proof.ledgerPartyId))
  )
    refuse(
      "needs_member",
      "Another member alone uses the card that paid for this purchase.",
      "payments",
    );
  for (const { account, paidAt } of proof ? payments : [])
    if (
      !soleCardAccess(account.authorizedUsers, paidAt) ||
      (await resolveAccountPurchaserId(tx, account, paidAt)) !==
        proof?.ledgerPartyId
    )
      return { namesAccount: false, paidInFull };
  return { namesAccount: true, paidInFull };
}
