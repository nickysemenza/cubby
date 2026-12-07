/**
 * The evidence-facts kernel's storage (ADR 0029 section 4). None of these
 * tables is an entity: they carry no shortcode and nothing links to them.
 * They address records by kernel keys (`<entity>:<uuid>` subjects, scope
 * refs, fact refs), so they hold no foreign keys into entity tables; the
 * kernel's writers own their integrity.
 */
import { entitySchema } from "@cubby/schemas/entity-core";
import {
  askProducer,
  askState,
  bindingBasis,
  kernelLane,
  kernelWaitCause,
  type AskProducer,
  type AskState,
  type BindingBasis,
  type KernelLane,
  type KernelJson,
  type KernelWaitCause,
  type ScopeInputRef,
} from "@cubby/schemas/kernel/machinery";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  gapWorkClass,
  type DecisionActorKind,
  type GapWorkClass,
  kernelStage,
  type DecisionChannel,
  type DecisionKind,
  type KernelGap,
  type KernelStage,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import type { z } from "zod";

import { sqlEnumConstant } from "./sql-enum";

const enumCheck = <const V extends Record<string, string>>(
  name: string,
  column: AnyPgColumn,
  schema: z.ZodEnum<V>,
): ReturnType<typeof check> =>
  check(
    name,
    sql`${column} IN (${sql.join(
      schema.options.map((value) => sqlEnumConstant(schema, value)),
      sql`, `,
    )})`,
  );

const createdAt = () =>
  timestamp("createdAt", { mode: "date" }).notNull().defaultNow();

/** A member-authored immutable observation; later edits are Decisions. */
export const manualEntry = pgTable(
  "ManualEntry",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    entity: text("entity").notNull(),
    userId: text("userId").notNull(),
    payload: jsonb("payload").$type<KernelJson>().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("ManualEntry_allocation_transaction_idx")
      .on(sql`(${table.payload}->'values'->>'transactionId')`)
      .where(
        sql`${table.payload}#>>'{table}' = 'FinancialTransactionAllocation'`,
      ),
    // Coarse merchant key, the same expression as `coarseMerchantKeySql` in
    // money-read-indexes, so the manual merchant history probe is an index scan.
    index("ManualEntry_financial_transaction_coarse_merchant_idx")
      .on(
        sql`regexp_replace(translate((${table.payload}->>'merchant'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ\u212A', 'abcdefghijklmnopqrstuvwxyzk'), '[^abcdefghijklmnopqrstuvwxyz0123456789]', '', 'g')`,
      )
      .where(
        sql`${table.entity} = ${sqlEnumConstant(entitySchema, "financialTransaction")} AND (${table.payload}->>'merchant') IS NOT NULL`,
      ),
  ],
);
const updatedAt = () =>
  timestamp("updatedAt", { mode: "date" })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

/** The claim columns one module owns for `ScopeDirty` and `Ask`. */
const claimColumns = () => ({
  admittedAt: timestamp("admittedAt", { mode: "date", precision: 3 }),
  claimToken: uuid("claimToken"),
  claimDeadline: timestamp("claimDeadline", { mode: "date" }),
  attempts: integer("attempts").notNull().default(0),
  availableAt: timestamp("availableAt", { mode: "date" })
    .notNull()
    .defaultNow(),
  waitCause: text("waitCause").$type<KernelWaitCause>(),
  lastError: text("lastError"),
});

const waitCauseCheck = (column: AnyPgColumn): SQL =>
  sql`${column} IS NULL OR ${column} IN (${sql.join(
    kernelWaitCause.options.map((value) =>
      sqlEnumConstant(kernelWaitCause, value),
    ),
    sql`, `,
  )})`;

/**
 * Member and agent decisions in four channels, each resolved by its newest
 * row per `(subject, channel, slot)`. `slot` is the channel's resolution key
 * within the subject: the field (assignment), the field and value key (veto),
 * the other subject of an unordered pair (identity), or empty (rejection).
 */
