import type { EmailEvidenceKind } from "@cubby/schemas/email-decision-review";
import { entitySchema } from "@cubby/schemas/entity";
import type {
  EmailId,
  FinancialAccountId,
  FinancialTransactionId,
  UserId,
} from "@cubby/schemas/identifiers";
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

import { decisionProjectionColumns } from "~/domains/email/server/repo/decision-projection";
import { emailLinkProjection } from "~/domains/email/server/repo/email-link-decision";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";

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
    SELECT d."decisionId" AS id, d.subject, d.channel, d.slot, d.field, d.kind,
      d.value, d.other, d."actorKind", d."actorId", d."proposalHash", d.at
    FROM "DecisionCurrentState" d
    WHERE d.channel=${"assignment"}
      AND ${linkFields("d")} AND d."subjectType" = ${sqlEnumConstant(entitySchema, entitySchema.enum.email)}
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
  ), current AS (
    SELECT d.id, (d.value->>'eventId')::uuid AS "eventId",
      coalesce(target."mergedIntoId", target.id, ${decisionPurchaseId("d")}) AS "purchaseId",
      d.value->>${"decision"} AS decision, d.value->>'evidenceChecksum' AS "evidenceChecksum",
      d."actorId" AS "decidedByUserId", d.value->>'proposedBy' AS "proposedBy",
      coalesce(d.value->>'authority', CASE WHEN d."actorKind"=${"member"}
        THEN ${feedbackAuthority.enum.member} ELSE ${feedbackAuthority.enum.automatic} END) AS authority,
      coalesce((SELECT d2.value#>>'{}' FROM "DecisionCurrentState" d2 WHERE d2.subject=d.subject
        AND d2.channel=d.channel AND d2.slot='review-status:'||d.id), d.value->>'status', ${"resolved"}) AS status,
      ((d.value->>'active')::boolean IS DISTINCT FROM false AND
         live_purchase.id IS NOT NULL AND holder.id IS NOT NULL AND
         (d."actorKind"=${"member"} OR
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
    WHERE d.kind=${"set"}
  )
  SELECT DISTINCT ON ("emailId", "purchaseId", "eventId") *
  FROM current
  ${subjects && "purchaseIds" in subjects ? sql`WHERE "purchaseId" IN (${subjects.purchaseIds})` : sql``}
  ORDER BY "emailId", "purchaseId", "eventId", active DESC,
    (authority=${feedbackAuthority.enum.member}) DESC, "createdAt" DESC, id DESC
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
const emailLinkDecisionsForOrderMailSql = (orderMailId: SQL) =>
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
    coalesce(d.value->>${"authority"}, CASE WHEN d."actorKind"=${"member"} THEN ${sqlEnumConstant(feedbackAuthority, feedbackAuthority.enum.member)} ELSE ${sqlEnumConstant(feedbackAuthority, feedbackAuthority.enum.automatic)} END) AS authority,
    coalesce((SELECT status.value#>>'{}' FROM "DecisionCurrentState" status WHERE status.subject=d.subject
      AND status.channel=${"assignment"} AND status.slot='review-status:'||d.id),d.value->>${"status"},${"resolved"}) AS status,
    EXISTS (SELECT 1 FROM ${liveLinks} live WHERE live.id=d.id AND live.active) AS active,
    owner.id AS "emailId", (d.value->>'originalId')::uuid AS "originalId",
    d.value->'producer' AS producer, d.at AS "createdAt",d.at AS "updatedAt"
  FROM "Decision" d LEFT JOIN "Entity" history_target ON history_target.id=CASE WHEN d.field LIKE 'link:%' THEN ${decisionPurchaseId("d")} END
  LEFT JOIN "Email" owner ON owner.id=CASE WHEN d.subject LIKE 'email:%' THEN substring(d.subject from 7)::uuid END AND ${notDeleted("owner")}
  WHERE d.channel=${"assignment"} AND d.kind=${"set"}
    AND d.field LIKE 'link:%' AND (d.subject LIKE 'email:%' OR d.subject LIKE 'mailOriginal:%')
    ${decisionId ? sql`AND d.id=${decisionId}` : sql``}
    ${emailId ? sql`AND d.subject='email:'||${emailId}` : sql``}
    ${emailIds ? sql`AND d.subject = ANY(SELECT 'email:' || scoped.id::text FROM unnest(${emailIds}) scoped(id))` : sql``}
 )`;
};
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
  WHERE d.channel=${"assignment"} AND d.field LIKE 'review:%' AND d.kind=${"set"}
    ${subjectScope ? sql`AND ${subjectScope}` : sql``}
)`;
/** Decision history projected with the review contract; retained tables are not read. */
const emailReviewsSql = emailReviewProjection();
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
const emailReviewsReadFrom = (projection: SQL) =>
  new QueryBuilder()
    .select(decisionProjectionColumns(emailReviewShape))
    .from(sql`${projection} "EmailReview"`)
    .as("EmailReview");
export const emailReviewsRead = emailReviewsReadFrom(emailReviewsSql);
/** One review Decision row by primary key. */
export const emailReviewsReadForId = (decisionId: SQL) =>
  emailReviewsReadFrom(emailReviewProjection(sql`d.id=${decisionId}`));
/** One review Decision row by its canonical `review:<subjectId>:<operationId>` field. */
export const emailReviewsReadForField = (field: SQL) =>
  emailReviewsReadFrom(emailReviewProjection(sql`d.field=${field}`));
/** Review Decision rows matching a canonical `review:<subjectId>:<prefix>%` field prefix. */
export const emailReviewsReadForFieldPrefix = (prefix: SQL) =>
  emailReviewsReadFrom(emailReviewProjection(sql`d.field LIKE ${prefix}`));
/** Review history for one Email subject (`Decision_slot_idx`). */
export const emailReviewsReadForEmail = (emailId: SQL) =>
  emailReviewsReadFrom(emailReviewsForEmailSql(emailId));
/** Review history for a bounded Email page (`Decision_slot_idx`). */
export const emailReviewsReadForEmails = (emailIds: SQL) =>
  emailReviewsReadFrom(
    emailReviewProjection(
      sql`d.subject = ANY(SELECT 'email:' || scoped.id::text FROM unnest(${emailIds}) scoped(id))`,
    ),
  );
/** Review history covering both the Email and its original Mail subject (`Decision_slot_idx`). */
export const emailReviewsReadForIntent = (
  emailId: SQL,
  originalId: SQL | null,
) =>
  emailReviewsReadFrom(
    originalId
      ? emailReviewsForIntentSql(emailId, originalId)
      : emailReviewProjection(sql`d.subject='email:'||${emailId}`),
  );

type EmailFinancialAssociationTargetField =
  | "transactionId"
  | "accountId"
  | "fundingTransactionId";

type EmailFinancialAssociationTarget =
  | { field: EmailFinancialAssociationTargetField; id: SQL }
  | { field: EmailFinancialAssociationTargetField; ids: readonly string[] };

const emailFinancialAssociationTargetSql = (
  field: EmailFinancialAssociationTargetField,
) =>
  field === "transactionId"
    ? sql`d.value->>'transactionId'`
    : field === "fundingTransactionId"
      ? sql`d.value->>'fundingTransactionId'`
      : sql`coalesce(d.value->>'reviewedAccountId',d.value->>'matchedAccountId')`;

const emailFinancialAssociationTargetPredicate = (
  target: EmailFinancialAssociationTarget,
) => {
  const column = emailFinancialAssociationTargetSql(target.field);
  return "ids" in target
    ? sql`(${column})::uuid = ANY(${uuidArrayParam(target.ids)})`
    : sql`(${column})::uuid=${target.id}`;
};

const emailFinancialAssociationProjection = (
  emailId?: SQL,
  targets?: readonly EmailFinancialAssociationTarget[],
) => sql`(
 SELECT d.id, substring(d.subject from 7)::uuid AS "emailId", r.*, coalesce(r."reviewedAccountId",r."matchedAccountId") AS "accountId", d."actorId" AS "decidedByUserId", d."actorKind", d.at AS "createdAt"
 FROM "Decision" d CROSS JOIN LATERAL jsonb_to_record(
   CASE WHEN jsonb_typeof(d.value)='object' THEN d.value ELSE '{}'::jsonb END
 ) AS r("evidenceChecksum" text,"transactionId" uuid,"reviewedAccountId" uuid,"sourceAccountLabel" text,"reviewReason" text,"matchedAccountId" uuid,"fundingTransactionId" uuid,match jsonb)
 WHERE d.channel=${"assignment"} AND d.field LIKE 'financial:%' AND d.kind=${"set"} AND d.subject LIKE 'email:%'
   ${emailId ? sql`AND d.subject='email:'||${emailId}` : sql``}
   ${
     targets !== undefined
       ? targets.length === 0
         ? sql`AND false`
         : targets.length === 1
           ? sql`AND ${emailFinancialAssociationTargetPredicate(targets[0]!)}`
           : sql`AND (${sql.join(
               targets.map(emailFinancialAssociationTargetPredicate),
               sql` OR `,
             )})`
       : sql``
   }
   -- A member's correction takes precedence over the session match for this original.
   AND (r.match IS NULL OR NOT EXISTS (
     SELECT 1 FROM "Decision" reviewed WHERE reviewed.subject=d.subject
       AND reviewed.channel=d.channel AND reviewed.kind=d.kind AND reviewed.field LIKE 'financial:%'
       AND reviewed."actorKind"=${"member"}
       AND reviewed.value->>'evidenceChecksum'=r."evidenceChecksum" AND reviewed.value->>'reviewedAccountId' IS NOT NULL
   ))
)`;
/** Reviewed account facts are durable decisions, separate from current settlement. */
export const emailFinancialAssociationsForEmailSql = (emailId: SQL) =>
  emailFinancialAssociationProjection(emailId);
export const emailFinancialAssociationsForTargetSql = (
  field: EmailFinancialAssociationTargetField,
  id: SQL,
) => emailFinancialAssociationProjection(undefined, [{ field, id }]);
const emailFinancialAssociationsReadFrom = (projection: SQL) =>
  new QueryBuilder()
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
    .from(sql`${projection} "EmailFinancialAssociation"`)
    .as("EmailFinancialAssociation");
export const emailFinancialAssociationsRead =
  emailFinancialAssociationsReadFrom(emailFinancialAssociationProjection());
/** Reviewed financial associations for one Email subject (`Decision_slot_idx`). */
export const emailFinancialAssociationsReadForEmail = (emailId: SQL) =>
  emailFinancialAssociationsReadFrom(
    emailFinancialAssociationsForEmailSql(emailId),
  );
/** Reviewed financial associations matching one or more scoped target fields. */
export const emailFinancialAssociationsReadForTargets = (
  targets: readonly [
    EmailFinancialAssociationTarget,
    ...EmailFinancialAssociationTarget[],
  ],
) =>
  emailFinancialAssociationsReadFrom(
    emailFinancialAssociationProjection(undefined, targets),
  );
