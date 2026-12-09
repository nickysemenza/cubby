import type { ActorContext } from "@cubby/schemas/context";
import type { paymentNoticeMatch } from "@cubby/schemas/mailbox-research";
import type { z } from "zod";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decision } from "~/server/db/tables/field-provenance";
import type { EmailFinancialAssociationRow } from "~/server/domains/email/repo/email-decision-sql";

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
  const field = `financial:${input.evidenceChecksum}:${input.transactionId}`;
  const actorKind =
    actor.channel === "system"
      ? ("system" as const)
      : actor.agentId
        ? ("agent" as const)
        : ("member" as const);
  await repositoryQueries(db)
    .insert(decision)
    .values({
      channel: "assignment",
      kind: "set",
      subject: `email:${input.emailId}`,
      slot: field,
      field,
      value: input,
      other: null,
      actorKind,
      actorId: actor.agentId ?? actor.userId,
    });
}
