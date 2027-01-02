import { financialAccountIdentityKind } from "@cubby/schemas/financial-account";
import type { FinancialMailEvent } from "@cubby/schemas/financial-mail-event";
import type { EmailId, UserId, VendorId } from "@cubby/schemas/identifiers";
import {
  and,
  between,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { emailFinancialAssociationsReadForTargets } from "~/domains/email/server/repo/email-decision-sql";
import { matchStatementAccount } from "~/domains/financial-transaction/server/policy/statement-account";
import { normalizeEvidenceText } from "~/lib/evidence-text";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  ledgerParty,
  ledgerTransfer,
} from "~/server/db/retained-tables";
import { decision } from "~/server/db/tables/field-provenance";

const refusal = (reason: string) => ({ status: "refused" as const, reason });
const ambiguous = (reason: string) => ({
  status: "ambiguous" as const,
  reason,
});
const waiting = (reason: string) => ({ status: "waiting" as const, reason });

/** Shared, side-effect-free bank proof for a current retained notice. */
export async function provePaymentNotice(
  db: Database,
  emailId: EmailId,
  issuers: readonly { id: VendorId; shortcode: string }[],
  event: FinancialMailEvent | undefined,
  userId: UserId,
  expectedCard: string | null,
) {
  if (event?.kind !== "card_repayment")
    return refusal("The original must confirm a card payment.");
  const { sourceAccountLabel, occurredOn } = event;
  if (!sourceAccountLabel || !occurredOn)
    return refusal(
      "The payment notice must name the account being paid and its payment or due date.",
    );
  if (event.amount.currency !== "USD")
    return refusal(
      "The notice amount must equal the posted payment in USD to the cent.",
    );
  const issuerRefusal = () =>
    refusal(
      "The payment notice sender must uniquely identify its issuing Vendor.",
    );
  if (!issuers.length) return issuerRefusal();
  const tx = repositoryQueries(db);
  const accounts = await tx
    .select({
      id: financialAccount.id,
      shortcode: financialAccount.shortcode,
      providerVendorId: financialAccount.providerVendorId,
      identity: financialAccount.identity,
      cardNumbers: financialAccount.cardNumbers,
      sourceAliases: financialAccount.sourceAliases,
    })
    .from(financialAccount)
    .where(
      and(
        notDeleted(financialAccount),
        inArray(
          financialAccount.providerVendorId,
          issuers.map(({ id }) => id),
        ),
      ),
    );
  const descriptor = normalizeEvidenceText(sourceAccountLabel, {
    ignoreBrandMarks: true,
  });
  const [resolved, ...otherMatches] = issuers
    .map((issuer) =>
      matchStatementAccount(
        {
          source: issuer.shortcode,
          issuerVendorId: issuer.id,
          descriptor,
          providerAccountId: null,
          date: occurredOn,
        },
        accounts,
      ),
    )
    .filter((match) => match.kind !== "none");
  if (resolved?.kind === "ambiguous" || otherMatches.length)
    return ambiguous(
      "The payment notice sender and label must uniquely identify one issuing account.",
    );
  if (resolved?.kind !== "matched")
    return refusal(
      "The notice label and verified issuer must identify the credit-card account receiving the payment by an issuer-scoped alias or a unique active card ending consistent with any printed network.",
    );
  const { account } = resolved;
  const lastDay = shiftPlainDate(occurredOn, 3);
  const date = sql<
    string | null
  >`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`;
  const fundingAccountAvailable = and(
    notDeleted(financialAccount),
    notDeleted(ledgerParty),
    or(
      eq(ledgerParty.kind, "household"),
      and(eq(ledgerParty.kind, "member"), eq(ledgerParty.userId, userId)),
    ),
  );
  let expectedCardId: typeof financialTransaction.$inferSelect.id | undefined;
  if (expectedCard) {
    const [named] = await tx
      .select({
        row: financialTransaction,
        identity: financialAccount.identity,
      })
      .from(financialTransaction)
      .innerJoin(
        financialAccount,
        eq(financialAccount.id, financialTransaction.accountId),
      )
      .innerJoin(
        ledgerParty,
        eq(ledgerParty.id, financialAccount.ledgerPartyId),
      )
      .where(
        and(
          eq(financialTransaction.shortcode, expectedCard),
          notDeleted(financialTransaction),
          fundingAccountAvailable,
        ),
      );
    if (!named)
      return refusal(
        "The requested posted transaction is not available to this member.",
      );
    if (named.identity.kind !== "credit_card")
      return refusal(
        "The notice must identify the credit-card account receiving the payment.",
      );
    if (named.row.accountId !== account.id)
      return refusal(
        "The posted payment is on a different account from the notice's label.",
      );
    if (named.row.kind !== "credit_card_payment")
      return refusal("The requested transaction is not a card payment.");
    if (named.row.amount >= 0n)
      return refusal(
        "A card payment received must be a negative inflow on the credit-card account.",
      );
    if (-named.row.amount !== BigInt(event.amount.minor))
      return refusal(
        "The notice amount must equal the posted payment in USD to the cent.",
      );
    expectedCardId = named.row.id;
    const namedDay = named.row.transactionDate ?? named.row.postedDate;
    if (namedDay && (namedDay < occurredOn || namedDay > lastDay))
      return refusal("The posted payment is outside the notice's date window.");
  }
  const [transaction, extraCard] = await tx
    .select({
      row: financialTransaction,
      available: sql<boolean>`(${fundingAccountAvailable}) is true`,
    })
    .from(financialTransaction)
    .leftJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .leftJoin(ledgerParty, eq(ledgerParty.id, financialAccount.ledgerPartyId))
    .where(
      and(
        eq(financialTransaction.accountId, account.id),
        eq(financialTransaction.status, "posted"),
        eq(financialTransaction.kind, "credit_card_payment"),
        eq(financialTransaction.amount, -BigInt(event.amount.minor)),
        between(date, occurredOn, lastDay),
        notDeleted(financialTransaction),
      ),
    )
    .limit(2);
  if (extraCard)
    return ambiguous(
      "More than one posted payment matches the notice's account, amount and date window.",
    );
  if (!transaction)
    return waiting(
      "the posted card payment on the notice date or within the next three days",
    );
  if (expectedCardId && transaction.row.id !== expectedCardId)
    return waiting(
      "the requested card payment to post within the notice's date window",
    );
  if (!transaction.available)
    return refusal(
      "The transaction's account is not available to this member.",
    );
  const card = transaction.row;
  if (card.ledgerTransferId) {
    const [transfer] = await tx
      .select({ id: ledgerTransfer.id })
      .from(ledgerTransfer)
      .where(
        and(
          eq(ledgerTransfer.id, card.ledgerTransferId),
          notDeleted(ledgerTransfer),
        ),
      );
    if (!transfer)
      return waiting("live transfer evidence for the posted card payment");
  }
  const [funding, extraFunding] = await tx
    .select({
      id: financialTransaction.id,
      shortcode: financialTransaction.shortcode,
      accountId: financialTransaction.accountId,
      accountKind: financialAccount.identity,
      amount: financialTransaction.amount,
      status: financialTransaction.status,
      kind: financialTransaction.kind,
      date,
      available: sql<boolean>`(${fundingAccountAvailable}) is true`,
    })
    .from(financialTransaction)
    .leftJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .leftJoin(ledgerParty, eq(ledgerParty.id, financialAccount.ledgerPartyId))
    .where(
      and(
        notDeleted(financialTransaction),
        card.ledgerTransferId
          ? and(
              eq(financialTransaction.ledgerTransferId, card.ledgerTransferId),
              ne(financialTransaction.id, card.id),
            )
          : and(
              isNull(financialTransaction.ledgerTransferId),
              ne(financialTransaction.accountId, account.id),
              notDeleted(financialAccount),
              sql`${financialAccount.identity}->>'kind' IN (${financialAccountIdentityKind.enum.bank_account}, ${financialAccountIdentityKind.enum.stored_value})`,
              sql`(${fundingAccountAvailable}) is true`,
              eq(financialTransaction.kind, "credit_card_payment"),
              eq(financialTransaction.status, "posted"),
              eq(financialTransaction.amount, -card.amount),
              between(date, occurredOn, lastDay),
            ),
      ),
    )
    .limit(2);
  if (!funding)
    return waiting("the posted funding debit matching this card payment");
  if (extraFunding)
    return ambiguous(
      "Exactly one posted funding debit must pair with the card payment.",
    );
  if (
    !funding.available ||
    !funding.accountKind ||
    !["bank_account", "stored_value"].includes(funding.accountKind.kind) ||
    funding.status !== "posted" ||
    (funding.kind !== "credit_card_payment" &&
      funding.kind !== "account_transfer") ||
    funding.accountId === account.id ||
    funding.amount !== -card.amount ||
    !funding.date ||
    funding.date < occurredOn ||
    funding.date > lastDay
  )
    return refusal(
      "The paired funding leg must have the opposite amount on another authorized account within the notice's date window.",
    );
  const pair = [
    `transferPair:${funding.id}`,
    `financialTransaction:${card.id}`,
  ].sort();
  const [pairDecision] = await tx
    .select({ kind: decision.kind })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "identity"),
        eq(decision.subject, pair[0]!),
        eq(decision.other, pair[1]!),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);
  if (pairDecision?.kind === "distinct")
    return refusal("The member reviewed these payment legs as distinct.");

  if (!card.ledgerTransferId) {
    const [otherCard] = await tx
      .select({ id: financialTransaction.id })
      .from(financialTransaction)
      .innerJoin(
        financialAccount,
        eq(financialAccount.id, financialTransaction.accountId),
      )
      .where(
        and(
          notDeleted(financialAccount),
          notDeleted(financialTransaction),
          ne(financialTransaction.id, card.id),
          isNull(financialTransaction.ledgerTransferId),
          eq(financialTransaction.kind, "credit_card_payment"),
          eq(financialTransaction.amount, card.amount),
          eq(financialTransaction.status, "posted"),
          between(date, occurredOn, lastDay),
          sql`${financialAccount.identity}->>'kind' = ${financialAccountIdentityKind.enum.credit_card}`,
        ),
      )
      .limit(1);
    if (otherCard)
      return ambiguous(
        "The funding debit could pay more than one posted card credit.",
      );
  }
  const claimedAssociations = emailFinancialAssociationsReadForTargets([
    { field: "transactionId", ids: [card.id, funding.id] },
    { field: "fundingTransactionId", id: sql`${funding.id}::uuid` },
  ]);
  const [claimed] = await tx
    .select({ id: claimedAssociations.id })
    .from(claimedAssociations)
    .where(ne(claimedAssociations.emailId, emailId))
    .limit(1);
  if (claimed)
    return refusal(
      "Another payment notice already evidences this transaction.",
    );
  return {
    status: "matched" as const,
    card,
    fundingId: funding.id,
    matchedAccountShortcode: account.shortcode,
    fundingTransactionShortcode: funding.shortcode,
    proof: {
      matchedAccountId: account.id,
      issuerVendorId: account.providerVendorId,
      accountAliasKey: resolved.aliasKey ?? null,
      sourceAccountLabel,
      proposedBy: "agent" as const,
      authority: "automatic" as const,
      match: {
        amountMinor: event.amount.minor,
        currency: "USD" as const,
        paymentDate: occurredOn,
        accountRule: resolved.rule,
      },
    },
  };
}
