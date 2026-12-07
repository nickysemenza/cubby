import type { ActorContext } from "@cubby/schemas/context";
import type { paymentNoticeMatch } from "@cubby/schemas/mailbox-research";
import type { z } from "zod";

import type { Database } from "~/server/db/database";
import type { EmailFinancialAssociationRow } from "~/server/domains/email/repo/email-decision-sql";
import { decide } from "~/server/kernel/api";
import { recordSubject } from "~/server/kernel/declare";

export async function decideEmailFinancialAssociation(
  db: Database,
  actor: ActorContext,
  input: Pick<
    EmailFinancialAssociationRow,
    "emailId" | "evidenceChecksum" | "transactionId" | "sourceAccountLabel"
  > &
    (
      | Pick<EmailFinancialAssociationRow, "reviewedAccountId" | "reviewReason">
      | {
          matchedAccountId: EmailFinancialAssociationRow["reviewedAccountId"];
          fundingTransactionId?: string;
          issuerVendorId?: string | null;
          accountAliasKey?: string | null;
          proposedBy: "agent";
          authority: "automatic";
          match: z.infer<typeof paymentNoticeMatch>;
        }
    ),
) {
  await decide(db, actor, [
    {
      channel: "assignment",
      kind: "set",
      subject: recordSubject("email", input.emailId),
      field: `financial:${input.evidenceChecksum}:${input.transactionId}`,
      value: input,
      scopes: [{ kind: "emailState", key: input.emailId }],
    },
  ]);
}
