import type { ActivityExecutor } from "@cubby/schemas/activity";
import {
  appleAppIdentity,
  deliveryActivityState,
  type AppleAppIdentity,
  type DeliveryActivityState,
} from "@cubby/schemas/device-fields";
import { mailImportQuestion } from "@cubby/schemas/email-fields";
import type { EntityId } from "@cubby/schemas/identifiers";
import type {
  DeviceInstallId,
  ImageId,
  LedgerPartyId,
  LocationId,
  ProductCategoryId,
  ProductId,
  RunId,
  UserId,
  VendorId,
} from "@cubby/schemas/identifiers";
import type { ProductImagePurpose } from "@cubby/schemas/image-summary";
import {
  apnsEnvironment,
  photoGroupProposalOrigin,
  photoGroupProposalState,
  runPushKind,
  runTargetDeviceWorkState,
  type ApnsEnvironment,
  type CommitPhotoGroupProductCreate,
  type PhotoGroupProposalOrigin,
  type PhotoGroupReview,
  type PhotoGroupStoredInventory,
  type PhotoRunImageCommitReceipt,
  type PhotoRunImageOutcome,
  type RunPushKind,
  type RunTargetDeviceWorkState,
} from "@cubby/schemas/photo-import-run";
import {
  runTargetState,
  type RunTargetState,
} from "@cubby/schemas/purchase-import";
import type { RunControlAction } from "@cubby/schemas/run-fields";
import {
  runStepState,
  type RunStepError,
  type RunStepMeta,
  type RunStepState,
} from "@cubby/schemas/run-step";
import { type SQL, sql, getTableName } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";

import { baseTimestamps, pkUuid } from "~/server/db/schema-primitives";
import {
  deviceInstall,
  image,
  ledgerParty,
  location,
  product,
  productCategory,
  run,
  vendor,
} from "~/server/generated/entity-table-definitions.gen";

import { sqlEnumConstant, sqlEnumList } from "../sql-enum";

const photoRunImageOutcome = z.enum(["attached", "skipped"]);
const runOperationState = z.enum(["started", "completed", "failed"]);
const photoGroupProductKind = z.enum(["existing", "create"]);
/**
 * Compile-time guard: every wire `RunControlAction` except `restart` (which
 * spawns a successor Run without writing a `RunControlEvent`) must remain in
 * `RunControlEvent_action_check`.
 */
function storedRunControlActions<
  Schema extends z.ZodEnum<
    Record<Exclude<RunControlAction, "restart">, string>
  >,
>(schema: Schema): Schema {
  return schema;
}

// Stored CHECK lists retain `prompt` (written by the agent proxy).
const runControlActionStored = storedRunControlActions(
  z.enum([
    "prompt",
    "pause",
    "resume",
    "cancel",
    "retry",
    "retry_dispatch",
    "wake_now",
    "retry_failed_slice",
  ]),
);

