import { backgroundWork } from "@cubby/schemas/background-work";
import {
  needsYouDomainSchema,
  needsYouListResponseSchema,
  needsYouUrgencySchema,
} from "@cubby/schemas/needs-you";
import { healthDigest } from "@cubby/schemas/observability";
import { scheduledJobs } from "@cubby/schemas/scheduled-jobs";
import { z } from "zod";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import { defineContract, mutation, query } from "~/contracts/define";

/** Every root a Needs you answer can change. */
const DECISION_INVALIDATES = [
  "product",
  "expense",
  "purchase",
  "vendor",
  "email",
  "financialAccount",
  "financialTransaction",
  "sourceTransactionRecord",
  "ledgerTransfer",
  "runOnly",
  "problems",
] as const;

export const machineryContract = defineContract(
  "machinery",
  {
    healthDigest: query({
      exposure: "capability",
      readPolicy: "strong",
      input: z.strictObject({}),
      output: healthDigest,
      description:
        "Read the compact household pulse and active or stalled run counts. During quiet hours this serves the retained snapshot.",
    }),
    backgroundWork: query({
      exposure: "capability",
      description:
        "Read counts of authorized Background Work by state and wait reason. Pass a returned group’s id as groupKey to page through its items. Eligibility uses Pacific time. Pass an itemId from a group or item to read its producer, current wait and linked record or Run. Partial reads omit the count and identify the requested group when present.",
      input: z.strictObject({
        groupKey: z
          .string()
          .regex(/^[0-9a-f]{32}$/)
          .optional(),
        itemId: z
          .string()
          .regex(/^[0-9a-f]{32}$/)
          .optional(),
        limit: z.number().int().min(1).max(100).default(50),
        cursor: z.string().max(256).optional(),
      }),
      output: backgroundWork,
      cache: { tags: [["machinery"], ["run"], ["workQueue"]] },
    }),
    scheduledJobs: query({
      description:
        "Read scheduled and recurring household jobs, their last observed outcomes, quiet-hours gates, and estimated Pacific cadence slots.",
      input: z.strictObject({}),
      output: scheduledJobs,
      cache: { tags: [], profile: "live-status" },
    }),
    runNow: mutation({
      exposure: "capability",
      description:
        "Promote one visible, ready routine work item and wake the background runner.",
      input: z.strictObject({ itemId: z.string().regex(/^[0-9a-f]{32}$/) }),
      output: z.object({ started: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    runScheduledJobNow: mutation({
      description:
        "Start one live scheduled job now, skipping its daily stagger and quiet hours. Refuses an unknown job or one already running.",
      input: z.strictObject({ jobKey: z.string().min(1) }),
      output: z.object({
        started: z.boolean(),
        reason: z
          .enum(["enqueued", "already_running", "unknown_job"])
          .optional(),
      }),
      invalidates: ["runOnly"],
    }),
    needsYou: query({
      native: true,
      exposure: "capability",
      description:
        "Open Needs you questions, shared or the signed-in member's own (shared only without a linked member), in two bands: urgency alert (real-world anomalies that drive badges, acknowledged with acknowledge_alert) and missing_fact (one fact automation could not find, named in missingFact, quiet). Kinds: account mappings, duplicate or conflicting records, purchaser choices, triage decisions (how to classify a held statement row), and world anomalies. Pass questionId for one open, visible question. Without clusterKey, read one representative question per cluster, alert clusters first then oldest first, with exact per-cluster counts; alertCount and missingFactCount count every open question in both bands. Pass urgency to read one band. Pass domain to read only questions whose primary record belongs to it; it narrows every count, group and page, with or without clusterKey. With clusterKey, page that cluster's questions. A duplicate or conflict card is one per record: a single compared record is secondaryRef, several are candidateRefs. aiSuggestion names a recommended action id with confidence and rationale. Answer with decide using a question id and one of its action ids.",
      input: z.strictObject({
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().nonnegative().optional(),
        questionId: z.uuid().optional(),
        clusterKey: z.string().min(1).optional(),
        urgency: needsYouUrgencySchema.optional(),
        domain: needsYouDomainSchema.optional(),
        summary: z.literal(true).optional(),
      }),
      output: needsYouListResponseSchema,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    decide: mutation({
      native: true,
      description:
        "Answer one open Needs you question, shared or the member's own, with one of its offered action ids. A question with parts takes one id for each part in actionIds, and saves all of them or none. Records the member decision and an AuditLog entry, then closes the question. Other questions in its cluster are not answered.",
      input: z.strictObject({
        questionId: z.uuid(),
        actionId: z.string().min(1),
        actionIds: z
          .array(z.string().min(1))
          .min(1)
          .max(50)
          .optional()
          .describe("One action id for each answered part of the question."),
      }),
      output: z.object({
        questionId: z.uuid(),
        actionId: z.string(),
        notice: z.string().optional(),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
    decideCluster: mutation({
      native: true,
      description:
        "Answer the selected questionIds of one Needs you cluster with the same action id. Each must be open, visible to the member, in the cluster (and in domain, when given) and offer that exact action id; the rest are left unchanged and counted in skipped. Refuses when none qualifies. remaining counts the open questions left in the cluster in the same scope. Duplicate or conflict cards accept only a uniform keep-distinct or dismiss; merges stay per card. With saveAsStandingRule, a classification answer also saves the matching active standing rule (RUL-…) in the same transaction, optionally named by ruleLabel.",
      input: z.strictObject({
        clusterKey: z.string().min(1),
        actionId: z.string().min(1),
        questionIds: z.array(z.uuid()).min(1).max(100),
        domain: needsYouDomainSchema.optional(),
        saveAsStandingRule: z.boolean().optional(),
        ruleLabel: z.string().min(1).max(200).optional(),
      }),
      output: z.object({
        applied: z.number().int().nonnegative(),
        skipped: z.number().int().nonnegative(),
        remaining: z.number().int().nonnegative(),
        ruleShortcode: z.string().nullable(),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
  },
  { exposure: "capability" },
);