export const decision = pgTable(
  "Decision",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    channel: text("channel").$type<DecisionChannel>().notNull(),
    subject: text("subject").notNull(),
    slot: text("slot").notNull(),
    field: text("field"),
    kind: text("kind").$type<DecisionKind>().notNull(),
    value: jsonb("value").$type<KernelJson>(),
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
    // An Email link decision's event pointer; Email-scoped link projections read by event.
    index("Decision_link_event_idx")
      .on(sql`(${table.value}->>'eventId')`)
      .where(sql`${table.field} LIKE 'link:%'`),
    // Carried links can name the original under an earlier Email subject.
    index("Decision_email_link_original_idx")
      .on(sql`(${table.value}->>'originalId')`)
      .where(
        sql`${table.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND ${table.subject} LIKE 'email:%' AND ${table.field} LIKE 'link:%'`,
      ),
    // Purchase-scoped Email reads start from requested identities and their redirects.
    index("Decision_email_link_purchase_idx")
      .on(
        sql`(CASE WHEN ${table.field} LIKE 'link:%' THEN split_part(${table.field}, ':', 2)::uuid END)`,
      )
      .where(
        sql`${table.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND ${table.subject} LIKE 'email:%' AND ${table.field} LIKE 'link:%'`,
      ),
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

/** One producer result per `inputHash`; the raw response is capped at 256 KB. */
export const answer = pgTable(
  "Answer",
  {
    inputHash: text("inputHash").primaryKey(),
    feature: text("feature").notNull(),
    producer: text("producer").$type<AskProducer>().notNull(),
    promptVersion: text("promptVersion").notNull(),
    output: jsonb("output").$type<KernelJson>().notNull(),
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
    revision: jsonb("revision").$type<KernelJson>(),
    /** The record scope key (`entity:id`) the Ask was linked to when answered. */
    recordKey: text("recordKey"),
    createdAt: createdAt(),
  },
  (table) => [
    index("Answer_feature_idx").on(table.feature, table.createdAt),
    enumCheck("Answer_producer_check", table.producer, askProducer),
    check(
      "Answer_raw_size_check",
      sql`${table.raw} IS NULL OR octet_length(${table.raw}) <= 262144`,
    ),
  ],
);

export const openAskWorkWhere = (state: SQL, cancelledAt: SQL) => sql`
  ${cancelledAt} IS NULL AND ${state} IN (${sqlEnumConstant(askState, "queued")}, ${sqlEnumConstant(askState, "sent")}, ${sqlEnumConstant(askState, "unknown")})`;

/** One owed producer call per `inputHash`. */
export const ask = pgTable(
  "Ask",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    inputHash: text("inputHash").notNull().unique("Ask_inputHash_unique"),
    feature: text("feature").notNull(),
    producer: text("producer").$type<AskProducer>().notNull(),
    promptVersion: text("promptVersion").notNull(),
    /** The canonical input envelope the hash covers. */
    input: jsonb("input").notNull(),
    state: text("state").$type<AskState>().notNull().default("queued"),
    ...claimColumns(),
    claimPartition: text("claimPartition"),
    executor: text("executor"),
    hosted: boolean("hosted").notNull().default(false),
    wakeVersion: integer("wakeVersion").notNull().default(0),
    maxAttempts: integer("maxAttempts").notNull().default(3),
    cancelledAt: timestamp("cancelledAt", { mode: "date" }),
    sentAt: timestamp("sentAt", { mode: "date" }),
    includedRoute: text("includedRoute"),
    answeredAt: timestamp("answeredAt", { mode: "date" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("Ask_work_open_idx")
      .on(table.state, table.availableAt, table.id)
      .where(openAskWorkWhere(sql`${table.state}`, sql`${table.cancelledAt}`)),
    // Tiny partial index so Run stalled checks probe AskScope by stuck Ask ids instead of hashing all AskScope rows.
    index("Ask_stuck_id_idx")
      .on(table.id)
      .where(
        sql`${table.cancelledAt} IS NULL AND (${table.state} = ${sqlEnumConstant(askState, "unknown")} OR (${table.state} = ${sqlEnumConstant(askState, "queued")} AND ${table.attempts} >= ${table.maxAttempts}))`,
      ),
    index("Ask_answeredAt_idx")
      .on(table.answeredAt.desc())
      .where(sql`${table.answeredAt} IS NOT NULL`),
    index("Ask_claim_idx").on(table.state, table.availableAt),
    index("Ask_sent_deadline_idx")
      .on(table.claimDeadline)
      .where(sql`${table.state} = ${sqlEnumConstant(askState, "sent")}`),
    // The runner's claim and next-wake reads; most queued rows are hosted.
    index("Ask_queued_idx")
      .on(table.availableAt, table.createdAt)
      .where(
        sql`${table.state} = ${sqlEnumConstant(askState, "queued")} AND NOT ${table.hosted} AND ${table.executor} IS NULL AND ${table.cancelledAt} IS NULL`,
      ),
    // Partition admission counts held claims.
    index("Ask_held_idx")
      .on(table.claimPartition)
      .where(sql`${table.claimToken} IS NOT NULL`),
    enumCheck("Ask_state_check", table.state, askState),
    enumCheck("Ask_producer_check", table.producer, askProducer),
    check("Ask_waitCause_check", waitCauseCheck(table.waitCause)),
    check(
      "Ask_attempts_check",
      sql`${table.attempts} >= 0 AND ${table.maxAttempts} > 0`,
    ),
  ],
);

/** Which scopes, and which Run if any, wait on which ask. */
export const askScope = pgTable(
  "AskScope",
  {
    askId: uuid("askId")
      .notNull()
      .references((): AnyPgColumn => ask.id, {
        name: "AskScope_askId_Ask_id_fk",
        onDelete: "cascade",
      }),
    /** A Run waiting with no scope uses kind `run` keyed by the Run id. */
    scopeKind: text("scopeKind").notNull(),
    scopeKey: text("scopeKey").notNull(),
    runId: uuid("runId"),
    receipt: jsonb("receipt").$type<KernelJson>(),
    sequence: integer("sequence"),
    cancelledAt: timestamp("cancelledAt", { mode: "date" }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      name: "AskScope_pkey",
      columns: [table.askId, table.scopeKind, table.scopeKey],
    }),
    index("AskScope_scope_idx").on(table.scopeKind, table.scopeKey),
    index("AskScope_run_idx").on(table.runId),
    check(
      "AskScope_retired_pass_check",
      // oxlint-disable-next-line cubby/no-raw-enum-literal-in-sql -- DDL uses the stored waiter discriminator.
      sql`${table.scopeKind} <> 'pass' OR NOT starts_with(${table.scopeKey}, 'purchase.dispatch:')`,
    ),
  ],
);

/** The keys each evidence, answer, decision or readable row is read by. */
export const factKey = pgTable(
  "FactKey",
  {
    key: text("key").notNull(),
    factKind: text("factKind").notNull(),
    factId: text("factId").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      name: "FactKey_pkey",
      columns: [table.key, table.factKind, table.factId],
    }),
    index("FactKey_fact_idx").on(table.factKind, table.factId),
  ],
);

