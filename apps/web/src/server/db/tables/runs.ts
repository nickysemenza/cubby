import type { ActivityExecutor } from "@cubby/schemas/activity";
import { suggestionStatus } from "@cubby/schemas/ai";
import type {
  AiProvenance,
  SuggestionAcceptanceReceipt,
  SuggestionSupersessionReceipt,
} from "@cubby/schemas/ai-evaluation";
import { emailEvidenceKind } from "@cubby/schemas/email-decision-review";
import type { EntityId } from "@cubby/schemas/identifiers";
import type {
  DeviceId,
  ImageId,
  LedgerPartyId,
  LocationId,
  ProductCategoryId,
  ProductId,
  RunId,
  UserId,
  VendorId,
} from "@cubby/schemas/identifiers";
import {
  apnsEnvironment,
  photoGroupProposalOrigin,
  photoGroupProposalState,
  photoRunImageState,
  photoRunPushAppIdentity,
  runPushKind,
  runTargetDeviceWorkState,
  type ApnsEnvironment,
  type CommitPhotoGroupProductCreate,
  type PhotoGroupProposalOrigin,
  type PhotoGroupReview,
  type PhotoGroupStoredInventory,
  type PhotoRunImageCommitReceipt,
  type PhotoRunImageOutcome,
  type PhotoRunImageState,
  type PhotoRunPushAppIdentity,
  type RunPushKind,
  type RunTargetDeviceWorkState,
} from "@cubby/schemas/photo-import-run";
import {
  runStepState,
  type RunStepError,
  type RunStepMeta,
  type RunStepState,
} from "@cubby/schemas/run-step";
import type {
  SuggestionCorrection,
  SuggestionDecision,
  SuggestionFamily,
  SuggestionProducer,
  SuggestionSubject,
  SuggestionSuppression,
} from "@cubby/schemas/suggestion";
import { sql, getTableName } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";

import {
  device,
  image,
  ledgerParty,
  location,
  product,
  productCategory,
  run,
  vendor,
} from "../generated/entity-table-definitions.gen";
import { sqlEnumConstant, sqlEnumList } from "../sql-enum";

const photoRunImageOutcome = z.enum(["attached", "skipped"]);
const runOperationState = z.enum(["started", "completed", "failed"]);
const photoGroupProductKind = z.enum(["existing", "create"]);
const suggestionKind = z.enum(["correction", "addition"]);
// Stored CHECK lists retain historical DB values (`prompt`/`approve`, `resolved`).
const runControlActionStored = z.enum([
  "prompt",
  "abort",
  "pause",
  "resume",
  "cancel",
  "approve",
  "reject",
  "retry",
  "retry_dispatch",
  "upload_evidence",
  "no_evidence_available",
  "escalate_sol",
]);
const suggestionStatusStored = z.enum([
  "pending",
  "applied",
  "rejected",
  "superseded",
  "resolved",
]);

export const photoRunImage = pgTable(
  "PhotoRunImage",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    runId: uuid("runId").notNull().$type<RunId>(),
    imageId: uuid("imageId").notNull().$type<ImageId>(),
    workKey: text("workKey").notNull().default(""),
    position: integer("position"),
    state: text("state")
      .notNull()
      .$type<PhotoRunImageState>()
      .default("pending"),
    targetFingerprint: text("targetFingerprint").notNull(),
    outcome: text("outcome").$type<PhotoRunImageOutcome>(),
    skipReason: text("skipReason"),
    commitReceipt: jsonb("commitReceipt").$type<PhotoRunImageCommitReceipt>(),
    completedAt: timestamp("completedAt", { mode: "date" }),
    deviceWorkState: text("deviceWorkState").$type<RunTargetDeviceWorkState>(),
    deviceWorkAttempts: integer("deviceWorkAttempts").notNull().default(0),
    deviceWorkError: text("deviceWorkError"),
    deviceWorkUpdatedAt: timestamp("deviceWorkUpdatedAt", { mode: "date" }),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["PhotoRunImage", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }),
    foreignKey({
      name: ["PhotoRunImage", "imageId", getTableName(image), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.imageId],
      foreignColumns: [image.id],
    }),
    uniqueIndex("PhotoRunImage_run_image_work_key").on(
      table.runId,
      table.imageId,
      table.workKey,
    ),
    index("PhotoRunImage_image_idx").on(table.imageId),
    check(
      "PhotoRunImage_state_check",
      sql`${table.state} IN (${sqlEnumList(photoRunImageState)})`,
    ),
    check(
      "PhotoRunImage_outcome_check",
      sql`${table.outcome} IS NULL OR ${table.outcome} IN (${sqlEnumList(photoRunImageOutcome)})`,
    ),
    check(
      "PhotoRunImage_device_state_check",
      sql`${table.deviceWorkState} IS NULL OR ${table.deviceWorkState} IN (${sqlEnumList(runTargetDeviceWorkState)})`,
    ),
  ],
);

