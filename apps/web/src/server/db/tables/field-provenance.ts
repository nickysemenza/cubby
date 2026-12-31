/**
 * Field provenance storage (ADR 0036): member and agent `Decision`s and the
 * producer `Answer`s that `fields`, Location descriptions and Run summaries
 * read. Neither is an entity; both address records by `<entity>:<uuid>`
 * keys, so they hold no foreign keys into entity tables.
 */
import { entitySchema } from "@cubby/schemas/entity";
import {
  answerProducer,
  decisionActorKind,
  decisionChannel,
  decisionKind,
  type AnswerProducer,
  type DecisionActorKind,
  type DecisionChannel,
  type DecisionKind,
  type ProvenanceJson,
} from "@cubby/schemas/field-provenance";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import type { z } from "zod";

import { RAW_RETAINING_ANSWER_FEATURES } from "~/server/ai/policy/answer-raw";
import { pkUuid } from "~/server/db/schema-primitives";

import { sqlEnumConstant, sqlEnumList } from "../sql-enum";

const enumCheck = <const V extends Record<string, string>>(
  name: string,
  column: AnyPgColumn,
  schema: z.ZodEnum<V>,
): ReturnType<typeof check> =>
  check(name, sql`${column} IN (${sqlEnumList(schema)})`);

/**
 * Member and agent decisions in four channels, each resolved by its newest
 * row per `(subject, channel, slot)`. `slot` is the channel's resolution key
 * within the subject: the field (assignment), the field and value key (veto),
 * the other subject of an unordered pair (identity), or empty (rejection).
 */
export const decision = pgTable(
  "Decision",
  {
    id: pkUuid(),
    channel: text("channel").$type<DecisionChannel>().notNull(),
    subject: text("subject").notNull(),
    slot: text("slot").notNull(),
    field: text("field"),
    kind: text("kind").$type<DecisionKind>().notNull(),
    value: jsonb("value").$type<ProvenanceJson>(),
    /** An identity decision's other subject; `subject` sorts first. */
    other: text("other"),
    actorKind: text("actorKind").$type<DecisionActorKind>().notNull(),
    actorId: text("actorId"),
    /** A drift approval's bound proposal. */
    proposalHash: text("proposalHash"),
    at: timestamp("at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("Decision_slot_idx").on(
      table.subject,
      table.channel,
      table.slot,
      table.at.desc(),
      table.id.desc(),
    ),
    index("Decision_other_idx").on(table.other),
    index("Decision_allocation_transaction_idx")
      .on(table.channel, sql`(${table.value}->'values'->>'transactionId')`)
      .where(
        sql`${table.value}#>>'{table}' = 'FinancialTransactionAllocation'`,
      ),
    // An Email link decision's event pointer; history projections read by event.
    index("Decision_link_event_idx")
      .on(sql`(${table.value}->>'eventId')`)
      .where(sql`${table.field} LIKE 'link:%'`),
    // ImportReviewHistory reads latest assignment decisions per slot without scanning all of Decision.
    index("Decision_importReview_slot_idx")
      .on(table.slot, table.at.desc(), table.id.desc())
      .where(
        sql`${table.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND ${table.kind} = ${sqlEnumConstant(decisionKind, decisionKind.enum.set)} AND ${table.field} = 'importReview'`,
      ),
    // Retained-order identity memory lookups probe importReview decisions by ledgerPartyId.
    index("Decision_importReview_party_idx")
      .on(sql`(${table.value} #>> '{review,ledgerPartyId}')`)
      .where(sql`${table.field} = 'importReview'`),
    // Deleted-Purchase reimport lookups scan only the tiny reimport-purchase slice.
    index("Decision_reimport_purchase_obs_idx")
      .on(sql`(${table.value} ->> 'observationId')`)
      .where(
        sql`${table.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND ${table.field} = 'reimport-purchase' AND ${table.kind} = ${sqlEnumConstant(decisionKind, decisionKind.enum.set)}`,
      ),
    // Email quality write-target hops map Purchase ids to mail-link event ids without scanning Decision.
    index("Decision_link_purchase_value_idx")
      .on(sql`(${table.value} ->> 'purchaseId')`)
      .where(
        sql`${table.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND ${table.field} LIKE 'link:%'`,
      ),
    // Derived write-target hops map OrderMail original ids to linked Email Decisions without scanning Decision.
    index("Decision_link_original_value_idx")
      .on(sql`(${table.value} ->> 'originalId')`)
      .where(
        sql`${table.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND ${table.field} LIKE 'link:%' AND ${table.subject} LIKE 'email:%'`,
      ),
    // Review idempotency and command-application checks probe review:<subjectId>:<operationId> directly.
    index("Decision_review_field_idx")
      .on(sql`${table.field} text_pattern_ops`)
      .where(
        sql`${table.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND ${table.kind} = ${sqlEnumConstant(decisionKind, decisionKind.enum.set)} AND ${table.field} LIKE 'review:%'`,
      ),
    // Unrelated-Email compaction checks Decision.value->>'emailId' without scanning all of Decision.
    index("Decision_value_emailId_idx")
      .on(sql`(${table.value} ->> 'emailId')`)
      .where(sql`(${table.value} ->> 'emailId') IS NOT NULL`),
    check(
      "Decision_retired_link_shape_check",
      sql`${table.subject} NOT LIKE 'connection/%'
        AND NOT (${table.subject} LIKE 'emailEvent:%' AND ${table.field} = 'purchaseId')
        AND NOT (${table.subject} LIKE 'email:%' AND ${table.field} = 'purchaseId')
        AND (${table.field} NOT LIKE 'link:%' OR split_part(${table.field}, ':', 3) <> '')`,
    ),
    enumCheck("Decision_channel_check", table.channel, decisionChannel),
    enumCheck("Decision_kind_check", table.kind, decisionKind),
    enumCheck("Decision_actorKind_check", table.actorKind, decisionActorKind),
  ],
);

