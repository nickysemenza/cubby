import {
  mailImportGapCategory,
  mailImportQuestion,
  mailImportWaitingOn,
} from "./email-fields";
import {
  suggestionChildHandle,
  suggestionSuppression,
} from "./suggestion-reference";
export {
  suggestionChildHandle,
  suggestionSuppression,
} from "./suggestion-reference";
import {
  shipmentShortcode,
  entityIdSchema,
  anyShortcodeSchema,
  nonEmptyTuple,
} from "./identifiers";
import { shortcodeEntities } from "./generated/entity-roster.gen";

import { z } from "zod";
import { entityGraphRootSchema } from "./entity-graph";

/** Unknown historical values stay nullable; corrections explicitly distinguish absent from JSON null. */
export const suggestionCorrection = z.discriminatedUnion("present", [
  z.object({ present: z.literal(false) }),
  z.object({ present: z.literal(true), value: z.json() }),
]);
export const suggestionFamily = z.enum([
  "field",
  "recommendation",

  "transfer_pair",
]);
export const feedbackVerdict = z.enum([
  "correct",
  "wrong",
  "uncertain",
  "dismissed",
  "ungraded",
]);

/** Frozen result of the real writer; totals remain SUM(Expense.cost). */
export const mailImportOutcome = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("imported"),
    lines: z.array(
      z.object({ name: z.string().nullable(), cost: z.number().nullable() }),
    ),
    total: z.number().nullable(),
  }),
  z.object({
    kind: z.literal("linked"),
    event: z.string(),
    shipmentId: shipmentShortcode.optional(),
    purchases: z.array(
      z.object({
        orderId: z.string().nullable(),
        vendor: z.string().nullable(),
      }),
    ),
  }),
  z.object({ kind: z.literal("unrelated"), reason: z.string().min(1) }),
  z.object({
    kind: z.literal("unresolved"),
    reason: z.string().min(1),
    // Existing stored outcomes predate categorized gaps; retain their meaning.
    category: mailImportGapCategory.default("unknown"),
    /** The source a `source_held` gap waits on; its settlement re-admits this Email. */
    waitingOn: mailImportWaitingOn.nullable().default(null),
    /** Typed member questions survive retries without relying on free-text reasons. */
    question: mailImportQuestion.optional(),
  }),
]);
export const suggestionProducer = z.object({
  kind: z.enum(["model", "rule", "agent"]),
  model: z.string().nullable(),
  revision: z.string().nullable(),
  runId: entityIdSchema("run").nullable(),
  evaluationId: z.uuid().nullable(),
});
/**
 * `system` records capture receipts only; it never grades or suppresses.
 * `evaluation` and `unknown` survive only on retained historical decisions.
 */
export const feedbackAuthority = z.enum([
  "member",
  "evaluation",
  "automatic",
  "unknown",
  "system",
]);
const reviewIntent = z.enum(["history", "draft", "apply"]);
const feedbackEvent = z.object({
  suggestionId: suggestionChildHandle,
  operationId: z.string().min(1),
  verdict: feedbackVerdict,
  correction: suggestionCorrection.default({ present: false }),
  reason: z.string().nullable().default(null),
  evidence: z.json().nullable().default(null),
  intent: reviewIntent.default("history"),
  authority: feedbackAuthority,
  actorUserId: z.string().nullable(),
  suppression: suggestionSuppression.nullable().default(null),
  receipt: z.json().nullable().default(null),
  metadata: z.json().nullable().default(null),
});

export const suggestionReviewInput = feedbackEvent
  .omit({
    suggestionId: true,
    authority: true,
    actorUserId: true,
    receipt: true,
    metadata: true,
  })
  .extend({
    operationId: z
      .string()
      .min(1)
      // A refine, not a lookahead `.regex`: Codex's MCP validator has no
      // lookaround, so a published lookahead pattern rejects every id.
      .refine(
        (id) =>
          !/^(?:command-application|receipt|application|merge|email-accuracy|automatic|projection|correction):/.test(
            id,
          ) &&
          !/^(?:decision|resolution|saved-application|saved-correction|legacy-projection|legacy-resolution)$/.test(
            id,
          ),
        "Operation ID uses a reserved internal receipt namespace",
      ),
    suggestionId: suggestionChildHandle,
    /** The listed `fingerprint`: the version reviewed. Required with intent `apply`. */
    expectedFingerprint: z.string().min(1).optional(),
    application: z
      .discriminatedUnion("kind", [
        z.object({
          kind: z.literal("saved_field"),
          recordId: anyShortcodeSchema(nonEmptyTuple(shortcodeEntities)),
        }),

        z.object({ kind: z.literal("transfer_pair") }),
      ])
      .optional(),
  });
export const suggestionReviewOut = z.object({
  suggestionId: suggestionChildHandle,
  feedbackId: suggestionChildHandle,
  status: z.string(),
  applied: z.boolean(),
  applicationResult: z
    .object({
      source: entityGraphRootSchema,
      destination: entityGraphRootSchema,
    })
    .optional(),
});
export const suggestionReviewBatchInput = z.object({
  items: z.array(suggestionReviewInput).min(1).max(100),
});
export const suggestionReviewBatchOut = z.array(
  z.union([
    suggestionReviewOut.extend({ ok: z.literal(true) }),
    z.object({
      suggestionId: suggestionChildHandle.nullable(),
      ok: z.literal(false),
      error: z.string(),
    }),
  ]),
);
export type SuggestionFamily = z.infer<typeof suggestionFamily>;
export type SuggestionProducer = z.infer<typeof suggestionProducer>;
export type SuggestionCorrection = z.infer<typeof suggestionCorrection>;

export type SuggestionReviewOut = z.infer<typeof suggestionReviewOut>;
export type SuggestionReviewBatchOut = z.infer<typeof suggestionReviewBatchOut>;
