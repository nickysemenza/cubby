import type { EmailEvidenceKind } from "@cubby/schemas/email-decision-review";
import type {
  EmailId,
  FinancialAccountId,
  FinancialTransactionId,
  UserId,
} from "@cubby/schemas/identifiers";
import { bindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  decisionChannel,
  decisionKind,
  decisionActorKind,
} from "@cubby/schemas/kernel/stage";
import type { MailboxClassification } from "@cubby/schemas/mailbox-research";
import {
  feedbackAuthority,
  type SuggestionCorrection,
} from "@cubby/schemas/suggestion";
import { sql, type SQL } from "drizzle-orm";
import {
  jsonb,
  pgTable,
  QueryBuilder,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decisionProjectionColumns } from "~/server/domains/email/repo/decision-projection";
import { emailLinkProjection } from "~/server/domains/email/repo/email-link-decision";

/** Decoders for the named SQL projection. No physical table backs this shape. */
const emailReviewShape = pgTable("EmailReview", {
  id: uuid("id").notNull(),
  family: text("family")
    .notNull()
    .$type<EmailEvidenceKind | "recommendation">(),
  subjectId: uuid("subjectId").notNull(),
  emailId: uuid("emailId"),
  originalId: uuid("originalId"),
  checksum: text("checksum"),
  classification: text("classification").$type<MailboxClassification>(),
  operationId: text("operationId").notNull(),
  verdict: text("verdict").notNull(),
  correction: jsonb("correction").notNull().$type<SuggestionCorrection>(),
  reason: text("reason"),
  evidence: jsonb("evidence"),
  intent: text("intent").notNull(),
  authority: text("authority").notNull(),
  actorUserId: text("actorUserId"),
  subject: jsonb("subject").notNull(),
  receipt: jsonb("receipt"),
  metadata: jsonb("metadata"),
  createdAt: timestamp("createdAt", { mode: "date" }).notNull(),
});

export type EmailReviewRow = typeof emailReviewShape.$inferSelect;

/** Decoders for the named SQL projection. No physical table backs this shape. */
const emailFinancialAssociationShape = pgTable("EmailFinancialAssociation", {
  id: uuid("id").notNull(),
  emailId: uuid("emailId").notNull().$type<EmailId>(),
  evidenceChecksum: text("evidenceChecksum").notNull(),
  transactionId: uuid("transactionId")
    .notNull()
    .$type<FinancialTransactionId>(),
  reviewedAccountId: uuid("reviewedAccountId")
    .notNull()
    .$type<FinancialAccountId>(),
  sourceAccountLabel: text("sourceAccountLabel").notNull(),
  reviewReason: text("reviewReason").notNull(),
  decidedByUserId: text("decidedByUserId").notNull().$type<UserId>(),
  createdAt: timestamp("createdAt", { mode: "date" }).notNull(),
});

export type EmailFinancialAssociationRow =
  typeof emailFinancialAssociationShape.$inferSelect;

type LinkSubjects =
  | { purchaseIds: SQL }
  | { emailIds: SQL }
  | { emailSubject: SQL }
  | { orderMailId: SQL };

const decisionPurchaseId = (alias: string) =>
  sql`split_part(${sql.identifier(alias)}.field, ':', 2)::uuid`;

const linkFields = (alias: string) =>
  sql`${sql.identifier(alias)}.field LIKE 'link:%'`;

