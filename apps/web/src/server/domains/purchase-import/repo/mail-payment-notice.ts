import type { FinancialMailEvent } from "@cubby/schemas/financial-mail-event";
import type { EmailId, UserId, VendorId } from "@cubby/schemas/identifiers";
import { normalizeEvidenceText } from "@cubby/shared/evidence-text";
import { and, between, eq, isNull, ne, or, sql } from "drizzle-orm";

import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  ledgerParty,
} from "~/server/db/retained-tables";
import { emailFinancialAssociationsRead } from "~/server/domains/email/repo/email-decision-sql";
import { matchStatementAccount } from "~/server/domains/financial-transaction/policy/statement-account";
import { createAppError } from "~/server/errors/app-error";

/** The household gate holds while we check the exact notice and posted payment. */
export async function exactPaymentNotice(
  db: Database,
  emailId: EmailId,
  issuers: readonly { id: VendorId; shortcode: string }[],
  event: FinancialMailEvent | undefined,
  transaction: typeof financialTransaction.$inferSelect,
  userId: UserId,
) {
  if (
    event?.kind !== "card_repayment" ||
    transaction.kind !== "credit_card_payment"
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A session can link only a card payment notice to a posted credit card payment.",
    );
  const { sourceAccountLabel, occurredOn } = event;
  if (!sourceAccountLabel || !occurredOn)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The payment notice must name the account being paid and its payment or due date.",
    );
  const issuerRefusal = () =>
    createAppError(
      "MAIL_REQUEST_REFUSED",
      "The payment notice sender must uniquely identify its issuing Vendor.",
    );
  if (!issuers.length) throw issuerRefusal();
  const tx = repositoryQueries(db);
  const accounts = await tx
    .select({
      id: financialAccount.id,
      providerVendorId: financialAccount.providerVendorId,
      identity: financialAccount.identity,
      cardNumbers: financialAccount.cardNumbers,
      sourceAliases: financialAccount.sourceAliases,
    })
    .from(financialAccount)
    .where(notDeleted(financialAccount));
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
  if (
    issuers.length > 1 &&
    (resolved?.kind !== "matched" || otherMatches.length)
  )
    throw issuerRefusal();
  if (resolved?.kind !== "matched" || resolved.rule === "learned")
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The notice label and verified issuer must identify one account by an issuer-scoped alias or a unique active card ending consistent with any printed network.",
    );
  const { account } = resolved;
  if (account.id !== transaction.accountId)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The posted payment is on a different account from the notice's label.",
    );
  if (transaction.amount >= 0n)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A card payment received must be a negative inflow on the credit-card account.",
    );
  if (
    event.amount.currency !== "USD" ||
    -transaction.amount !== BigInt(event.amount.minor)
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The notice amount must equal the posted payment in USD to the cent.",
    );
  const lastDay = shiftPlainDate(occurredOn, 3);
  const candidates = await tx
    .select({ id: financialTransaction.id })
    .from(financialTransaction)
    .where(
      and(
        eq(financialTransaction.accountId, account.id),
        eq(financialTransaction.status, "posted"),
        eq(financialTransaction.kind, "credit_card_payment"),
        eq(financialTransaction.amount, transaction.amount),
        between(
          sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`,
          occurredOn,
          lastDay,
        ),
        notDeleted(financialTransaction),
      ),
    )
    .limit(2);
  if (candidates.length > 1)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "More than one posted payment matches the notice's account, amount and date window.",
    );
  if (candidates[0]?.id !== transaction.id)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The posted payment must be dated on the notice's payment or due date or within three days after it.",
    );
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
  const [funding, extraFunding] = await tx
    .select({
      shortcode: financialTransaction.shortcode,
      accountId: financialTransaction.accountId,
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
        transaction.ledgerTransferId
          ? and(
              eq(
                financialTransaction.ledgerTransferId,
                transaction.ledgerTransferId,
              ),
              ne(financialTransaction.id, transaction.id),
            )
          : and(
              isNull(financialTransaction.ledgerTransferId),
              ne(financialTransaction.accountId, account.id),
              eq(financialTransaction.kind, "credit_card_payment"),
              eq(financialTransaction.status, "posted"),
              eq(financialTransaction.amount, -transaction.amount),
              between(date, occurredOn, lastDay),
              fundingAccountAvailable,
            ),
      ),
    )
    .limit(2);
  if (!funding || extraFunding)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Exactly one posted funding debit must pair with the card payment.",
    );
  if (
    !funding.available ||
    funding.status !== "posted" ||
    (funding.kind !== "credit_card_payment" &&
      funding.kind !== "account_transfer") ||
    funding.accountId === account.id ||
    funding.amount !== -transaction.amount ||
    !funding.date ||
    funding.date < occurredOn ||
    funding.date > lastDay
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The paired funding leg must have the opposite amount on another account within the notice's date window.",
    );
  const [claimed] = await tx
    .select({ id: emailFinancialAssociationsRead.id })
    .from(emailFinancialAssociationsRead)
    .where(
      and(
        eq(emailFinancialAssociationsRead.transactionId, transaction.id),
        ne(emailFinancialAssociationsRead.emailId, emailId),
      ),
    )
    .limit(1);
  if (claimed)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Another payment notice already evidences this transaction.",
    );
  return {
    fundingTransactionShortcode: funding.shortcode,
    proof: {
      matchedAccountId: account.id,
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
