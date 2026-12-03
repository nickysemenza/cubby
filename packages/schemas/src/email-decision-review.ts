import { z } from "zod";

import {
  emailShortcode,
  entityIdSchema,
  purchaseShortcode,
} from "./identifiers";
import {
  SUGGESTION_RECORD_IDS_MAX,
  suggestionRecordRef,
} from "./suggestion-list";
import { automaticDecisionListInput } from "./automatic-decision";
import {
  feedbackVerdict,
  mailImportOutcome,
  suggestionReviewInput,
  suggestionReviewOut,
} from "./suggestion";

/** Durable Email evidence kinds. The values also identify historical reviews. */
export const emailEvidenceKind = z.enum([
  "email_relevance",
  "email_link",
  "mail_import_outcome",
]);
export type EmailEvidenceKind = z.infer<typeof emailEvidenceKind>;
export const emailEvidenceSubjects = {
  email_relevance: z.object({
    kind: z.literal("email_relevance"),
    entity: z.literal("email"),
    recordId: z.guid(),
    checksum: z.string().nullable(),
    observationId: z.guid().nullable(),
  }),
  mail_import_outcome: z.object({
    kind: z.literal("mail_import_outcome"),
    entity: z.literal("email"),
    recordId: z.guid(),
    checksum: z.string(),
    runId: entityIdSchema("run"),
  }),
  email_link: z.object({
    kind: z.literal("email_link"),
    entity: z.literal("email"),
    recordId: z.guid().nullable(),
    originalId: z.guid(),
    eventId: z.guid(),
    purchaseId: z.guid(),
    checksum: z.string(),
  }),
};
export const emailEvidenceJudgments = {
  email_relevance: z.object({
    classification: z.enum(["related", "unrelated", "uncertain"]),
    stage: z.string().nullable(),
  }),
  mail_import_outcome: mailImportOutcome,
  email_link: z.object({ decision: z.enum(["linked", "dismissed"]) }),
};

export const emailDecisionsInput = automaticDecisionListInput
  .omit({ family: true })
  .extend({
    kind: emailEvidenceKind.optional(),
    recordIds: z
      .array(z.union([emailShortcode, purchaseShortcode]))
      .max(SUGGESTION_RECORD_IDS_MAX)
      .optional(),
  });
export const emailDecisionsOut = z.object({
  items: z.array(
    z.object({
      kind: emailEvidenceKind,
      id: z.guid(),
      records: z.array(suggestionRecordRef),
      judgment: z.json(),
      checksum: z.string().nullable(),
      fingerprint: z.string().nullable(),
      createdAt: z.iso.datetime(),
      applicationVerified: z.boolean(),
      verdict: feedbackVerdict.nullable(),
      reviewedAt: z.iso.datetime().nullable(),
    }),
  ),
  totalCount: z.number().int().nonnegative(),
  nextOffset: z.number().int().nullable(),
});

export const reviewEmailEvidenceInput = suggestionReviewInput
  .omit({
    suggestionId: true,
    application: true,
    suppression: true,
    intent: true,
  })
  .extend({
    kind: emailEvidenceKind,
    id: z.guid(),
    checksum: z.string().nullable(),
    intent: z.enum(["history", "apply"]).default("history"),
  });
export const reviewEmailEvidenceOut = suggestionReviewOut
  .omit({ suggestionId: true, applicationResult: true })
  .extend({ id: z.guid() });