/**
 * Retired read-index families. A Worker built before their replacement fails
 * its raise or dependency registration here instead of writing keys no
 * current reader or writer shares.
 */
const liveKey = (key: AnyPgColumn) =>
  sql`${key} NOT LIKE 'index:transaction.accountAmount:%' AND ${key} NOT LIKE 'index:manualTransaction.accountMerchant:%'`;

/**
 * One revision per raised key: the serialization point between mutation and
 * dependency registration. Only a raise writes a row; an absent key reads 0.
 */
export const keyRev = pgTable(
  "KeyRev",
  {
    key: text("key").primaryKey(),
    rev: bigint("rev", { mode: "number" }).notNull().default(0),
  },
  (table) => [check("KeyRev_retired_key_check", liveKey(table.key))],
);

/**
 * One row per applied non-idempotent pass page effect
 * (`<pass name>:<pass key>:<effect key>`). The page's publication inserts the
 * receipt in its own transaction, so a crash between the Neon commit and the
 * Durable Object checkpoint cannot apply the effect twice. Receipts are not
 * kernel keys: nothing reads their revision and no scope depends on them.
 */
export const passEffectReceipt = pgTable("PassEffectReceipt", {
  key: text("key").primaryKey(),
  createdAt: createdAt(),
});

/** One row per scope that must run. */
export const scopeDirty = pgTable(
  "ScopeDirty",
  {
    scopeKind: text("scopeKind").notNull(),
    scopeKey: text("scopeKey").notNull(),
    lane: text("lane").$type<KernelLane>().notNull(),
    seq: bigint("seq", { mode: "number" }).notNull().default(1),
    reason: text("reason").notNull(),
    /** The `seq` this claim loaded at; the apply fence compares it. */
    claimedSeq: bigint("claimedSeq", { mode: "number" }),
    /** Consecutive `seq`/`rev` conflicts; three switch to a locked run. */
    conflicts: integer("conflicts").notNull().default(0),
    ...claimColumns(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      name: "ScopeDirty_pkey",
      columns: [table.scopeKind, table.scopeKey],
    }),
    index("ScopeDirty_claim_idx").on(
      table.lane,
      table.scopeKind,
      table.availableAt,
      table.seq,
    ),
    // The next wake reads held claims without the queue.
    index("ScopeDirty_held_idx")
      .on(table.claimDeadline)
      .where(sql`${table.claimToken} IS NOT NULL`),
    enumCheck("ScopeDirty_lane_check", table.lane, kernelLane),
    check("ScopeDirty_waitCause_check", waitCauseCheck(table.waitCause)),
  ],
);