export const runOperation = pgTable(
  "RunOperation",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    executor: jsonb("executor").$type<ActivityExecutor>(),
    runId: uuid("runId").notNull().$type<EntityId<"run">>(),
    operationId: text("operationId").notNull(),
    kind: text("kind").notNull(),
    inputFingerprint: text("inputFingerprint").notNull(),
    state: text("state").notNull().default("started"),
    result: jsonb("result"),
    error: text("error"),
    startedAt: timestamp("startedAt", { mode: "date" }).notNull().defaultNow(),
    completedAt: timestamp("completedAt", { mode: "date" }),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["RunOperation", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }),
    uniqueIndex("RunOperation_run_operation_key").on(
      table.runId,
      table.operationId,
    ),
    index("RunOperation_run_state_idx").on(table.runId, table.state, table.id),
    index("RunOperation_mail_outcome_email_idx")
      .on(
        sql`(${table.result} #>> '{target,entityId}')`,
        table.completedAt.desc(),
      )
      .where(
        sql`${table.kind} = 'target_outcome' AND (${table.result}->'mailOutcome') IS NOT NULL`,
      ),
    index("RunOperation_completed_target_idx")
      .on(
        sql`left(${table.result} #>> '{target,entityId}', 64)`,
        sql`left(${table.result} #>> '{target,entityKind}', 64)`,
        table.runId,
      )
      .where(
        sql`${table.kind} = 'target_outcome' AND ${table.state} = ${sqlEnumConstant(runOperationState, "completed")}`,
      ),
    index("RunOperation_claim_email_message_idx")
      .on(sql`(${table.result} #>> '{email,messageId}')`)
      .where(
        sql`${table.kind} = 'claim_next_work' AND ${table.state} = ${sqlEnumConstant(runOperationState, "completed")}`,
      ),
    index("RunOperation_mail_attempt_message_idx")
      .on(sql`md5(${table.result} #>> '{source,messageId}')`)
      .where(sql`${table.kind} = 'mail_extraction_attempt'`),
    uniqueIndex("RunOperation_mail_outcome_id_key")
      .on(sql`(${table.result} #>> '{mailOutcome,id}')`)
      .where(
        sql`${table.kind} = 'target_outcome' AND (${table.result}->'mailOutcome') IS NOT NULL`,
      ),
    check(
      "RunOperation_state_check",
      sql`${table.state} IN (${sqlEnumList(runOperationState)})`,
    ),
  ],
);