/**
 * Trigger-maintained latest state per `(subject, channel, slot)` from the
 * append-only `"Decision"` log (ADR 0036). Current-state queries use indexes on
 * this projection. `"Decision"` remains authoritative for full audit history.
 */
export const decisionCurrentState = pgTable(
  "DecisionCurrentState",
  {
    subject: text("subject").notNull(),
    channel: text("channel").$type<DecisionChannel>().notNull(),
    slot: text("slot").notNull(),
    subjectType: text("subjectType").notNull(),
    subjectKey: text("subjectKey").notNull(),
    // Maintained synchronously by statement-level `"Decision"` triggers rather
    // than an FK constraint so concurrent deletes in the same slot cannot
    // deadlock between a runner-up's tuple lock and an FK `FOR KEY SHARE` check.
    decisionId: uuid("decisionId").notNull(),
    field: text("field"),
    kind: text("kind").$type<DecisionKind>().notNull(),
    value: jsonb("value").$type<ProvenanceJson>(),
    other: text("other"),
    actorKind: text("actorKind").$type<DecisionActorKind>().notNull(),
    actorId: text("actorId"),
    proposalHash: text("proposalHash"),
    at: timestamp("at", { mode: "date" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.subject, table.channel, table.slot] }),
    index("DecisionCurrentState_type_channel_slot_key_idx").on(
      table.subjectType,
      table.channel,
      table.slot,
      table.subjectKey,
    ),
    index("DecisionCurrentState_channel_field_subject_idx").on(
      table.channel,
      table.field,
      table.subject,
    ),
    index("DecisionCurrentState_other_idx")
      .on(table.other)
      .where(sql`${table.other} IS NOT NULL`),
    index("DecisionCurrentState_email_link_original_idx")
      .on(sql`(${table.value}->>'originalId')`)
      .where(
        sql`${table.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND ${table.subjectType} = ${sqlEnumConstant(entitySchema, entitySchema.enum.email)} AND ${table.field} LIKE 'link:%'`,
      ),
    index("DecisionCurrentState_email_link_purchase_idx")
      .on(
        sql`(CASE WHEN ${table.field} LIKE 'link:%' THEN split_part(${table.field}, ':', 2)::uuid END)`,
      )
      .where(
        sql`${table.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND ${table.subjectType} = ${sqlEnumConstant(entitySchema, entitySchema.enum.email)} AND ${table.field} LIKE 'link:%'`,
      ),
  ],
);

/** One producer result per `inputHash`; the raw response is capped at 256 KB. */
export const answer = pgTable(
  "Answer",
  {
    inputHash: text("inputHash").primaryKey(),
    feature: text("feature").notNull(),
    producer: text("producer").$type<AnswerProducer>().notNull(),
    promptVersion: text("promptVersion").notNull(),
    output: jsonb("output").$type<ProvenanceJson>().notNull(),
    model: text("model"),
    tier: text("tier"),
    costMicros: bigint("costMicros", { mode: "number" }),
    raw: text("raw"),
    askId: uuid("askId"),
    claimToken: uuid("claimToken"),
    executor: text("executor"),
    runId: uuid("runId"),
    /** SHA-256 of canonical `[feature, input]`; scope history matches retained requests by it once the Ask is pruned. */
    requestIdentity: text("requestIdentity"),
    /** The producing Ask envelope's output-schema revision. */
    outputRevision: text("outputRevision"),
    /** The declared input's `field`, for field Asks; field provenance reads it once the Ask is pruned. */
    field: text("field"),
    /** The declared input's caller `revision`; recipe flow history reads it once the Ask is pruned. */
    revision: jsonb("revision").$type<ProvenanceJson>(),
    /** The record scope key (`entity:id`) the Ask was linked to when answered. */
    recordKey: text("recordKey"),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("Answer_feature_idx").on(table.feature, table.createdAt),
    // Field provenance, Location descriptions and Run summaries read a
    // record's newest Answer per feature and field without ScopeState or Ask.
    index("Answer_recordKey_feature_field_idx").on(
      table.recordKey,
      table.feature,
      table.field,
      table.createdAt.desc(),
    ),
    // Run work and ask summaries probe Answer by runId without full sequential scans.
    index("Answer_runId_askId_idx")
      .on(table.runId, table.askId)
      .where(sql`${table.runId} IS NOT NULL AND ${table.askId} IS NOT NULL`),
    // Retention (`clearUnreadAnswerRaw`) finds old unread raw payloads without
    // scanning the Answer heap; retained image features stay out of this index.
    index("Answer_clearable_raw_createdAt_idx")
      .on(table.createdAt)
      .where(
        sql`${table.raw} IS NOT NULL AND ${table.feature} NOT IN (${sql.join(
          RAW_RETAINING_ANSWER_FEATURES.map((value) =>
            sql.raw(`'${value.replaceAll("'", "''")}'`),
          ),
          sql`, `,
        )})`,
      ),
    enumCheck("Answer_producer_check", table.producer, answerProducer),
    check(
      "Answer_raw_size_check",
      sql`${table.raw} IS NULL OR octet_length(${table.raw}) <= 262144`,
    ),
  ],
);
