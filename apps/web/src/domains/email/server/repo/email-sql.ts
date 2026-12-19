import {
  emailImportOutcome,
  emailLinkProposer,
  emailLinkEvidenceKind,
  emailPurchaseLinkState,
} from "@cubby/schemas/email-fields";
import {
  mailboxClassification,
  mailboxClassificationStage,
  emailStatus,
  BROAD_MAIL_DEFERRED_REASON,
  type MailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { sql, type SQL } from "drizzle-orm";

import {
  emailAutomaticBindingsSql,
  emailLinkDecisionsForEmailSql,
  emailLinkDecisionsForPurchasesSql,
  emailReviewsForEmailSql,
} from "~/domains/email/server/repo/email-decision-sql";
import { historicalMailImportEnabledSql } from "~/domains/purchase-import/server/repo/mail-import-settings";
import {
  acceptedOrdersBoundToSql,
  acceptedOrdersForEmailSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const deferredHistoryStatuses = [
  emailStatus.enum.pending,
  emailStatus.enum.unsettled,
  emailStatus.enum.completed,
] as const;

export function historyDeferredEmailSql(alias = "Email") {
  const mail = sql.identifier(alias);
  return sql<boolean>`(${notDeleted(alias)}
    AND ${mail}.status = ANY(${textArrayParam(deferredHistoryStatuses)})
    AND ${mail}.classification IS NOT DISTINCT FROM ${mailboxClassification.enum.uncertain}
    AND ${mail}."classificationReason" IS NOT DISTINCT FROM ${BROAD_MAIL_DEFERRED_REASON})`;
}

export const historyHeldEmailSql = (alias = "Email") => sql<boolean>`
  (${historyDeferredEmailSql(alias)} AND NOT ${historicalMailImportEnabledSql()})`;

export const isHistoryDeferredEmail = (
  mail: {
    deletedAt: Date | null;
    status: string;
    classification: string | null;
    classificationReason: string | null;
  } | null,
) =>
  Boolean(
    mail &&
    !mail.deletedAt &&
    deferredHistoryStatuses.some((status) => status === mail.status) &&
    mail.classification === mailboxClassification.enum.uncertain &&
    mail.classificationReason === BROAD_MAIL_DEFERRED_REASON,
  );

const { rule, decision, model, resolution } = mailboxClassificationStage.enum;
const automatedStagesSql = sql`(${rule}, ${decision}, ${model})`;

// Purchase and Shop reads join Email e to EmailPurchaseLink epl. An old
// accepted projection can survive a detached receipt. Follow the live binding
// (including merges and reimports) even when a legacy row lacks sourceOrderId.
// Callers still apply their own purchase ownership and deletion predicates.
export const boundEmailLinkSql = () => sql<boolean>`(
  epl.kind = ${emailLinkEvidenceKind.enum.linked}
  OR (epl.kind = ${emailLinkEvidenceKind.enum.accepted} AND EXISTS (
    SELECT FROM ${acceptedOrdersForEmailSql(sql`e.id`, sql`e."ledgerPartyId"`)} receipt
    WHERE receipt."boundPurchaseId" = epl."purchaseId"
  ))
)`;

export const emailAcceptedEvidenceSql = (
  includeDeleted = false,
  accountOwnerScope: "respect" | "ignore" = "respect",
  purchaseIds?: SQL,
): SQL => sql`
 SELECT accepted.id AS "sourceOrderId", p.id AS "purchaseId", accepted.checksum AS "evidenceChecksum",
   accepted."createdAt" AS "acceptedAt", accepted.checksum IS DISTINCT FROM "Email".checksum AS changed
 FROM ${acceptedOrdersForEmailSql(sql`"Email".id`, sql`"Email"."ledgerPartyId"`)} accepted
 JOIN "Purchase" p ON p.id=${includeDeleted ? sql`accepted."acceptedPurchaseId"` : sql`accepted."boundPurchaseId"`} AND ${includeDeleted ? sql`true` : notDeleted("p")}
 LEFT JOIN "VendorAccount" account ON account.id=p."vendorAccountId" AND ${notDeleted("account")}
 WHERE ${
   accountOwnerScope === "respect"
     ? purchaseOwnerMatchesPartySql({
         purchaserOverrideId: sql`p."purchaserOverrideId"`,
         accountPartyId: sql`account."ledgerPartyId"`,
         partyId: sql`"Email"."ledgerPartyId"`,
       })
     : sql`true`
 }
   ${purchaseIds ? sql`AND p.id IN (${purchaseIds})` : sql``}
`;

const emailLinkedDecisionPurchasesSql = (
  includeDeleted = false,
  accountOwnerScope: "respect" | "ignore" = "respect",
): SQL => sql`
 SELECT p.id AS "purchaseId" FROM ${emailLinkDecisionsForEmailSql(sql`"Email".id`)} decision
 JOIN "Purchase" p ON p.id=decision."purchaseId" AND ${includeDeleted ? sql`true` : notDeleted("p")}
 LEFT JOIN "VendorAccount" account ON account.id=p."vendorAccountId" AND ${notDeleted("account")}
 WHERE decision."emailId"="Email".id AND decision.active AND decision.decision=${emailPurchaseLinkState.enum.linked}
   AND ${
     accountOwnerScope === "respect"
       ? purchaseOwnerMatchesPartySql({
           purchaserOverrideId: sql`p."purchaserOverrideId"`,
           accountPartyId: sql`account."ledgerPartyId"`,
           partyId: sql`"Email"."ledgerPartyId"`,
         })
       : sql`true`
   }
 UNION SELECT p.id FROM ${emailAutomaticBindingsSql(sql`binding."scopeKey"="Email".id::text`)} bound
 JOIN "Purchase" p ON p.id=bound."purchaseId" AND ${includeDeleted ? sql`true` : notDeleted("p")}
 LEFT JOIN "VendorAccount" account ON account.id=p."vendorAccountId" AND ${notDeleted("account")}
 WHERE ${
   accountOwnerScope === "respect"
     ? purchaseOwnerMatchesPartySql({
         purchaserOverrideId: sql`p."purchaserOverrideId"`,
         accountPartyId: sql`account."ledgerPartyId"`,
         partyId: sql`"Email"."ledgerPartyId"`,
       })
     : sql`true`
 }

`;
export const emailPurchaseAssociationsSql = (
  includeDeleted = false,
  accountOwnerScope: "respect" | "ignore" = "respect",
): SQL => sql`
 SELECT evidence."purchaseId" FROM (${emailAcceptedEvidenceSql(includeDeleted, accountOwnerScope)}) evidence
 UNION ${emailLinkedDecisionPurchasesSql(includeDeleted, accountOwnerScope)}
`;
/** Current accepted sources and active lifecycle links for requested Purchases. */
// Ordinary context can surface changed sources for review. Reading the body
// requires an explicit binding at the current revision of the original.
export const purchaseEmailSourcesSql = (
  purchaseIds: SQL,
  options?: { currentEvidenceOnly: true },
): SQL => sql`
 WITH requested_purchases AS MATERIALIZED (${purchaseIds})
 SELECT accepted."boundPurchaseId" AS "purchaseId", e.id AS "emailId"
 FROM ${acceptedOrdersBoundToSql((id) => sql`${id} IN (SELECT id FROM requested_purchases)`)} accepted
 JOIN "Email" e ON e.id=accepted."emailId" AND e."ledgerPartyId"=accepted."ledgerPartyId"
 ${options?.currentEvidenceOnly ? sql`AND accepted.checksum=e.checksum` : sql``}
 UNION
 SELECT decision."purchaseId", decision."emailId"
 FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT id FROM requested_purchases`)} decision
 JOIN requested_purchases requested ON requested.id=decision."purchaseId"
 WHERE decision.active AND decision.decision=${emailPurchaseLinkState.enum.linked}
 ${
   options?.currentEvidenceOnly
     ? sql`AND EXISTS (SELECT FROM "Email" linked WHERE linked.id=decision."emailId" AND ${notDeleted("linked")} AND linked.checksum=decision."evidenceChecksum")`
     : sql`
 UNION
 SELECT bound."purchaseId", bound."emailId"
 FROM ${emailAutomaticBindingsSql(sql`coalesce(target."mergedIntoId", target.id) IN (SELECT id FROM requested_purchases)`)} bound`
 }