/** One slot per original event and target. Decisions retain absorbed ids. */
const emailLinkDecisionProjection = (subjects?: LinkSubjects) => sql`(
  WITH latest AS MATERIALIZED (
    SELECT DISTINCT ON (d.subject, d.slot) d.*
    FROM "Decision" d
    WHERE d.channel=${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
      AND ${linkFields("d")} AND d.subject LIKE 'email:%'
      ${
        !subjects
          ? sql``
          : "emailSubject" in subjects
            ? sql`AND d.subject=${subjects.emailSubject}`
            : "emailIds" in subjects
              ? sql`AND (
          d.subject = ANY(ARRAY(SELECT 'email:'||scoped.id FROM unnest(${subjects.emailIds}) scoped(id)))
          -- includes-deleted: a carried decision may still name its former original.
          OR d.value->>'originalId' = ANY(ARRAY(
            SELECT scoped_source."orderMailId"::text FROM "Email" scoped_source
            WHERE scoped_source.id IN (SELECT unnest(${subjects.emailIds}))
          ))
        )`
              : "orderMailId" in subjects
                ? sql`AND (d.value->>'originalId'=${subjects.orderMailId}::text
          OR d.subject = ANY(ARRAY(SELECT 'email:'||id FROM "Email" WHERE "orderMailId"=${subjects.orderMailId})))`
                : sql`AND (CASE WHEN ${linkFields("d")} THEN ${decisionPurchaseId("d")} END) IN (
          SELECT id FROM (${subjects.purchaseIds}) requested
          UNION ALL
          SELECT absorbed.id FROM "Entity" absorbed
          WHERE absorbed."mergedIntoId" IN (${subjects.purchaseIds})
        )`
      }
    ORDER BY d.subject, d.slot, d.at DESC, d.id DESC
  ), current AS (
    SELECT d.id, (d.value->>'eventId')::uuid AS "eventId",
      coalesce(target."mergedIntoId", target.id, ${decisionPurchaseId("d")}) AS "purchaseId",
      d.value->>${"decision"} AS decision, d.value->>'evidenceChecksum' AS "evidenceChecksum",
      d."actorId" AS "decidedByUserId", d.value->>'proposedBy' AS "proposedBy",
      coalesce(d.value->>'authority', CASE WHEN d."actorKind"=${decisionActorKind.enum.member}
        THEN ${feedbackAuthority.enum.member} ELSE ${feedbackAuthority.enum.automatic} END) AS authority,
      coalesce((SELECT d2.value#>>'{}' FROM "Decision" d2 WHERE d2.subject=d.subject
        AND d2.channel=d.channel AND d2.field='review-status:'||d.id
        ORDER BY d2.at DESC,d2.id DESC LIMIT 1), d.value->>'status', ${"resolved"}) AS status,
      ((d.value->>'active')::boolean IS DISTINCT FROM false AND
         live_purchase.id IS NOT NULL AND holder.id IS NOT NULL AND
         (d."actorKind"=${decisionActorKind.enum.member} OR
           (event.id IS NOT NULL AND event."supersededAt" IS NULL))) AS active,
      holder.id AS "emailId", (d.value->>'originalId')::uuid AS "originalId",
      d.value->'producer' AS producer, d.at AS "createdAt", d.at AS "updatedAt"
    FROM latest d
    LEFT JOIN "Entity" target ON target.id=${decisionPurchaseId("d")}
    LEFT JOIN "OrderMailEvent" event ON event.id=(d.value->>'eventId')::uuid
      AND event."orderMailId"=(d.value->>'originalId')::uuid
    LEFT JOIN "OrderMail" original ON original.id=(d.value->>'originalId')::uuid
    LEFT JOIN "Email" holder ON holder."orderMailId"=original.id
      AND holder."ledgerPartyId"=original."ledgerPartyId" AND ${notDeleted("holder")}
    LEFT JOIN "Purchase" live_purchase ON live_purchase.id=coalesce(target."mergedIntoId",target.id)
      AND ${notDeleted("live_purchase")}
    WHERE d.kind=${decisionKind.enum.set}
  )
  SELECT DISTINCT ON ("emailId", "purchaseId", "eventId") *
  FROM current
  ${subjects && "purchaseIds" in subjects ? sql`WHERE "purchaseId" IN (${subjects.purchaseIds})` : sql``}
  ORDER BY "emailId", "purchaseId", "eventId", active DESC,
    (authority=${feedbackAuthority.enum.member}) DESC, "createdAt" DESC, id DESC
)`;
export const emailAutomaticBindingsSql = (filter: SQL) => sql`(
  WITH email_event_bindings AS MATERIALIZED (
    SELECT binding."scopeKey",
      binding."factId"::uuid AS "eventId",
      binding."scopeKey"::uuid AS "emailId",
      split_part(binding."eventKey", ':', 1)::uuid AS "targetId",
      split_part(binding."eventKey", ':', 2) AS checksum
    FROM "EvidenceBinding" binding
    WHERE binding."scopeKind"='emailState' AND binding."factKind"='email.order-event'
      AND binding.basis=${bindingBasis.enum.proven}
  )
  SELECT e.id AS "emailId", event.id AS "eventId",
    coalesce(target."mergedIntoId", target.id) AS "purchaseId"
  FROM email_event_bindings binding
  JOIN "OrderMailEvent" event ON event.id=binding."eventId" AND event."supersededAt" IS NULL
  JOIN "Email" e ON e.id=binding."emailId" AND e."orderMailId"=event."orderMailId"
    AND e.checksum=binding.checksum AND ${notDeleted("e")}
  JOIN "Entity" target ON target.id=binding."targetId"
  WHERE ${filter}
    AND NOT EXISTS (
      SELECT 1 FROM ${emailLinkDecisionProjection({ orderMailId: sql`event."orderMailId"` })} choice
      WHERE choice.active AND (
        (choice."eventId"=event.id AND choice.decision=${"linked"}) OR
        (choice."eventId" IS NULL OR choice."eventId"=event.id)
          AND choice."purchaseId"=coalesce(target."mergedIntoId",target.id)
      )
    )
)`;

