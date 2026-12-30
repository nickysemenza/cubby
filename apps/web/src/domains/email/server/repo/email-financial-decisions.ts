import type { ActorContext } from "@cubby/schemas/context";
import type { FinancialAccountId } from "@cubby/schemas/identifiers";
import type { paymentNoticeMatch } from "@cubby/schemas/mailbox-research";
import type { z } from "zod";

import type { EmailFinancialAssociationRow } from "~/domains/email/server/repo/email-decision-sql";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decision } from "~/server/db/tables/field-provenance";

export async function decideEmailFinancialAssociation(
  db: Database,
  actor: ActorContext,
  input: Pick<
    EmailFinancialAssociationRow,
    "emailId" | "evidenceChecksum" | "transactionId" | "sourceAccountLabel"
  > &
    (
      | { reviewedAccountId: FinancialAccountId; reviewReason: string }
      | {
          matchedAccountId: FinancialAccountId;
          fundingTransactionId?: string;
          issuerVendorId?: string | null;
          accountAliasKey?: string | null;
          proposedBy: "agent";
          authority: "automatic";
          match: z.infer<typeof paymentNoticeMatch>;
        }
    ),
) {
  const field = `financial:${input.evidenceChecksum}:${input.transactionId}`;
  await repositoryQueries(db)
    .insert(decision)
    .values({
      channel: "assignment",
      kind: "set",
      subject: `email:${input.emailId}`,
      slot: field,
      field,
      value: input,
      ...decisionActor(actor),
    });
}