`;

export const purchaseAssociatedEmailsSql = (purchaseId: SQL): SQL => sql`
 SELECT "Email".* FROM (${purchaseEmailSourcesSql(sql`SELECT ${purchaseId} AS id`)}) source
 JOIN "Email" ON "Email".id=source."emailId" AND ${notDeleted("Email")}
 JOIN "Purchase" p ON p.id=source."purchaseId" AND ${notDeleted("p")}
 LEFT JOIN "VendorAccount" account ON account.id=p."vendorAccountId" AND ${notDeleted("account")}
 WHERE ${purchaseOwnerMatchesPartySql({
   purchaserOverrideId: sql`p."purchaserOverrideId"`,
   accountPartyId: sql`account."ledgerPartyId"`,
   partyId: sql`"Email"."ledgerPartyId"`,
 })}
`;

export const purchaseMailPartiesSql = (purchases: SQL): SQL => sql`
 SELECT DISTINCT source."purchaseId", "Email"."ledgerPartyId"
 FROM (${purchaseEmailSourcesSql(sql`SELECT requested.id FROM (${purchases}) requested WHERE ${notDeleted("requested")}`)}) source
 JOIN "Email" ON "Email".id=source."emailId" AND ${notDeleted("Email")}
`;

/**
 * The member's own Relevance for the current original: a resolution, else the
 * owner's latest independent review label on a prediction of this checksum.
 */
const memberClassificationWithResolutionSql = (email: SQL, reviewed: SQL) =>
  sql<MailboxClassification | null>`CASE
    WHEN ${email}."classificationStage" = ${resolution} THEN ${email}.classification
    ELSE ${reviewed} END`;

export const emailMemberClassificationSql = () =>
  memberClassificationWithResolutionSql(
    sql`"Email"`,
    sql`(
    SELECT label.classification
    FROM ${emailReviewsForEmailSql(sql`"Email".id`)} label
    INNER JOIN "LedgerParty" owner ON owner."id" = "Email"."ledgerPartyId"
    WHERE label."checksum" = "Email"."checksum"
      AND label."actorUserId" = owner."userId" AND label.authority = ${feedbackAuthority.enum.member}
      AND label.classification IS NOT NULL
    ORDER BY label."createdAt" DESC, label."id" DESC
    LIMIT 1
  )`,
  );
/** The latest rule, decision-model or relevance-model result for the current original. */
const emailAutomatedClassificationSql = () => sql`
  COALESCE(
    (SELECT prediction."classification"
      FROM "EmailClassificationObservation" prediction
      WHERE prediction."emailId" = "Email"."id"
        AND prediction."checksum" = "Email"."checksum"
        AND prediction."stage" IN ${automatedStagesSql}
      ORDER BY prediction."createdAt" DESC, prediction."id" DESC
      LIMIT 1),
    CASE WHEN "Email"."classificationStage" IN ${automatedStagesSql} THEN "Email"."classification" END
  )