export const emailLinkDecisionsSql = emailLinkDecisionProjection();
/** One Email's links; correlated per row, it reads only that Email's subjects. */
export const emailLinkDecisionsForEmailSql = (emailId: SQL) =>
  emailLinkDecisionProjection({
    emailIds: sql`ARRAY[${emailId}::uuid]`,
  });
/**
 * The links of the Email that owns one link decision, found by its primary key.
 * Filter by the decision id: the projection holds that Email's other links too.
 */
const emailLinkDecisionsForDecisionSql = (decisionId: SQL) =>
  emailLinkDecisionProjection({
    emailSubject: sql`(SELECT decided.subject FROM "Decision" decided
      WHERE decided.id=${decisionId} AND decided.subject LIKE 'email:%')`,
  });
export const emailLinkDecisionsForPurchasesSql = (purchaseIds: SQL) =>
  emailLinkDecisionProjection({ purchaseIds });
/** Current links for a uuid[] of Emails, without projecting the household's. */
export const emailLinkDecisionsForEmailsSql = (emailIds: SQL) =>
  emailLinkDecisionProjection({ emailIds });
const decisionsRead = (projection: SQL) =>
  new QueryBuilder()
    .select(decisionProjectionColumns(emailLinkProjection))
    .from(sql`${projection} "EmailPurchaseDecision"`)
    .as("EmailPurchaseDecision");
/** Every link in the household; only reads that need all of them use it. */
export const emailLinkDecisionsRead = decisionsRead(emailLinkDecisionsSql);
export const emailLinkDecisionsReadForEmails = (emailIds: SQL) =>
  decisionsRead(emailLinkDecisionsForEmailsSql(emailIds));
export const emailLinkDecisionsReadForEmail = (emailId: SQL) =>
  decisionsRead(emailLinkDecisionsForEmailSql(emailId));
/** Includes the owning Email's other links; filter by the decision id. */
export const emailLinkDecisionsReadForDecision = (decisionId: SQL) =>
  decisionsRead(emailLinkDecisionsForDecisionSql(decisionId));
/**
 * Every link whose event belongs to one original, from any Email subject, and
 * every link of the original's Emails; correlated per row.
 */
export const emailLinkDecisionsForOrderMailSql = (orderMailId: SQL) =>
  emailLinkDecisionProjection({ orderMailId });
export const emailLinkDecisionsReadForOrderMail = (orderMailId: SQL) =>
  decisionsRead(emailLinkDecisionsForOrderMailSql(orderMailId));

/**
 * Every retained link receipt remains gradeable after its current slot changes.
 * A point read by decision id projects only that decision's Email for `active`.
 */