export const photoRunImage = pgTable(
  "PhotoRunImage",
  {
    id: pkUuid(),
    runId: uuid("runId").notNull().$type<RunId>(),
    imageId: uuid("imageId").notNull().$type<ImageId>(),
    workKey: text("workKey").notNull().default(""),
    position: integer("position"),
    state: text("state").notNull().$type<RunTargetState>().default("pending"),
    targetFingerprint: text("targetFingerprint").notNull(),
    outcome: text("outcome").$type<PhotoRunImageOutcome>(),
    skipReason: text("skipReason"),
    commitReceipt: jsonb("commitReceipt").$type<PhotoRunImageCommitReceipt>(),
    completedAt: timestamp("completedAt", { mode: "date" }),
    deviceWorkState: text("deviceWorkState").$type<RunTargetDeviceWorkState>(),
    deviceWorkAttempts: integer("deviceWorkAttempts").notNull().default(0),
    deviceWorkError: text("deviceWorkError"),
    deviceWorkUpdatedAt: timestamp("deviceWorkUpdatedAt", { mode: "date" }),
    ...baseTimestamps(),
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
      sql`${table.state} IN (${sqlEnumList(runTargetState)})`,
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
    id: pkUuid(),
    executor: jsonb("executor").$type<ActivityExecutor>(),
    runId: uuid("runId").notNull().$type<EntityId<"run">>(),
    operationId: text("operationId").notNull(),
    kind: text("kind").notNull(),
    inputFingerprint: text("inputFingerprint").notNull(),
    state: text("state").notNull().default("started"),
    result: jsonb("result"),
    /** Typed target entity id extracted from `result.target.entityId`. */
    targetEntityId: uuid("targetEntityId").generatedAlwaysAs(
      (): SQL =>
        sql`CASE WHEN "result" IS NOT NULL AND jsonb_typeof("result") = 'object' AND ("result" #>> '{target,entityId}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN ("result" #>> '{target,entityId}')::uuid ELSE NULL END`,
    ),
    /** Typed target entity kind extracted from `result.target.entityKind`. */
    targetEntityKind: text("targetEntityKind").generatedAlwaysAs(
      (): SQL =>
        sql`CASE WHEN "result" IS NOT NULL AND jsonb_typeof("result") = 'object' THEN NULLIF("result" #>> '{target,entityKind}', '') ELSE NULL END`,
    ),
    /** True when `result.mailOutcome` is present; supports compact partial index scans. */
    hasMailOutcome: boolean("hasMailOutcome")
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`CASE WHEN "result" IS NOT NULL AND jsonb_typeof("result") = 'object' THEN ("result" ? 'mailOutcome') AND jsonb_typeof("result" -> 'mailOutcome') <> 'null' ELSE false END`,
      ),
    error: text("error"),
    startedAt: timestamp("startedAt", { mode: "date" }).notNull().defaultNow(),
    completedAt: timestamp("completedAt", { mode: "date" }),
    ...baseTimestamps(),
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
    index("RunOperation_mail_outcome_target_idx")
      .on(table.targetEntityId, table.completedAt.desc(), table.id.desc())
      .where(
        sql`${table.kind} = 'target_outcome' AND ${table.hasMailOutcome} = true AND ${table.targetEntityId} IS NOT NULL`,
      ),
    // The few mail outcomes that asked who bought an order: the Emails a
    // standing purchaser change can reach (emailState's dependent rule).
    index("RunOperation_mail_purchaser_outcome_idx")
      .on(table.targetEntityId)
      .where(
        sql`${table.kind} = 'target_outcome' AND ${table.targetEntityId} IS NOT NULL AND (${table.result} #> '{mailOutcome,purchaserGroup}' IS NOT NULL OR ${table.result} #>> '{mailOutcome,judgment,question}' = ${sqlEnumConstant(mailImportQuestion, "purchaser")})`,
      ),
    index("RunOperation_completed_target_typed_idx")
      .on(
        table.targetEntityKind,
        table.targetEntityId,
        table.runId,
        table.completedAt.desc(),
        table.id.desc(),
      )
      .where(
        sql`${table.kind} = 'target_outcome' AND ${table.state} = ${sqlEnumConstant(runOperationState, "completed")} AND ${table.targetEntityId} IS NOT NULL`,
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
        sql`${table.kind} = 'target_outcome' AND ${table.hasMailOutcome} = true`,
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
    id: pkUuid(),
    runId: uuid("runId").notNull().$type<RunId>(),
    groupKey: text("groupKey").notNull(),
    state: text("state")
      .notNull()
      .$type<"proposed" | "committed" | "discarded">()
      .default("proposed"),
    images: jsonb("images")
      .notNull()
      .$type<{ imageId: ImageId; purpose: ProductImagePurpose }[]>()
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
    ...baseTimestamps(),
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
    id: pkUuid(),
    runId: uuid("runId").notNull().$type<EntityId<"run">>(),
    action: text("action").notNull(),
    controllerUserId: text("controllerUserId").notNull().$type<UserId>(),
    controllerName: text("controllerName").notNull(),
    controllerEmail: text("controllerEmail"),
    controllerLedgerPartyId: uuid(
      "controllerLedgerPartyId",
    ).$type<LedgerPartyId>(),
    controllerLedgerPartyShortcode: text("controllerLedgerPartyShortcode"),
    controllerLedgerPartyName: text("controllerLedgerPartyName"),
    controllerLedgerPartyKind: text("controllerLedgerPartyKind"),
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
    id: pkUuid(),
    runId: uuid("runId").notNull().$type<RunId>(),
    deviceId: uuid("deviceId").notNull().$type<DeviceInstallId>(),
    kind: text("kind").notNull().$type<RunPushKind>(),
    pushToken: text("pushToken").notNull(),
    apnsEnvironment: text("apnsEnvironment").notNull().$type<ApnsEnvironment>(),
    appIdentity: text("appIdentity").notNull().$type<AppleAppIdentity>(),
    lastStateKey: text("lastStateKey"),
    lastSentAt: timestamp("lastSentAt", { mode: "date" }),
    lastError: text("lastError"),
    endedAt: timestamp("endedAt", { mode: "date" }),
    ...baseTimestamps(),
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
        getTableName(deviceInstall),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.deviceId],
      foreignColumns: [deviceInstall.id],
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
      sql`${table.appIdentity} IN (${sqlEnumList(appleAppIdentity)})`,
    ),
  ],
);

