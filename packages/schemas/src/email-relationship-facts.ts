import { z } from "zod";
import {
  emailLinkEvidenceKind,
  emailLinkProposer,
  emailLinkState,
  emailPurchaseLink,
  emailImportOutcomeDetail,
} from "./email-fields";
import { purchaseShortcode } from "./identifier-fields";

/** Canonical event/Purchase facts; account-owner and requested-scope gates are separate. */
export const emailPurchaseFact = z.object({
  purchaseId: z.uuid(),
  purchaseShortcode,
  vendorId: z.uuid(),
  eventId: z.uuid().nullable(),
  // Retained Decisions can have PostgreSQL UUIDs outside the RFC version/variant ranges.
  decisionId: z.guid().nullable().optional(),
  kind: emailLinkEvidenceKind,
  changed: z.boolean(),
  proposedBy: emailLinkProposer.nullable(),
});
const emailRelationshipEvidence = emailPurchaseFact
  .pick({ kind: true, changed: true, proposedBy: true })
  .extend({ purchaseId: purchaseShortcode });
export const emailRelationshipResult = z.object({
  outcome: emailImportOutcomeDetail.nullable().default(null),
  linked: z.boolean(),
  facts: z.array(emailPurchaseFact),
  evidence: z.array(emailRelationshipEvidence),
  linkState: emailLinkState,
  purchaseLinks: z.array(emailPurchaseLink),
});
