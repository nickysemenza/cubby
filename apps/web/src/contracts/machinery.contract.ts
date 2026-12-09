import { backgroundWork } from "@cubby/schemas/background-work";
import { needsYouListResponseSchema } from "@cubby/schemas/needs-you";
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
      cache: { tags: [] },
    }),
    scheduledJobs: query({
      description:
        "Read every scheduled and recurring household job: its cadence, quiet-hours gate, last start, finish, duration and outcome from its Run, and its next Pacific start.",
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
      exposure: "capability",
      description:
        "Open Needs you questions: account mappings, duplicate or conflicting record pairs, and purchaser choices. Without clusterKey, read one representative question per cluster, oldest first, with exact per-cluster counts. With clusterKey, page that cluster's questions. Duplicate or conflict questions carry both compared records. Answer with decide using a question id and one of its action ids.",
      input: z.strictObject({
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().nonnegative().optional(),
        clusterKey: z.string().min(1).optional(),
        summary: z.literal(true).optional(),
      }),
      output: needsYouListResponseSchema,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    decide: mutation({
      description:
        "Answer one open Needs you question with one of its offered action ids. Records the member decision and an AuditLog entry, then closes the question.",
      input: z.strictObject({
        questionId: z.uuid(),
        actionId: z.string().min(1),
      }),
      output: z.object({
        questionId: z.uuid(),
        actionId: z.string(),
        notice: z.string().optional(),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
    decideCluster: mutation({
      description:
        "Answer explicitly selected open questions in one Needs you cluster with the same action id. Duplicate or conflict questions are skipped and stay per-pair.",
      input: z.strictObject({
        clusterKey: z.string().min(1),
        actionId: z.string().min(1),
        questionIds: z.array(z.uuid()).min(1).max(50),
      }),
      output: z.object({
        applied: z.number().int().nonnegative(),
        skipped: z.number().int().nonnegative(),
        remaining: z.number().int().nonnegative(),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
  },
  { exposure: "capability" },
);