export const photoGroupProposal = pgTable(
  "PhotoGroupProposal",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    runId: uuid("runId").notNull().$type<RunId>(),
    groupKey: text("groupKey").notNull(),
    state: text("state")
      .notNull()
      .$type<"proposed" | "committed" | "discarded">()
      .default("proposed"),
    images: jsonb("images")
      .notNull()
      .$type<{ imageId: ImageId; purpose: "item" | "label" }[]>()
      .default(sql`'[]'::jsonb`),
    skip: jsonb("skip")
      .notNull()
      .$type<{ imageId: ImageId; reason: string }[]>()
      .default(sql`'[]'::jsonb`),
    productKind: text("productKind").notNull().$type<"existing" | "create">(),
    productId: uuid("productId").$type<ProductId>(),
    productCreate:
      jsonb("productCreate").$type<CommitPhotoGroupProductCreate>(),
    sourceManufacturer: text("sourceManufacturer"),
    productCreateBrandId: uuid("productCreateBrandId").$type<VendorId>(),
    productCreateCategoryId: uuid(
      "productCreateCategoryId",
    ).$type<ProductCategoryId>(),
    inventoryLocationId: uuid("inventoryLocationId").$type<LocationId>(),
    inventory: jsonb("inventory").$type<PhotoGroupStoredInventory>(),
    inventoryOwnerPartyId: uuid("inventoryOwnerPartyId").$type<LedgerPartyId>(),
    evidence: text("evidence"),
    review: jsonb("review").$type<PhotoGroupReview>(),
    origin: text("origin").$type<PhotoGroupProposalOrigin>(),
    conflictProductIds: jsonb("conflictProductIds").$type<string[]>(),
    lastError: text("lastError"),
    committedAt: timestamp("committedAt", { mode: "date" }),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["PhotoGroupProposal", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }),
    foreignKey({
      name: [
        "PhotoGroupProposal",
        "productId",
        getTableName(product),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.productId],
      foreignColumns: [product.id],
    }),
    foreignKey({
      name: [
        "PhotoGroupProposal",
        "productCreateBrandId",
        getTableName(vendor),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.productCreateBrandId],
      foreignColumns: [vendor.id],
    }),
    foreignKey({
      name: [
        "PhotoGroupProposal",
        "inventoryLocationId",
        getTableName(location),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.inventoryLocationId],
      foreignColumns: [location.id],
    }),
    foreignKey({
      name: [
        "PhotoGroupProposal",
        "inventoryOwnerPartyId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.inventoryOwnerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("PhotoGroupProposal_run_group_key").on(
      table.runId,
      table.groupKey,
    ),
    index("PhotoGroupProposal_product_idx").on(table.productId),
    index("PhotoGroupProposal_location_idx").on(table.inventoryLocationId),
    check(
      "PhotoGroupProposal_state_check",
      sql`${table.state} IN (${sqlEnumList(photoGroupProposalState)})`,
    ),
    check(
      "PhotoGroupProposal_product_kind_check",
      sql`${table.productKind} IN (${sqlEnumList(photoGroupProductKind)})`,
    ),
    check(
      "PhotoGroupProposal_origin_check",
      sql`${table.origin} IS NULL OR ${table.origin} IN (${sqlEnumList(photoGroupProposalOrigin)})`,
    ),
    foreignKey({
      name: "PhotoGroupProposal_productCreateCategoryId_fk",
      columns: [table.productCreateCategoryId],
      foreignColumns: [productCategory.id],
    }),
  ],
);

export const runControlEvent = pgTable(
  "RunControlEvent",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    runId: uuid("runId").notNull().$type<EntityId<"run">>(),
    action: text("action").notNull(),
    controllerUserId: text("controllerUserId").notNull().$type<UserId>(),
    controllerName: text("controllerName").notNull(),
    controllerEmail: text("controllerEmail").notNull(),
    controllerLedgerPartyId: uuid("controllerLedgerPartyId")
      .notNull()
      .$type<LedgerPartyId>(),
    controllerLedgerPartyShortcode: text(
      "controllerLedgerPartyShortcode",
    ).notNull(),
    controllerLedgerPartyName: text("controllerLedgerPartyName").notNull(),
    controllerLedgerPartyKind: text("controllerLedgerPartyKind").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["RunControlEvent", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }),
    index("RunControlEvent_run_created_idx").on(table.runId, table.createdAt),
    check(
      "RunControlEvent_action_check",
      sql`${table.action} IN (${sqlEnumList(runControlActionStored)})`,
    ),
  ],
);

