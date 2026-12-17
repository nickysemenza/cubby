import { z } from "zod";
import { emailLinkEvidenceKind, emailLinkProposer } from "./email-fields";
import { purchaseShortcode } from "./identifier-fields";

/** Canonical event/Purchase facts; account-owner and requested-scope gates are separate. */
export const emailPurchaseFact = z.object({
  // These are PostgreSQL UUID columns, including retained non-RFC values.
  purchaseId: z.guid(),
  purchaseShortcode,
  vendorId: z.guid(),
  eventId: z.guid().nullable(),
  decisionId: z.guid().nullable().optional(),
  kind: emailLinkEvidenceKind,
  changed: z.boolean(),
  proposedBy: emailLinkProposer.nullable(),
});
