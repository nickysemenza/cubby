import type { AiProvenance } from "@cubby/schemas/ai-evaluation";
import type { EmailCandidatePreview } from "@cubby/schemas/email-candidates";
import type {
  EmailClassificationApplication,
  EmailClassificationConflict,
  EmailClassificationOperation,
  EmailClassificationPublicationEvidence,
} from "@cubby/schemas/email-observations";
import type {
  EntityId,
  LedgerPartyId,
  VendorId,
} from "@cubby/schemas/identifiers";
import {
  mailboxClassification,
  mailboxClassificationStage,
  type MailboxClassification,
  type MailboxClassificationStage,
  type MailboxCoverage,
} from "@cubby/schemas/mailbox-research";
import { sql, getTableName } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  boolean,
  check,
  doublePrecision,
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

import { sqlEnumList } from "../sql-enum";

const emailClassificationOperation = z.enum([
  "mailbox-triage",
  "mailbox-relevance",
]);
const emailClassificationApplication = z.enum([
  "observed",
  "applied",
  "unverified",
]);
import {
  email,
  image,
  ledgerParty,
  run,
  vendor,
} from "~/server/generated/entity-table-definitions.gen";

import { aiUsage } from "../retained-tables";

export const emailCandidateObservation = pgTable(
  "EmailCandidateObservation",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    emailId: uuid("emailId").notNull().$type<EntityId<"email">>(),
    runId: uuid("runId").$type<EntityId<"run">>(),
    preview: jsonb("preview").notNull().$type<EmailCandidatePreview>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "EmailCandidateObservation",
        "emailId",
        getTableName(email),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.emailId],
      foreignColumns: [email.id],
    }),
    foreignKey({
      name: [
        "EmailCandidateObservation",
        "runId",
        getTableName(run),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }),
    // The latest candidate observation per Email; also serves emailId-only probes.
    index("EmailCandidateObservation_email_created_idx").on(
      table.emailId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
  ],
);

export const emailClassificationObservation = pgTable(
  "EmailClassificationObservation",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    emailId: uuid("emailId").notNull().$type<EntityId<"email">>(),
    runId: uuid("runId").$type<EntityId<"run">>(),
    checksum: text("checksum"),
    classification: text("classification")
      .notNull()
      .$type<MailboxClassification>(),
    stage: text("stage").$type<MailboxClassificationStage>(),
    reason: text("reason"),
    classificationVersion: text("classificationVersion"),
    model: text("model"),
    promptVersion: text("promptVersion"),
    operation: text("operation").$type<EmailClassificationOperation>(),
    usageId: uuid("usageId"),
    provenance: jsonb("provenance").$type<AiProvenance>(),
    evaluationId: uuid("evaluationId"),
    conflict: jsonb("conflict").$type<EmailClassificationConflict>(),
    application: text("application")
      .notNull()
      .$type<EmailClassificationApplication>()
      .default("observed"),
    publication:
      jsonb("publication").$type<EmailClassificationPublicationEvidence>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "EmailClassificationObservation",
        "emailId",
        getTableName(email),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.emailId],
      foreignColumns: [email.id],
    }),
    foreignKey({
      name: [
        "EmailClassificationObservation",
        "runId",
        getTableName(run),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }),
    foreignKey({
      name: [
        "EmailClassificationObservation",
        "usageId",
        getTableName(aiUsage),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.usageId],
      foreignColumns: [aiUsage.id],
    }).onDelete("set null"),
    index("EmailClassificationObservation_email_idx").on(table.emailId),
    // A Run's classification observations in creation order.
    index("EmailClassificationObservation_runId_createdAt_idx")
      .on(table.runId, table.createdAt, table.id)
      .where(sql`${table.runId} IS NOT NULL`),
    index("EmailClassificationObservation_evaluation_idx").on(
      table.evaluationId,
    ),
    index("EmailClassificationObservation_usageId_idx")
      .on(table.usageId)
      .where(sql`${table.usageId} IS NOT NULL`),
    check(
      "EmailClassificationObservation_operation_check",
      sql`${table.operation} IN (${sqlEnumList(emailClassificationOperation)})`,
    ),
    check(
      "EmailClassificationObservation_classification_check",
      sql`${table.classification} IN (${sqlEnumList(mailboxClassification)})`,
    ),
    check(
      "EmailClassificationObservation_stage_check",
      sql`${table.stage} IN (${sqlEnumList(mailboxClassificationStage)})`,
    ),
    check(
      "EmailClassificationObservation_application_check",
      sql`${table.application} IN (${sqlEnumList(emailClassificationApplication)})`,
    ),
  ],
);