export const runPushRegistration = pgTable(
  "RunPushRegistration",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    runId: uuid("runId").notNull().$type<RunId>(),
    deviceId: uuid("deviceId").notNull().$type<DeviceId>(),
    kind: text("kind").notNull().$type<RunPushKind>(),
    pushToken: text("pushToken").notNull(),
    apnsEnvironment: text("apnsEnvironment").notNull().$type<ApnsEnvironment>(),
    appIdentity: text("appIdentity").notNull().$type<PhotoRunPushAppIdentity>(),
    lastStateKey: text("lastStateKey"),
    lastSentAt: timestamp("lastSentAt", { mode: "date" }),
    lastError: text("lastError"),
    endedAt: timestamp("endedAt", { mode: "date" }),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["RunPushRegistration", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }).onDelete("cascade"),
    foreignKey({
      name: [
        "RunPushRegistration",
        "deviceId",
        getTableName(device),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.deviceId],
      foreignColumns: [device.id],
    }).onDelete("cascade"),
    uniqueIndex("RunPushRegistration_run_device_kind_key").on(
      table.runId,
      table.deviceId,
      table.kind,
    ),
    index("RunPushRegistration_device_idx").on(table.deviceId),
    check(
      "RunPushRegistration_kind_check",
      sql`${table.kind} IN (${sqlEnumList(runPushKind)})`,
    ),
    check(
      "RunPushRegistration_environment_check",
      sql`${table.apnsEnvironment} IN (${sqlEnumList(apnsEnvironment)})`,
    ),
    check(
      "RunPushRegistration_app_identity_check",
      sql`${table.appIdentity} IN (${sqlEnumList(photoRunPushAppIdentity)})`,
    ),
  ],
);

export const runStep = pgTable(
  "RunStep",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    runId: uuid("runId").notNull().$type<RunId>(),
    key: text("key").notNull(),
    label: text("label").notNull(),
    position: integer("position").notNull(),
    state: text("state").notNull().$type<RunStepState>().default("queued"),
    found: integer("found").notNull().default(0),
    done: integer("done").notNull().default(0),
    failed: integer("failed").notNull().default(0),
    skipped: integer("skipped").notNull().default(0),
    pages: integer("pages").notNull().default(0),
    cursor: jsonb("cursor"),
    pausedReason: text("pausedReason"),
    pausedUntil: timestamp("pausedUntil", { mode: "date" }),
    errors: jsonb("errors")
      .notNull()
      .$type<RunStepError[]>()
      .default(sql`'[]'::jsonb`),
    meta: jsonb("meta").$type<RunStepMeta>(),
    startedAt: timestamp("startedAt", { mode: "date" }),
    endedAt: timestamp("endedAt", { mode: "date" }),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["RunStep", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }).onDelete("cascade"),
    uniqueIndex("RunStep_run_key").on(table.runId, table.key),
    check(
      "RunStep_state_check",
      sql`${table.state} IN (${sqlEnumList(runStepState)})`,
    ),
    check(
      "RunStep_counts_check",
      sql`${table.found} >= 0 AND ${table.done} >= 0 AND ${table.failed} >= 0 AND ${table.skipped} >= 0 AND ${table.pages} >= 0`,
    ),
  ],
);

export const deviceAlertDelivery = pgTable(
  "DeviceAlertDelivery",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    deviceId: uuid("deviceId").notNull().$type<DeviceId>(),
    auditId: uuid("auditId").notNull(),
    creationKey: text("creationKey").notNull(),
    registration: uuid("registration").notNull(),
    batchId: uuid("batchId"),
    claimToken: uuid("claimToken"),
    availableAt: timestamp("availableAt", { mode: "date" })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    acceptedAt: timestamp("acceptedAt", { mode: "date" }),
    lastError: text("lastError"),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "DeviceAlertDelivery",
        "deviceId",
        getTableName(device),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.deviceId],
      foreignColumns: [device.id],
    }).onDelete("cascade"),
    uniqueIndex("DeviceAlertDelivery_device_creation_key").on(
      table.deviceId,
      table.creationKey,
    ),
    index("DeviceAlertDelivery_pending_idx")
      .on(table.availableAt)
      .where(sql`"acceptedAt" IS NULL`),
  ],
);

