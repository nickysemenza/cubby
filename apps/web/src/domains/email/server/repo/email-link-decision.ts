import type {
  EmailLinkProposer,
  EmailPurchaseDecisionValue,
} from "@cubby/schemas/email-fields";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import type { SuggestionProducer } from "@cubby/schemas/suggestion";
import {
  boolean,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/** Decoders for the named SQL projection. No physical table backs this shape. */
export const emailLinkProjection = pgTable("EmailPurchaseDecision", {
  id: uuid("id").notNull(),
  eventId: uuid("eventId").notNull(),
  purchaseId: uuid("purchaseId").notNull().$type<PurchaseId>(),
  decision: text("decision").notNull().$type<EmailPurchaseDecisionValue>(),
  evidenceChecksum: text("evidenceChecksum").notNull(),
  decidedByUserId: text("decidedByUserId").notNull(),
  proposedBy: text("proposedBy").$type<EmailLinkProposer>(),
  authority: text("authority").notNull(),
  status: text("status").notNull(),
  active: boolean("active").notNull(),
  emailId: uuid("emailId"),
  originalId: uuid("originalId").notNull(),
  producer: jsonb("producer").$type<SuggestionProducer>(),
  createdAt: timestamp("createdAt", { mode: "date" }).notNull(),
  updatedAt: timestamp("updatedAt", { mode: "date" }).notNull(),
});

type Decision = typeof emailLinkProjection.$inferSelect;

export const emailLinkSubject = (
  row: Pick<
    Decision,
    "emailId" | "originalId" | "eventId" | "purchaseId" | "evidenceChecksum"
  >,
) => ({
  kind: "email_link" as const,
  entity: "email" as const,
  recordId: row.emailId,
  originalId: row.originalId,
  eventId: row.eventId,
  purchaseId: row.purchaseId,
  checksum: row.evidenceChecksum,
});
