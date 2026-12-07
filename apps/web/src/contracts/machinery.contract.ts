import { entitySchema } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import { anyShortcodeSchema } from "@cubby/schemas/identifiers";
import { runShortcode } from "@cubby/schemas/identifiers";
import {
  backgroundWork,
  drainProgress,
} from "@cubby/schemas/kernel/background-work";
import { machinery } from "@cubby/schemas/kernel/machinery";
import { schedulerStatus } from "@cubby/schemas/kernel/scheduler-status";
import {
  decisionChannel,
  decisionKind,
  kernelGap,
} from "@cubby/schemas/kernel/stage";
import {
  needsYouGroup,
  needsYouPage,
  recordGapsPage,
  runWork,
} from "@cubby/schemas/kernel/work";
import { workFlow } from "@cubby/schemas/kernel/work-flow";
import { healthDigest } from "@cubby/schemas/observability";
import { PASS_KEY_MAX_LENGTH } from "@cubby/schemas/queue-messages";
import { scheduledJobs } from "@cubby/schemas/scheduled-jobs";
import { workCauseKey, workCauseOrder } from "@cubby/schemas/work-queue";
import { z } from "zod";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import { defineContract, mutation, query } from "~/contracts/define";

const shortcodeEntity = z.enum(shortcodeEntities);

const machineryRecord = z.strictObject({
  entity: entitySchema,
  /** The record's public shortcode. */
  id: anyShortcodeSchema(shortcodeEntities),
});

const machineryDecision = z.strictObject({
  channel: decisionChannel,
  kind: decisionKind,
  /** A gap action's subject; omitted for a decision on this record. */
  subject: z.string().min(1).optional(),
  /** assignment and veto: the field; identity: the other subject. */
  field: z.string().min(1).nullable().optional(),
  value: z.json().optional(),
});

