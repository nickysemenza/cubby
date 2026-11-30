import type { FinancialMailEvent } from "@cubby/schemas/financial-mail-event";
import type { EmailId, VendorId } from "@cubby/schemas/identifiers";
import { and, between, eq, ne, sql } from "drizzle-orm";

import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
} from "~/server/db/retained-tables";
import { emailFinancialAssociationsRead } from "~/server/domains/email/repo/email-decision-sql";
import { matchStatementAccount } from "~/server/domains/financial-transaction/policy/statement-account";
import { createAppError } from "~/server/errors/app-error";

/** The household gate holds while we verify the notice and record its association. */
export async function exactPaymentNotice(
  db: Database,
  emailId: EmailId,
  issuer: { id: VendorId; shortcode: string } | null,
  event: FinancialMailEvent | undefined,
  transaction: typeof financialTransaction.$inferSelect,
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
  if (!issuer)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The payment notice sender must uniquely identify its issuing Vendor.",
    );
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
  const resolved = matchStatementAccount(
    {
      source: issuer.shortcode,
      issuerVendorId: issuer.id,
      descriptor: sourceAccountLabel,
      providerAccountId: null,
      date: occurredOn,
    },
    accounts,
  );
  if (resolved.kind !== "matched" || resolved.rule === "learned")
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The notice label and verified issuer must identify one account by an issuer-scoped alias or by card network and last four.",
    );
  const { account } = resolved;
  if (account.identity.kind !== "credit_card")
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The notice must identify the credit-card account receiving the payment.",
    );
  if (account.providerVendorId && account.providerVendorId !== issuer.id)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The matched account belongs to a different issuer from the notice sender.",
    );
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
  if (transaction.ledgerTransferId) {
    const legs = await tx
      .select({
        accountId: financialTransaction.accountId,
        amount: financialTransaction.amount,
        transactionDate: financialTransaction.transactionDate,
        postedDate: financialTransaction.postedDate,
      })
      .from(financialTransaction)
      .where(
        and(
          eq(
            financialTransaction.ledgerTransferId,
            transaction.ledgerTransferId,
          ),
          ne(financialTransaction.id, transaction.id),
          notDeleted(financialTransaction),
        ),
      );
    if (
      legs.some((leg) => {
        const day = leg.transactionDate ?? leg.postedDate;
        return (
          leg.accountId === account.id ||
          leg.amount !== -transaction.amount ||
          !day ||
          day < occurredOn ||
          day > lastDay
        );
      })
    )
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "The paired funding leg must have the opposite amount on another account within the notice's date window.",
      );
  }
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
  };
}