export const runStep = pgTable(
  "RunStep",
  {
    id: pkUuid(),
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
    ...baseTimestamps(),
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
    id: pkUuid(),
    deviceId: uuid("deviceId").notNull().$type<DeviceInstallId>(),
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
        getTableName(deviceInstall),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.deviceId],
      foreignColumns: [deviceInstall.id],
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

/**
 * Per-install ActivityKit push tokens and lifecycle state for the consolidated
 * delivery Live Activity. Keyed 1:1 by `DeviceInstall.id`, independent of
 * standard `UNUserNotificationCenter` alert permission.
 */
export const deliveryLiveActivityRegistration = pgTable(
  "DeliveryLiveActivityRegistration",
  {
    id: pkUuid(),
    deviceId: uuid("deviceId").notNull().$type<DeviceInstallId>(),
    userId: text("userId").notNull(),
    sessionId: text("sessionId").notNull(),
    generation: uuid("generation").notNull(),
    apnsEnvironment: text("apnsEnvironment").notNull().$type<ApnsEnvironment>(),
    appIdentity: text("appIdentity").notNull().$type<AppleAppIdentity>(),
    pushToStartToken: text("pushToStartToken"),
    activityToken: text("activityToken"),
    activitySessionId: text("activitySessionId"),
    activityState: text("activityState")
      .notNull()
      .$type<DeliveryActivityState>()
      .default("idle"),
    /** Recent sessions the device reported over, newest last; their late reports are ignored. */
    retiredSessionIds: text("retiredSessionIds")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    startRequestedAt: timestamp("startRequestedAt", { mode: "date" }),
    dismissedStateKey: text("dismissedStateKey"),
    lastStateKey: text("lastStateKey"),
    lastSentAt: timestamp("lastSentAt", { mode: "date" }),
    lastError: text("lastError"),
    nextAttemptAt: timestamp("nextAttemptAt", { mode: "date" }),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "DeliveryLiveActivityRegistration",
        "deviceId",
        getTableName(deviceInstall),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.deviceId],
      foreignColumns: [deviceInstall.id],
    }).onDelete("cascade"),
    uniqueIndex("DeliveryLiveActivityRegistration_device_key").on(
      table.deviceId,
    ),
    index("DeliveryLiveActivityRegistration_next_attempt_idx")
      .on(table.nextAttemptAt)
      .where(sql`"nextAttemptAt" IS NOT NULL`),
    check(
      "DeliveryLiveActivityRegistration_state_check",
      sql`${table.activityState} IN (${sqlEnumList(deliveryActivityState)})`,
    ),
    check(
      "DeliveryLiveActivityRegistration_environment_check",
      sql`${table.apnsEnvironment} IN (${sqlEnumList(apnsEnvironment)})`,
    ),
    check(
      "DeliveryLiveActivityRegistration_app_identity_check",
      sql`${table.appIdentity} IN (${sqlEnumList(appleAppIdentity)})`,
    ),
  ],
);