/** Every root a decision or an approval can change: the scopes it dirties reconcile any record. */
const DECISION_INVALIDATES = [
  "product",
  "expense",
  "purchase",
  "vendor",
  "email",
  "image",
  "task",
  "project",
  "inventory",
  "location",
  "meal",
  "planting",
  "gardenEntry",
  "productCategory",
  "spendingCategory",
  "cookbook",
  "financialAccount",
  "financialTransaction",
  "sourceTransactionRecord",
  "suggestions",
  "ledgerTransfer",
  "shipment",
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
        "Read counts of authorized Background Work by state and wait reason. Pass a returned group’s id as groupKey to page through its items. Eligibility uses Pacific time. Pass an itemId from a group or item to read its producer, current wait and linked record or Run. Follow the record’s machinery for its evidence and decisions. Partial reads omit the count and identify the requested group when present.",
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
    workFlow: query({
      description:
        "Read retained household work counts by cause for up to seven Pacific days and their routine hours. Gap counts cover still-open dated gaps. Ask and Pass counts use retained creation and completion timestamps. Missing resolution history is null.",
      input: z.strictObject({
        days: z.number().int().min(1).max(7).default(7),
      }),
      output: workFlow,
      cache: { tags: [], profile: "live-status" },
    }),
    scheduledJobs: query({
      description:
        "Read every scheduled and recurring household job: its cadence, quiet-hours gate, last start, finish, duration and outcome from its Pass or Run, and its next Pacific start. Event-driven Durable Objects report no next start.",
      input: z.strictObject({}),
      output: scheduledJobs,
      cache: { tags: [], profile: "live-status" },
    }),
    schedulerStatus: query({
      description:
        "Read the live fair-share queue scheduler state: write-gate lane load, ScopeDirty queues, Ask queues and WDRR batch previews, Durable Object pass slots, and recent pass runs.",
      input: z.strictObject({}),
      output: schedulerStatus,
      cache: { tags: [], profile: "live-status" },
    }),
    promotePass: mutation({
      description:
        "Promote a scheduled Durable Object pass to immediate priority and wake the scheduler.",
      input: z.strictObject({
        name: z.string().min(1).max(160),
        key: z.string().min(1).max(PASS_KEY_MAX_LENGTH),
      }),
      output: z.object({ promoted: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    retryPass: mutation({
      description: "Retry a waiting or failed Durable Object pass immediately.",
      input: z.strictObject({
        name: z.string().min(1).max(160),
        key: z.string().min(1).max(PASS_KEY_MAX_LENGTH),
      }),
      output: z.object({ retried: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    drainNow: mutation({
      description:
        "Start or join a household background drain at any hour. Uses current stops, approvals, and provider limits. Read background_work for progress.",
      input: z.strictObject({}),
      output: z.object({ id: drainProgress.shape.id, existing: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    runNow: mutation({
      exposure: "capability",
      description:
        "Promote one visible, ready routine work item and wake the background runner.",
      input: z.strictObject({ itemId: z.string().regex(/^[0-9a-f]{32}$/) }),
      output: z.object({ started: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    needsYou: query({
      exposure: "capability",
      description:
        "Member questions, one row per cluster, oldest first. With cluster, read its records and offered actions. With summary, page cause groups with full totals and a default of five. With actor: agent, read agent-supplied kernel gaps and member-visible Email import research.",
      input: z.strictObject({
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().nonnegative().optional(),
        cluster: z.string().min(1).optional(),
        actor: z.enum(["you", "agent", "evidence"]).optional(),
        group: needsYouGroup.optional(),
        summary: z.literal(true).optional(),
      }),
      output: needsYouPage,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    gaps: query({
      exposure: "capability",
      description:
        "Member-session work and Evidence waits by cause. Omit cause for counts by source or reconciler, gap kind and work class. Follow nextCursor for more causes. A cause can return a null count and its own partialReason. totalCount, when present, sums overlapping cause counts. Pass a returned cause key to page that cause, in valuable or oldest order, using nextCursor. Research rows name failed checks and outstanding field Asks. Partial reads omit totals. Use needs_you for Member holds.",
      input: z.strictObject({
        entity: z.array(shortcodeEntity).min(1).optional(),
        workClass: z
          .enum(["agent_work", "evidence_wait"])
          .default("agent_work"),
        cause: workCauseKey.optional(),
        order: workCauseOrder.default("valuable"),
        limit: z.number().int().min(1).max(100).default(25),
        cursor: z.string().max(2048).optional(),
      }),
      output: recordGapsPage,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    runWork: query({
      exposure: "capability",
      description: "Scopes, asks and passes carrying this Run.",
      input: z.strictObject({ runId: runShortcode }),
      output: runWork,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    read: query({
      description:
        "A record's machinery: its stage, every gap with its actions, every input in the order its reconciler used it, and drift when present. Null when the record's entity has no machinery capability. With `field`, the field scope of the same read.",
      input: machineryRecord.extend({
        field: z.string().min(1).optional(),
      }),
      output: z.object({
        machinery: machinery.nullable(),
        absorbed: z
          .object({ requested: z.string(), survivor: z.string() })
          .nullable(),
      }),
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    decide: mutation({
      description:
        "Record decisions a record's machinery offers: same, distinct, reject, an assignment, a veto, or a release. Each decision must be one of the record's gap actions or a field decision on the record itself. Retrying an unknown call requires a member and may charge again.",
      input: machineryRecord.extend({
        decisions: z.array(machineryDecision).min(1).max(20),
        basis: kernelGap
          .pick({ input: true, since: true, actions: true })
          .optional(),
      }),
      output: z.object({
        decisions: z.array(z.object({ id: z.string(), subject: z.string() })),
        notice: z.string().optional(),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
    decideCluster: mutation({
      description:
        "Answer explicitly selected records in a Needs you cluster using each displayed question and its current offered action. Drift approvals stay per-record.",
      input: z.strictObject({
        cluster: z.string().min(1),
        action: z.strictObject({
          channel: decisionChannel,
          kind: decisionKind,
          field: z.string().min(1).nullable(),
          label: z.string().min(1),
        }),
        selected: z
          .array(
            machineryRecord.extend({
              basis: kernelGap.pick({
                input: true,
                since: true,
                actions: true,
              }),
            }),
          )
          .min(1)
          .max(50),
      }),
      output: z.object({
        applied: z.number().int().nonnegative(),
        stale: z.number().int().nonnegative(),
        busy: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
        skipped: z.number().int().nonnegative(),
        remaining: z.number().int().nonnegative(),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
    previewDrift: query({
      description:
        "Show the exact proposed writes, input snapshot and Ask cost for one record or every visible proposal of the same change shape. Show the entire result before asking the member to approve its token.",
      input: machineryRecord.extend({
        proposalHash: z.string().min(1),
        scope: z.enum(["item", "class"]),
      }),
      output: z.object({
        token: z.string().nullable(),
        proposals: z.array(
          z.object({
            key: z.string(),
            record: z.string(),
            difference: z.json(),
            askCount: z.number().int().nonnegative(),
            estimatedCostMicros: z.number().nullable(),
          }),
        ),
      }),
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    approveDrift: mutation({
      description:
        "Accept or keep recorded values for the exact records in a member-reviewed previewDrift token, applying a bounded batch per call. When remaining > 0, pass nextToken back to continue the same review without reopening a preview. Changed inputs or effects skip that record. Newly matching records require a new preview.",
      input: z.strictObject({
        token: z.string().min(1),
        keepRecorded: z.boolean().optional(),
        /** Maximum proposals to process in this call; defaults to a bounded batch to avoid request timeouts. */
        batchSize: z.number().int().min(1).max(100).optional(),
      }),
      output: z.object({
        applied: z.number().int().nonnegative(),
        kept: z.number().int().nonnegative(),
        /** Proposals that changed since review; each needs a new preview. */
        stale: z.number().int().nonnegative(),
        busy: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
        /** Current proposals Cubby could not apply; they wait on the member. */
        refused: z.number().int().nonnegative(),
        /** Proposals from this token not yet processed; pass `nextToken` to continue. */
        remaining: z.number().int().nonnegative(),
        /** Signed continuation token for the unprocessed tail of this review, or null when finished. */
        nextToken: z.string().nullable(),
        /** One outcome per reviewed proposal processed in this call; the counts fold these. */
        outcomes: z.array(
          z.object({
            status: z.enum([
              "applied",
              "kept",
              "busy",
              "missing",
              "superseded",
              "refused",
            ]),
            /** The record the preview showed. */
            record: z.string().nullable(),
            /** The preview's opaque proposal key. */
            key: z.string(),
            reason: z
              .enum([
                "retired",
                "rules-changed",
                "proposal-changed",
                "inputs-changed",
                "now-clean",
                "no-derivation",
                "disagreement",
                "needs-member",
                "first-booking-underived",
                "first-booking-changed",
                "publication",
                "lease-lapsed",
              ])
              .nullable(),
          }),
        ),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
  },
  { exposure: "capability" },
);
