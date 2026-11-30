import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import type { FinancialMailEvent } from "@cubby/schemas/financial-mail-event";
import type { EmailId, FinancialAccountId } from "@cubby/schemas/identifiers";
import type { paymentNoticeMatch } from "@cubby/schemas/mailbox-research";
import { and, between, eq, inArray, ne, sql } from "drizzle-orm";
import type { z } from "zod";

import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
} from "~/server/db/retained-tables";
import { emailFinancialAssociationsRead } from "~/server/domains/email/repo/email-decision-sql";
import {
  canonicalDescriptor,
  descriptorLast4,
  networkFromDescriptor,
} from "~/server/domains/financial-transaction/policy/statement-account";
import { createAppError } from "~/server/errors/app-error";

/** The household gate holds while we verify the notice and record its association. */
export async function exactPaymentNotice(
  db: Database,
  emailId: EmailId,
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
  if (
    event.amount.currency !== "USD" ||
    (transaction.amount < 0n ? -transaction.amount : transaction.amount) !==
      BigInt(event.amount.minor)
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The notice amount must equal the posted payment in USD to the cent.",
    );
  const { sourceAccountLabel, occurredOn } = event;
  if (!sourceAccountLabel || !occurredOn)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The payment notice must name the account being paid and its payment or due date.",
    );
  const tx = repositoryQueries(db);
  const accounts = await tx
    .select({
      id: financialAccount.id,
      name: financialAccount.name,
      identity: financialAccount.identity,
      cardNumbers: financialAccount.cardNumbers,
      sourceAliases: financialAccount.sourceAliases,
    })
    .from(financialAccount)
    .where(notDeleted(financialAccount));
  const label = canonicalDescriptor(sourceAccountLabel);
  const digits = descriptorLast4(label);
  const network = networkFromDescriptor(label);
  const resolved = accounts.flatMap<{
    id: FinancialAccountId;
    rule: z.infer<typeof paymentNoticeMatch>["accountRule"];
  }>((account) => {
    if (
      network &&
      account.identity.kind === "credit_card" &&
      account.identity.network &&
      account.identity.network !== network
    )
      return [];
    if (
      account.sourceAliases.some(
        (alias) => canonicalDescriptor(alias.alias) === label,
      )
    )
      return [{ id: account.id, rule: "account_alias" }];
    if (canonicalDescriptor(account.name) === label)
      return [{ id: account.id, rule: "account_name" }];
    if (
      digits &&
      cardLastFoursOn(account.cardNumbers, occurredOn).includes(digits)
    )
      return [{ id: account.id, rule: "card_last_four" }];
    return [];
  });
  const [account] = resolved;
  if (!account || resolved.length !== 1)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The notice's account label must resolve to exactly one live account.",
    );
  if (account.id !== transaction.accountId)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The posted payment is on a different account from the notice's label.",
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
        inArray(financialTransaction.amount, [
          transaction.amount,
          -transaction.amount,
        ]),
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
      accountRule: account.rule,
    },
  };
}