`;
/** One definition owns the review-conflict filter, its hydrated flag and conflict recording. */
export const emailReviewConflictSql = () => sql<boolean>`
  COALESCE((${emailMemberClassificationSql()}) <> (${emailAutomatedClassificationSql()}), false)
`;

/** The same SQL owns filter/count membership and the hydrated linked value. */
export const emailPendingRelevanceSql = () =>
  sql`("Email".classification IS NULL OR "Email".classification = ${sqlEnumConstant(mailboxClassification, mailboxClassification.enum.uncertain)})`;

export const emailLinkedSql = () =>
  // Existence does not need the complete, deduplicated association list.
  sql<boolean>`(EXISTS (${emailAcceptedEvidenceSql()})
    OR CASE WHEN "Email"."orderMailId" IS NOT NULL
      THEN EXISTS (${emailLinkedDecisionPurchasesSql()})
      ELSE false END)`;

/** A parcel notice may finish without a mail import Run. Recheck the
 * reconciled link against the current capture before counting it as settled. */
export const completedShipmentEmailSql = () => sql<boolean>`
  CASE WHEN "Email".status = ${emailStatus.enum.completed}
    AND "Email"."latestOutcome" = ${emailImportOutcome.enum.linked}
    AND "Email".classification = ${mailboxClassification.enum.related} THEN EXISTS (
    SELECT 1 FROM "EmailPurchaseLink" link
    JOIN "Purchase" p ON p.id = link."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    JOIN "ShipmentSourceCapture" capture ON capture."emailId" = link."emailId"
      AND capture.checksum = "Email".checksum
    JOIN LATERAL (
      SELECT obs."shipmentId" FROM "ShipmentObservation" obs
      WHERE obs."sourceCaptureId" = capture.id AND obs."supersededById" IS NULL
      UNION ALL
      SELECT obs."shipmentId" FROM "ShipmentObservationCapture" bridge
      JOIN "ShipmentObservation" obs ON obs.id = bridge."observationId"
      WHERE bridge."captureId" = capture.id AND obs."supersededById" IS NULL
    ) evidence ON true
    JOIN "Shipment" parcel ON parcel.id = evidence."shipmentId"
      AND parcel."purchaseId" = p.id AND ${notDeleted("parcel")}
    WHERE link."emailId" = "Email".id AND link.kind = ${emailLinkEvidenceKind.enum.linked}
      AND link."eventId" IS NULL AND link."decisionId" IS NULL
      AND link.source = ${emailLinkProposer.enum.import} AND NOT link.changed AND link."ownerEligible"
      AND ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`"Email"."ledgerPartyId"`,
        mode: "requireKnownOwner",
      })}
  ) ELSE false END`;