/** The keys a scope read on its last run. */
export const scopeDep = pgTable(
  "ScopeDep",
  {
    scopeKind: text("scopeKind").notNull(),
    scopeKey: text("scopeKey").notNull(),
    key: text("key").notNull(),
  },
  (table) => [
    primaryKey({
      name: "ScopeDep_pkey",
      columns: [table.scopeKind, table.scopeKey, table.key],
    }),
    // Covering lookup by key lets readStanding satisfy count(DISTINCT (scopeKind, scopeKey))
    // via index-only scans instead of random heap fetches across the multi-GB ScopeDep table.
    index("ScopeDep_key_idx").on(table.key, table.scopeKind, table.scopeKey),
    check("ScopeDep_retired_key_check", liveKey(table.key)),
  ],
);

export const openScopeWorkWhere = (gaps: SQL, mergedIntoKey: SQL) =>
  sql`${mergedIntoKey} IS NULL AND ${gaps} <> '[]'::jsonb`;

export const cubbyDriftCheckWhere = (firstGap: SQL) =>
  sql`${firstGap} = 'Cubby''s check that the change keeps recorded money'`;

/** The last outcome per scope; `stage` and `nextActor` are list-projection caches. */
export const scopeState = pgTable(
  "ScopeState",
  {
    scopeKind: text("scopeKind").notNull(),
    scopeKey: text("scopeKey").notNull(),
    version: integer("version").notNull(),
    /** The reconciler and prompt stamp at the last visit. */
    rules: text("rules").notNull(),
    gaps: jsonb("gaps").$type<KernelGap[]>().notNull().default([]),
    /** Semantic evidence and exact input revisions at acceptance. */
    reconciliationBasis: jsonb("reconciliationBasis").$type<{
      facts?: [string, string[]][];
      revisions?: [string, number][];
      answers?: string[];
      /** The predecessor format supplies known exact revisions until the next acceptance. */
      evidence?: [string, string][] | null;
    }>(),
    /** The inputs the last run used, in use order. */
    inputs: jsonb("inputs").$type<ScopeInputRef[]>().notNull().default([]),
    stage: text("stage").$type<KernelStage>().notNull(),
    nextActor: text("nextActor"),
    /** The first gap's member-facing input, for list pages. */
    firstGap: text("firstGap"),
    inputsHash: text("inputsHash"),
    durationMs: integer("durationMs"),
    errorClass: text("errorClass"),
    error: text("error"),
    reconciledAt: timestamp("reconciledAt", { mode: "date" }),
    inputsChangedAt: timestamp("inputsChangedAt", { mode: "date" }),
    /** A scope whose record merged into another scope's: it is Ended and runs as that scope. */
    mergedIntoKey: text("mergedIntoKey"),
  },
  (table) => [
    primaryKey({
      name: "ScopeState_pkey",
      columns: [table.scopeKind, table.scopeKey],
    }),
    index("ScopeState_work_open_idx")
      .on(table.scopeKind, table.scopeKey)
      .where(
        openScopeWorkWhere(sql`${table.gaps}`, sql`${table.mergedIntoKey}`),
      ),
    // Drift admission and next-wake checks otherwise probe ScopeState for every Drift row.
    index("ScopeState_cubby_drift_check_idx")
      .on(table.scopeKind, table.scopeKey)
      .where(cubbyDriftCheckWhere(sql`${table.firstGap}`)),
    index("ScopeState_reconciledAt_idx")
      .on(table.reconciledAt.desc())
      .where(sql`${table.reconciledAt} IS NOT NULL`),
    index("ScopeState_stage_idx").on(table.stage, table.nextActor),
    // List rows probe gap containment per record (`memberActionScopes`); a
    // pending list would be rescanned by every probe.
    index("ScopeState_gaps_idx")
      .using("gin", sql`${table.gaps} jsonb_path_ops`)
      .with({ fastupdate: false }),
    enumCheck("ScopeState_stage_check", table.stage, kernelStage),
  ],
);