const emailLinkDecisionHistoryProjection = (
  decisionId?: SQL,
  emailId?: SQL,
  emailIds?: SQL,
) => {
  const liveLinks = decisionId
    ? emailLinkDecisionsForDecisionSql(decisionId)
    : emailId
      ? emailLinkDecisionsForEmailSql(emailId)
      : emailIds
        ? emailLinkDecisionsForEmailsSql(emailIds)
        : emailLinkDecisionsSql;
  return sql`(
  SELECT d.id, (d.value->>'eventId')::uuid AS "eventId",
    coalesce(history_target."mergedIntoId",history_target.id,${decisionPurchaseId("d")}) AS "purchaseId", d.value->>${"decision"} AS decision,
    d.value->>'evidenceChecksum' AS "evidenceChecksum", d."actorId" AS "decidedByUserId",
    d.value->>'proposedBy' AS "proposedBy",
    coalesce(d.value->>${"authority"}, CASE WHEN d."actorKind"=${sqlEnumConstant(decisionActorKind, decisionActorKind.enum.member)} THEN ${sqlEnumConstant(feedbackAuthority, feedbackAuthority.enum.member)} ELSE ${sqlEnumConstant(feedbackAuthority, feedbackAuthority.enum.automatic)} END) AS authority,
    coalesce((SELECT status.value#>>'{}' FROM "Decision" status WHERE status.subject=d.subject
      AND status.channel=${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND status.field='review-status:'||d.id
      ORDER BY status.at DESC,status.id DESC LIMIT 1),d.value->>${"status"},${"resolved"}) AS status,
    EXISTS (SELECT 1 FROM ${liveLinks} live WHERE live.id=d.id AND live.active) AS active,
    owner.id AS "emailId", (d.value->>'originalId')::uuid AS "originalId",
    d.value->'producer' AS producer, d.at AS "createdAt",d.at AS "updatedAt"
  FROM "Decision" d LEFT JOIN "Entity" history_target ON history_target.id=CASE WHEN d.field LIKE 'link:%' THEN ${decisionPurchaseId("d")} END
  LEFT JOIN "Email" owner ON owner.id=CASE WHEN d.subject LIKE 'email:%' THEN substring(d.subject from 7)::uuid END AND ${notDeleted("owner")}
  WHERE d.channel=${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND d.kind=${sqlEnumConstant(decisionKind, decisionKind.enum.set)}
    AND d.field LIKE 'link:%' AND (d.subject LIKE 'email:%' OR d.subject LIKE 'mailOriginal:%')
    ${decisionId ? sql`AND d.id=${decisionId}` : sql``}
    ${emailId ? sql`AND d.subject='email:'||${emailId}` : sql``}
    ${emailIds ? sql`AND d.subject = ANY(SELECT 'email:' || scoped.id::text FROM unnest(${emailIds}) scoped(id))` : sql``}
 )`;
};
/** Every automatic receipt for the review list; `active` projects every link once. */
export const emailLinkDecisionHistorySql = emailLinkDecisionHistoryProjection();
/** One receipt by id, whichever subject retains it. */
export const emailLinkDecisionHistoryReadForDecision = (decisionId: SQL) =>
  new QueryBuilder()
    .select(decisionProjectionColumns(emailLinkProjection))
    .from(
      sql`${emailLinkDecisionHistoryProjection(decisionId)} "EmailPurchaseDecision"`,
    )
    .as("EmailPurchaseDecision");
/** Link receipts for one Email, including inactive/retracted choices. */
export const emailLinkDecisionHistoryReadForEmail = (emailId: SQL) =>
  new QueryBuilder()
    .select(decisionProjectionColumns(emailLinkProjection))
    .from(
      sql`${emailLinkDecisionHistoryProjection(undefined, emailId)} "EmailPurchaseDecision"`,
    )
    .as("EmailPurchaseDecision");
/** All link receipts for a bounded Email page, including inactive choices. */
export const emailLinkDecisionHistoryReadForEmails = (emailIds: SQL) =>
  new QueryBuilder()
    .select(decisionProjectionColumns(emailLinkProjection))
    .from(
      sql`${emailLinkDecisionHistoryProjection(undefined, undefined, emailIds)} "EmailPurchaseDecision"`,
    )
    .as("EmailPurchaseDecision");

const emailReviewProjection = (subjectScope?: SQL) => sql`(
  SELECT d.id, d.at AS "createdAt", r.*
  FROM "Decision" d CROSS JOIN LATERAL jsonb_to_record(CASE WHEN jsonb_typeof(d.value)='object' THEN d.value ELSE '{}'::jsonb END) AS r(
    family text, "subjectId" uuid, "emailId" uuid, "originalId" uuid,
    checksum text, classification text, "operationId" text, verdict text,
    correction jsonb, reason text, evidence jsonb, intent text, authority text,
    "actorUserId" text, subject jsonb, receipt jsonb, metadata jsonb)
  WHERE d.channel=${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND d.field LIKE 'review:%' AND d.kind=${sqlEnumConstant(decisionKind, decisionKind.enum.set)}
    ${subjectScope ? sql`AND ${subjectScope}` : sql``}
)`;
/** Decision history projected with the review contract; retained tables are not read. */
export const emailReviewsSql = emailReviewProjection();
/** Both authored and carried reviews with an Email id use its Email subject. */
export const emailReviewsForEmailSql = (emailId: SQL) =>
  emailReviewProjection(
    sql`d.subject='email:'||${emailId} AND r."emailId"=${emailId}`,
  );

