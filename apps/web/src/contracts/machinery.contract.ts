import { entitySchema } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import { anyShortcodeSchema } from "@cubby/schemas/identifiers";
import { runShortcode } from "@cubby/schemas/identifiers";
import { backgroundWork } from "@cubby/schemas/kernel/background-work";
import { machinery } from "@cubby/schemas/kernel/machinery";
import { decisionChannel, decisionKind } from "@cubby/schemas/kernel/stage";
import {
  cloudStorage,
  durableObjectStorage,
  postgresStorage,
} from "@cubby/schemas/kernel/storage-inventory";
import {
  needsYouGroup,
  needsYouPage,
  recordGapsPage,
  runWork,
} from "@cubby/schemas/kernel/work";
import {
  editWorkScheduleSchema,
  openWorkWindowInputSchema,
  openWorkWindowResultSchema,
  workScheduleSchema,
} from "@cubby/schemas/kernel/work-windows";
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
    backgroundWork: query({
      exposure: "capability",
      description:
        "Read the Pacific-time schedule and authorized work grouped by target and wait reason. Pass a returned group’s id as groupKey to page through that group’s items. Eligibility gives the earliest opportunity to start.",
      input: z.strictObject({
        groupKey: z
          .string()
          .regex(/^[0-9a-f]{32}$/)
          .optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().nonnegative().optional(),
      }),
      output: backgroundWork,
      cache: { tags: [] },
    }),
    runNow: mutation({
      exposure: "internal",
      description:
        "Promote one visible, ready routine work item and wake the background runner.",
      input: z.strictObject({ itemId: z.string().regex(/^[0-9a-f]{32}$/) }),
      output: z.object({ started: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    workSchedule: query({
      exposure: "internal",
      description: "Read the household’s routine work windows in Pacific time.",
      input: z.strictObject({}),
      output: workScheduleSchema,
      cache: { tags: [] },
    }),
    updateWorkSchedule: mutation({
      exposure: "internal",
      description: "Save the household’s routine work windows in Pacific time.",
      input: editWorkScheduleSchema,
      output: workScheduleSchema,
      invalidates: [],
    }),
    openWorkWindow: mutation({
      exposure: "capability",
      description:
        "Open one bounded routine work window now (at most 40 minutes, `mail.new` by default) for this household, without changing the daily schedule. Refused for an agent inside a Run; reports `opened: false` when a window already admits routine work.",
      input: openWorkWindowInputSchema,
      output: openWorkWindowResultSchema,
      invalidates: [],
    }),
    storagePostgres: query({
      exposure: "capability",
      description:
        "Neon Postgres storage from the live catalog: database size, each table's estimated rows and table/index/TOAST bytes, dead rows, last vacuum and analyze, sequential vs index scans, unused non-unique indexes, and the top 20 statements by total time. Counters accumulate from the compute start it reports.",
      input: z.strictObject({}),
      output: postgresStorage,
      cache: { tags: [] },
    }),
    storageExactCount: query({
      exposure: "capability",
      description:
        "Exact row count of one Postgres table named by storagePostgres, bounded by a 10 second statement timeout.",
      input: z.strictObject({ table: z.string().min(1).max(200) }),
      output: z.object({ rows: z.number().int().nonnegative() }),
      cache: { tags: [] },
    }),
    storageDurableObjects: query({
      exposure: "capability",
      description:
        "Every SQLite Durable Object instance Cubby can name: its database size, each table's row count, and key-value entries. Import Run coordinators list their Run; retired coordinators are counted, not opened.",
      input: z.strictObject({}),
      output: durableObjectStorage,
      cache: { tags: [] },
    }),
    storageCloud: query({
      exposure: "capability",
      description:
        "Vectorize vector count, plus approximate R2 bucket sizes and Queue backlogs from Cloudflare account analytics.",
      input: z.strictObject({}),
      output: cloudStorage,
      cache: { tags: [] },
    }),
    needsYou: query({
      exposure: "capability",
      description:
        "Records with a gap supplied by a member, one row per cluster (same entity, gap and offered actions), oldest first; each row carries its cluster's key, size and first records. With `cluster`, that cluster's records instead; with `group`, one reason and record type's; with `summary`, counts by reason and record type. With `actor: agent`, the same read over gaps an agent supplies: research Cubby routes out of Needs you.",
      input: z.strictObject({
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().nonnegative().optional(),
        cluster: z.string().min(1).optional(),
        actor: z.enum(["you", "agent"]).optional(),
        group: needsYouGroup.optional(),
        summary: z.literal(true).optional(),
      }),
      output: needsYouPage,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    gaps: query({
      exposure: "capability",
      description:
        "Agent work across every entity, for a Member session to research: each record's failing checks, the field each names, and whether Cubby's own Ask for that field is queued or unknown. Most valuable then oldest first, or oldest first. Member-only work stays in needs_you.",
      input: z.strictObject({
        entity: z.array(shortcodeEntity).min(1).optional(),
        order: z.enum(["valuable", "oldest"]).default("valuable"),
        pageIndex: z.number().int().min(0).default(0),
        pageSize: z.number().int().min(1).max(100).default(25),
      }),
      output: recordGapsPage,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    runWork: query({
      exposure: "internal",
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
      }),
      output: z.object({
        decisions: z.array(z.object({ id: z.string(), subject: z.string() })),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
    decideCluster: mutation({
      description:
        "Answer a Needs you cluster once: apply each current record's own action matching the chosen template (channel, kind, field and label), up to 50 per call, and keep the answer as a precedent Cubby applies to later records of the cluster in routine windows. Merges, rejections, identity answers, Drift approvals and picks among more than two actions are never precedents; a pick among more than two is refused. A Drift approval needs `proposalHashes` and approves only those proposals. Repeat while `remaining` is above zero. Releasing the precedent is `decide` with an assignment release on its subject.",
      input: z.strictObject({
        cluster: z.string().min(1),
        action: z.strictObject({
          channel: decisionChannel,
          kind: decisionKind,
          field: z.string().min(1).nullable(),
          label: z.string().min(1),
        }),
        remember: z.boolean().default(true),
        /**
         * Required for a Drift approval: the exact proposals the member saw.
         * Only those are approved, each re-verified at apply.
         */
        proposalHashes: z.array(z.string().min(1)).max(50).optional(),
      }),
      output: z.object({
        applied: z.number().int().nonnegative(),
        stale: z.number().int().nonnegative(),
        busy: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
        skipped: z.number().int().nonnegative(),
        remaining: z.number().int().nonnegative(),
        precedent: z.string().nullable(),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
    reclassifyDrifts: mutation({
      exposure: "capability",
      description:
        "Re-derive Needs you under the current Drift rules, once, in routine windows: every stored change proposal is classified again, and one whose difference changes no record, ownership or binding advances with its asks deferred until the record's inputs change, clearing its hold; every other proposal stays as stored. This writes no record and files no ask. With rerunMemberGaps, every other record with a member gap then runs again, which can file paid asks; a start while one runs with the other choice is refused. Returns how many proposals were stored when it started.",
      input: z.strictObject({
        rerunMemberGaps: z
          .boolean()
          .default(false)
          .describe(
            "Also re-run every other record with a member gap; this can file paid asks.",
          ),
      }),
      output: z.object({ proposals: z.number().int().nonnegative() }),
      invalidates: DECISION_INVALIDATES,
    }),
    approveDrift: mutation({
      description:
        "Approve a Drift proposal by its hash, or up to 50 current proposals of the same scope kind and exact reviewed hash. Approval applies the reviewed difference and files the listed asks.",
      input: machineryRecord.extend({
        proposalHash: z.string().min(1),
        scope: z.enum(["item", "class"]),
      }),
      output: z.object({
        applied: z.number().int().nonnegative(),
        stale: z.number().int().nonnegative(),
        busy: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
      }),
      invalidates: DECISION_INVALIDATES,
    }),
  },
  { exposure: "capability" },
);