export const emailRetrievalFailure = pgTable(
  "EmailRetrievalFailure",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    emailId: uuid("emailId").notNull().$type<EntityId<"email">>(),
    runId: uuid("runId").$type<EntityId<"run">>(),
    httpStatus: integer("httpStatus"),
    error: text("error").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "EmailRetrievalFailure",
        "emailId",
        getTableName(email),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.emailId],
      foreignColumns: [email.id],
    }),
    foreignKey({
      name: ["EmailRetrievalFailure", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }),
    index("EmailRetrievalFailure_email_idx").on(table.emailId),
    check(
      "EmailRetrievalFailure_httpStatus_check",
      sql`${table.httpStatus} BETWEEN 100 AND 599`,
    ),
  ],
);

export const mailboxCursor = pgTable(
  "MailboxCursor",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    provider: text("provider").notNull().default("gmail"),
    mailboxId: text("mailboxId").notNull(),
    coverage: jsonb("coverage").$type<MailboxCoverage>(),
    historyId: text("historyId"),
    lastPolledAt: timestamp("lastPolledAt", { mode: "date" }),
    admissionVersion: integer("admissionVersion").notNull().default(0),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "MailboxCursor",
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
    uniqueIndex("MailboxCursor_party_provider_mailbox_key").on(
      table.ledgerPartyId,
      table.provider,
      table.mailboxId,
    ),
  ],
);

export const orderMail = pgTable(
  "OrderMail",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    vendorId: uuid("vendorId").$type<VendorId>(),
    rawChecksum: text("rawChecksum").notNull(),
    /** R2 object key (`order-mail-content/<id>/<attemptId>.json.gz`) for retained content. */
    contentObjectKey: text("contentObjectKey"),
    /** Retired R2 content keys awaiting post-commit deletion (durable retry receipt). */
    pendingDeleteKeys: text("pendingDeleteKeys")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    hasRetainedText: boolean("hasRetainedText").notNull().default(false),
    hasRetainedBody: boolean("hasRetainedBody").notNull().default(false),
    /** Compact attribution headers kept inline so disposed shells preserve header provenance. */
    headers: jsonb("headers").$type<Record<string, string>>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "OrderMail",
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
    foreignKey({
      name: ["OrderMail", "vendorId", getTableName(vendor), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.vendorId],
      foreignColumns: [vendor.id],
    }),
    uniqueIndex("OrderMail_contentObjectKey_key")
      .on(table.contentObjectKey)
      .where(sql`${table.contentObjectKey} IS NOT NULL`),
    index("OrderMail_pendingDeleteKeys_idx")
      .on(table.createdAt, table.id)
      .where(sql`cardinality(${table.pendingDeleteKeys}) > 0`),
  ],
);

export const orderMailEvent = pgTable(
  "OrderMailEvent",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    orderMailId: uuid("orderMailId").notNull(),
    event: text("event").notNull(),
    orderId: text("orderId"),
    amount: doublePrecision("amount"),
    currency: text("currency"),
    occurredAt: timestamp("occurredAt", { mode: "date" }),
    sourceKey: text("sourceKey").notNull(),
    payload: jsonb("payload")
      .notNull()
      .default(sql`'{}'::jsonb`),
    supersededAt: timestamp("supersededAt", { mode: "date" }),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "OrderMailEvent",
        "orderMailId",
        getTableName(orderMail),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.orderMailId],
      foreignColumns: [orderMail.id],
    }),
    uniqueIndex("OrderMailEvent_source_key").on(
      table.orderMailId,
      table.sourceKey,
    ),
    index("OrderMailEvent_order_idx").on(table.orderId),
  ],
);

export const orderMailAttachment = pgTable(
  "OrderMailAttachment",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    orderMailId: uuid("orderMailId").notNull(),
    providerAttachmentId: text("providerAttachmentId").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mimeType").notNull(),
    checksum: text("checksum").notNull(),
    pendingObjectKey: text("pendingObjectKey"),
    pendingDeleteKeys: text("pendingDeleteKeys")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    imageId: uuid("imageId").$type<EntityId<"image">>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "OrderMailAttachment",
        "orderMailId",
        getTableName(orderMail),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.orderMailId],
      foreignColumns: [orderMail.id],
    }),
    foreignKey({
      name: ["OrderMailAttachment", "imageId", getTableName(image), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.imageId],
      foreignColumns: [image.id],
    }),
    uniqueIndex("OrderMailAttachment_provider_key").on(
      table.orderMailId,
      table.providerAttachmentId,
    ),
  ],
);
