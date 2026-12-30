import { parseShortcodeFor, type EmailId } from "@cubby/schemas/identifiers";
import {
  paymentNoticeMatch,
  type mailFinancialAssociation,
} from "@cubby/schemas/mailbox-research";
import { desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";

import { emailFinancialAssociationsReadForEmail } from "~/domains/email/server/repo/email-decision-sql";
import { type Database } from "~/server/db/database";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
} from "~/server/db/retained-tables";

/** Reviewed evidence survives soft-deleted targets; it is not current settlement. */
export async function readEmailFinancialAssociations(
  db: Database | DrizzleTransaction,
  emailId: EmailId,
): Promise<z.infer<typeof mailFinancialAssociation>[]> {
  const associations = emailFinancialAssociationsReadForEmail(
    sql`${emailId}::uuid`,
  );
  const currentAccount = alias(
    financialAccount,
    "currentEmailFinancialAccount",
  );
  // includes-deleted: immutable reviewed history retains both target identities.
  const rows = await unwrapDb(db)
    .select({
      evidence: {
        match: associations.match,
        sourceAccountLabel: associations.sourceAccountLabel,
        evidenceChecksum: associations.evidenceChecksum,
        createdAt: associations.createdAt,
        reviewReason: associations.reviewReason,
      },
      transaction: {
        shortcode: financialTransaction.shortcode,
        deletedAt: financialTransaction.deletedAt,
        accountId: financialTransaction.accountId,
      },
      reviewedAccount: {
        id: financialAccount.id,
        shortcode: financialAccount.shortcode,
        deletedAt: financialAccount.deletedAt,
      },
      currentAccount: {
        shortcode: currentAccount.shortcode,
        deletedAt: currentAccount.deletedAt,
      },
    })
    .from(associations)
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, associations.transactionId),
    )
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, associations.accountId),
    )
    .innerJoin(
      currentAccount,
      eq(currentAccount.id, financialTransaction.accountId),
    )
    .orderBy(desc(associations.createdAt), associations.id);
  return rows.map(
    ({
      evidence,
      transaction,
      reviewedAccount: account,
      currentAccount: current,
    }) => {
      const shared = {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          transaction.shortcode,
        ),
        currentAccountId:
          transaction.deletedAt || current.deletedAt
            ? null
            : parseShortcodeFor("financialAccount", current.shortcode),
        sourceAccountLabel: evidence.sourceAccountLabel,
        evidenceChecksum: evidence.evidenceChecksum,
        transactionDeleted: transaction.deletedAt !== null,
        accountChanged: transaction.accountId !== account.id,
      };
      const accountId = parseShortcodeFor(
        "financialAccount",
        account.shortcode,
      );
      const at = evidence.createdAt.toISOString();
      if (evidence.match != null)
        return {
          ...shared,
          proposedBy: "agent",
          authority: "automatic",
          matchedAccountId: accountId,
          matchedAccountDeleted: account.deletedAt !== null,
          matchedAt: at,
          match: paymentNoticeMatch.parse(evidence.match),
        };
      if (evidence.reviewReason === null)
        throw new Error("Reviewed email association is missing its reason");
      return {
        ...shared,
        reviewedAccountId: accountId,
        reviewReason: evidence.reviewReason,
        reviewedAt: at,
        reviewedAccountDeleted: account.deletedAt !== null,
      };
    },
  );
}