/**
 * `(scope, entity, naturalKey) → entityId`. A record's id never comes from its
 * contents; cutover records carry `legacy:<uuid>` keys.
 */
export const recordKey = pgTable(
  "RecordKey",
  {
    scopeKind: text("scopeKind").notNull(),
    scopeKey: text("scopeKey").notNull(),
    entity: text("entity").notNull(),
    naturalKey: text("naturalKey").notNull(),
    entityId: uuid("entityId").notNull(),
    /** The kernel minted this id: Cubby created the record. */
    minted: boolean("minted").notNull().default(false),
    /** A `reject` decision: the record is not created again from its evidence. */
    rejectedAt: timestamp("rejectedAt", { mode: "date" }),
    /** The record merged into another scope's survivor; this scope no longer writes it. */
    mergedAt: timestamp("mergedAt", { mode: "date" }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      name: "RecordKey_pkey",
      columns: [
        table.scopeKind,
        table.scopeKey,
        table.entity,
        table.naturalKey,
      ],
    }),
    index("RecordKey_entity_idx").on(table.entity, table.entityId),
  ],
);

/** Which evidence belongs to which purchase event, and on what basis. */
export const evidenceBinding = pgTable(
  "EvidenceBinding",
  {
    factKind: text("factKind").notNull(),
    factId: text("factId").notNull(),
    basis: text("basis").$type<BindingBasis>().notNull(),
    eventKey: text("eventKey").notNull(),
    /** The scope whose apply owns this row. */
    scopeKind: text("scopeKind").notNull(),
    scopeKey: text("scopeKey").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      name: "EvidenceBinding_pkey",
      columns: [table.factKind, table.factId, table.basis],
    }),
    index("EvidenceBinding_event_idx").on(table.eventKey),
    index("EvidenceBinding_scope_idx").on(table.scopeKind, table.scopeKey),
    enumCheck("EvidenceBinding_basis_check", table.basis, bindingBasis),
  ],
);

/** Durable domain state for a member's accepted statement-history selection. */
export const statementHistorySelection = pgTable(
  "StatementHistorySelection",
  {
    selection: uuid("selection").primaryKey(),
    memberUserId: text("memberUserId").notNull(),
    runId: uuid("runId"),
    cursor: jsonb("cursor").notNull().$type<KernelJson>(),
    doneAt: timestamp("doneAt", { mode: "date" }),
    failureWorkPublished: boolean("failureWorkPublished")
      .notNull()
      .default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("StatementHistorySelection_open_idx")
      .on(table.createdAt.asc(), table.selection.asc())
      .where(sql`${table.doneAt} IS NULL`),
    index("StatementHistorySelection_unpublished_failures_idx")
      .on(table.selection.asc())
      .where(sql`NOT ${table.failureWorkPublished}`),
  ],
);