export const suggestionTable = pgTable(
  "Suggestion",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    publicationKey: text("publicationKey").notNull(),
    family: text("family").notNull().$type<SuggestionFamily>(),
    subject: jsonb("subject").notNull().$type<SuggestionSubject>(),
    judgment: jsonb("judgment").notNull(),
    producer: jsonb("producer").$type<SuggestionProducer>(),
    evidence: jsonb("evidence"),
    decisions: jsonb("decisions")
      .notNull()
      .$type<SuggestionDecision[]>()
      .default(sql`'[]'::jsonb`),
    runId: uuid("runId").$type<EntityId<"run">>(),
    ledgerPartyId: uuid("ledgerPartyId").$type<EntityId<"ledgerParty">>(),
    entity: text("entity").notNull(),
    recordId: uuid("recordId"),
    field: text("field").notNull().default(""),
    financeReviewFingerprint: text("financeReviewFingerprint"),
    evaluationId: uuid("evaluationId"),
    provenance: jsonb("provenance").$type<AiProvenance>(),
    acceptanceReceipt:
      jsonb("acceptanceReceipt").$type<SuggestionAcceptanceReceipt>(),
    supersessionReceipt: jsonb(
      "supersessionReceipt",
    ).$type<SuggestionSupersessionReceipt>(),
    currentValue: jsonb("currentValue"),
    suggestedValue: jsonb("suggestedValue")
      .notNull()
      .default(sql`'null'::jsonb`),
    confidence: real("confidence").notNull().default(0),
    runnerUpValue: jsonb("runnerUpValue"),
    runnerUpConfidence: real("runnerUpConfidence"),
    model: text("model").notNull().default("unknown"),
    kind: text("kind").notNull().default("addition"),
    status: text("status")
      .notNull()
      .default(sqlEnumConstant(suggestionStatus, "pending")),
    correctValue: jsonb("correctValue"),
    data: jsonb("data")
      .notNull()
      .default(sql`'{}'::jsonb`),
    fingerprint: text("fingerprint"),
    confirmedValue: jsonb("confirmedValue").$type<SuggestionCorrection>(),
    suppression: jsonb("suppression").$type<SuggestionSuppression>(),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["Suggestion", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }).onDelete("set null"),
    foreignKey({
      name: [
        "Suggestion",
        "ledgerPartyId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("Suggestion_publication_key").on(table.publicationKey),
    index("Suggestion_family_active_idx").on(
      table.family,
      table.active,
      table.status,
    ),
    index("Suggestion_run_status_idx").on(table.runId, table.status),
    index("Suggestion_member_decision_idx")
      .on(table.entity, table.recordId)
      .where(
        sql`${table.status} = ${sqlEnumConstant(suggestionStatus, "superseded")} AND ${table.decisions} <> '[]'::jsonb`,
      ),
    index("Suggestion_active_suppression_idx")
      .on(table.entity, table.recordId)
      .where(sql`${table.active} AND ${table.suppression} IS NOT NULL`),
    index("Suggestion_ledger_party_idx").on(
      table.ledgerPartyId,
      table.family,
      table.status,
    ),
    index("Suggestion_evaluation_idx").on(table.evaluationId),
    index("Suggestion_entity_field_status_idx").on(
      table.entity,
      table.field,
      table.status,
    ),
    index("Suggestion_entity_record_status_idx").on(
      table.entity,
      table.recordId,
      table.status,
    ),
    index("Suggestion_active_value_status_idx")
      .on(table.status, sql`md5(${table.suggestedValue} #>> '{}')`)
      .where(sql`${table.active}`),
    index("Suggestion_served_other_id_idx")
      .on(sql`md5(${table.subject}->>'otherId')`)
      .where(sql`(${table.subject}->>'otherId') IS NOT NULL`),
    index("Suggestion_served_source_ref_idx")
      .on(
        sql`md5(${table.judgment} #>> '{create,sourceRef,source}')`,
        sql`md5(${table.judgment} #>> '{create,sourceRef,externalId}')`,
      )
      .where(
        sql`(${table.judgment} #>> '{create,sourceRef,source}') IS NOT NULL AND (${table.judgment} #>> '{create,sourceRef,externalId}') IS NOT NULL`,
      ),
    index("Suggestion_reference_records_idx").using(
      "gin",
      sql`(${table.evidence}->'records')`,
    ),
    check(
      "Suggestion_domain_owned_family_check",
      sql`${table.family} NOT IN (${sqlEnumList(emailEvidenceKind, ["email_relevance", "email_link", "mail_import_outcome"])})`,
    ),
    check(
      "Suggestion_kind_check",
      sql`${table.kind} IN (${sqlEnumList(suggestionKind)})`,
    ),
    check(
      "Suggestion_status_check",
      sql`${table.status} IN (${sqlEnumList(suggestionStatusStored)})`,
    ),
    check(
      "Suggestion_confidence_check",
      sql`${table.confidence} BETWEEN 0 AND 1`,
    ),
  ],
);
