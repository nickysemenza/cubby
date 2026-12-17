import type {
  emailLinkEvidenceKind,
  EmailLinkProposer,
} from "@cubby/schemas/email-fields";
import type { EmailId, PurchaseId } from "@cubby/schemas/identifiers";
import {
  boolean,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { z } from "zod";

import { entityIdentity } from "~/server/db/entity-identity-schema";
import { pkUuid } from "~/server/db/schema-primitives";

type EmailLinkEvidenceKind = z.infer<typeof emailLinkEvidenceKind>;

/**
 * Relational projection of every evidence link connecting an Email to a
 * Purchase (accepted import sources, reviewed decisions, shipment links, and
 * reconciled suggestions). Replaces `EmailReadSnapshot.relationshipFacts` JSONB
 * laterals and the live `CROSS JOIN LATERAL Purchase` suggestion fallback.
 */
export const emailPurchaseLink = pgTable(
  "EmailPurchaseLink",
  {
    id: pkUuid(),
    emailId: uuid("emailId")
      .notNull()
      .$type<EmailId>()
      .references(() => entityIdentity.id, { onDelete: "cascade" }),
    purchaseId: uuid("purchaseId")
      .notNull()
      .$type<PurchaseId>()
      .references(() => entityIdentity.id, { onDelete: "cascade" }),
    kind: text("kind").$type<EmailLinkEvidenceKind>().notNull(),
    sourceOrderId: uuid("sourceOrderId"),
    eventId: uuid("eventId"),
    decisionId: uuid("decisionId"),
    source: text("source").$type<EmailLinkProposer | null>(),
    acceptedAt: timestamp("acceptedAt", { mode: "date" }),
    changed: boolean("changed").notNull().default(false),
    ownerEligible: boolean("ownerEligible").notNull().default(true),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("EmailPurchaseLink_email_kind_idx").on(table.emailId, table.kind),
    index("EmailPurchaseLink_purchase_kind_email_idx").on(
      table.purchaseId,
      table.kind,
      table.emailId,
    ),
  ],
);

/**
 * Normalized tracking numbers extracted from `"Email"."trackingKeys"`, kept in
 * sync synchronously by trigger so ShopOrder and Shipment matching probe by
 * btree index instead of scanning `jsonb_array_elements` + `regexp_replace`.
 */
export const emailTrackingRef = pgTable(
  "EmailTrackingRef",
  {
    emailId: uuid("emailId")
      .notNull()
      .$type<EmailId>()
      .references(() => entityIdentity.id, { onDelete: "cascade" }),
    normalizedNumber: text("normalizedNumber").notNull(),
    carrier: text("carrier"),
  },
  (table) => [
    primaryKey({ columns: [table.emailId, table.normalizedNumber] }),
    index("EmailTrackingRef_number_email_idx").on(
      table.normalizedNumber,
      table.emailId,
    ),
  ],
);