/** The original's review history can hold intent before it is attached to an Email. */
export const emailReviewsForIntentSql = (emailId: SQL, originalId: SQL) =>
  emailReviewProjection(
    sql`d.subject IN ('email:'||${emailId}, 'mailOriginal:'||${originalId})`,
  );
const emailReviewsFrom = sql`${emailReviewsSql} "EmailReview"`;
export const emailReviewsRead = new QueryBuilder()
  .select(decisionProjectionColumns(emailReviewShape))
  .from(emailReviewsFrom)
  .as("EmailReview");
export const emailReviewsReadFields = emailReviewsRead._.selectedFields;

const emailFinancialAssociationProjection = (
  emailId?: SQL,
  target?: { field: "transactionId" | "accountId"; id: SQL },
) => sql`(
 SELECT d.id, substring(d.subject from 7)::uuid AS "emailId", r.*, coalesce(r."reviewedAccountId",r."matchedAccountId") AS "accountId", d."actorId" AS "decidedByUserId", d."actorKind", d.at AS "createdAt"
 FROM "Decision" d CROSS JOIN LATERAL jsonb_to_record(
   CASE WHEN jsonb_typeof(d.value)='object' THEN d.value ELSE '{}'::jsonb END
 ) AS r("evidenceChecksum" text,"transactionId" uuid,"reviewedAccountId" uuid,"sourceAccountLabel" text,"reviewReason" text,"matchedAccountId" uuid,"fundingTransactionId" uuid,match jsonb)
 WHERE d.channel=${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND d.field LIKE 'financial:%' AND d.kind=${sqlEnumConstant(decisionKind, decisionKind.enum.set)} AND d.subject LIKE 'email:%'
   ${emailId ? sql`AND d.subject='email:'||${emailId}` : sql``}
   ${
     target
       ? sql`AND (${
           target.field === "transactionId"
             ? sql`d.value->>'transactionId'`
             : sql`coalesce(d.value->>'reviewedAccountId',d.value->>'matchedAccountId')`
         })::uuid=${target.id}`
       : sql``
   }
   -- A member's correction takes precedence over the session match for this original.
   AND (r.match IS NULL OR NOT EXISTS (
     SELECT 1 FROM "Decision" reviewed WHERE reviewed.subject=d.subject
       AND reviewed.channel=d.channel AND reviewed.kind=d.kind AND reviewed.field LIKE 'financial:%'
       AND reviewed."actorKind"=${sqlEnumConstant(decisionActorKind, decisionActorKind.enum.member)}
       AND reviewed.value->>'evidenceChecksum'=r."evidenceChecksum" AND reviewed.value->>'reviewedAccountId' IS NOT NULL
   ))
)`;
/** Reviewed account facts are durable decisions, separate from current settlement. */
export const emailFinancialAssociationsForEmailSql = (emailId: SQL) =>
  emailFinancialAssociationProjection(emailId);
export const emailFinancialAssociationsForTargetSql = (
  field: "transactionId" | "accountId",
  id: SQL,
) => emailFinancialAssociationProjection(undefined, { field, id });
const emailFinancialAssociationsFrom = sql`${emailFinancialAssociationProjection()} "EmailFinancialAssociation"`;
export const emailFinancialAssociationsRead = new QueryBuilder()
  .select({
    ...decisionProjectionColumns(emailFinancialAssociationShape),
    actorKind: sql<string>`"EmailFinancialAssociation"."actorKind"`.as(
      "actorKind",
    ),
    accountId: sql<string>`"EmailFinancialAssociation"."accountId"`.as(
      "accountId",
    ),
    fundingTransactionId: sql<
      string | null
    >`"EmailFinancialAssociation"."fundingTransactionId"`.as(
      "fundingTransactionId",
    ),
    match: sql<unknown>`"EmailFinancialAssociation".match`.as("match"),
  })
  .from(emailFinancialAssociationsFrom)
  .as("EmailFinancialAssociation");
export const emailFinancialAssociationsReadFields =
  emailFinancialAssociationsRead._.selectedFields;