/** One proposal per scope that a version change alone would alter. */
export const drift = pgTable(
  "Drift",
  {
    scopeKind: text("scopeKind").notNull(),
    scopeKey: text("scopeKey").notNull(),
    version: integer("version").notNull(),
    /** The rules the proposal was derived under; a newer deploy re-proposes. */
    rules: text("rules").notNull(),
    proposalHash: text("proposalHash").notNull(),
    inputsHash: text("inputsHash").notNull(),
    difference: jsonb("difference").notNull(),
    askCount: integer("askCount").notNull().default(0),
    /** NULL when any ask it would file has no cost history or declared estimate. */
    estimatedCostMicros: bigint("estimatedCostMicros", { mode: "number" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      name: "Drift_pkey",
      columns: [table.scopeKind, table.scopeKey],
    }),
  ],
);

const needsYouWorkItemWhere = (
  workClassCol: SQL,
  actorCol: SQL,
  holdKindCol: SQL,
  hasActionsCol: SQL,
) =>
  sql`${workClassCol} = ${sqlEnumConstant(gapWorkClass, "member_hold")} AND ${actorCol} = 'you' AND ${holdKindCol} IS NOT NULL AND ${hasActionsCol}`;

/**
 * Maintained, indexed projection of open scope gaps resolved to their
 * canonical public Entity, cluster key, stage, severity, and member scope.
 * Written synchronously by the 4 choke points (ScopeState/Drift, standalone
 * gap publishers, Entity merge/delete/RecordKey, and Email status) so Needs
 * you, Work queue, and workQueue.status serve ordered/counted index reads
 * without scanning all ScopeState rows (#4194).
 */
export const workItem = pgTable(
  "WorkItem",
  {
    scopeKind: text("scopeKind").notNull(),
    scopeKey: text("scopeKey").notNull(),
    gapIndex: integer("gapIndex").notNull(),
    entity: text("entity").notNull(),
    entityId: uuid("entityId").notNull(),
    shortcode: text("shortcode").notNull(),
    stage: text("stage").$type<KernelStage>().notNull(),
    severity: integer("severity").notNull(),
    workClass: text("workClass").$type<GapWorkClass>().notNull(),
    gapKind: text("gapKind").notNull(),
    holdKind: text("holdKind"),
    actor: text("actor"),
    cluster: text("cluster").notNull(),
    firstGap: text("firstGap").notNull(),
    since: text("since").notNull(),
    /** Private owner party when the item belongs to a single member; null when household-visible. */
    memberPartyId: uuid("memberPartyId"),
    /** True when the item is only visible to its owning member even in unscoped Work queue reads. */
    memberScoped: boolean("memberScoped").notNull().default(false),
    isPublishedQuality: boolean("isPublishedQuality").notNull().default(false),
    isGroupAnswer: boolean("isGroupAnswer").notNull().default(false),
    hasActions: boolean("hasActions").notNull().default(false),
    isWorkKey: boolean("isWorkKey").notNull().default(false),
    gap: jsonb("gap").$type<KernelGap>().notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      name: "WorkItem_pkey",
      columns: [table.scopeKind, table.scopeKey, table.gapIndex],
    }),
    index("WorkItem_needs_you_idx")
      .on(table.since, table.entity, table.shortcode, table.cluster)
      .where(
        needsYouWorkItemWhere(
          sql`${table.workClass}`,
          sql`${table.actor}`,
          sql`${table.holdKind}`,
          sql`${table.hasActions}`,
        ),
      ),
    index("WorkItem_class_reconciler_idx").on(
      table.workClass,
      table.scopeKind,
      table.gapKind,
      table.since,
    ),
    index("WorkItem_entity_idx").on(table.entity, table.entityId),
    index("WorkItem_cluster_idx").on(
      table.cluster,
      table.since,
      table.entity,
      table.shortcode,
    ),
    index("WorkItem_member_idx")
      .on(table.memberPartyId, table.workClass)
      .where(sql`${table.memberPartyId} IS NOT NULL`),
    enumCheck("WorkItem_stage_check", table.stage, kernelStage),
    enumCheck("WorkItem_workClass_check", table.workClass, gapWorkClass),
  ],
);
