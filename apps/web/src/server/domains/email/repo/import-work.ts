import {
  emailLinkEvidenceKind,
  emailImportOutcome,
} from "@cubby/schemas/email-fields";
import { entitySchema } from "@cubby/schemas/entity";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  gapWorkClass,
  kernelGapKind,
} from "@cubby/schemas/kernel/stage";
import {
  emailStatus,
  mailImportQuestion,
} from "@cubby/schemas/mailbox-research";
import { runStatus } from "@cubby/schemas/run-fields";
import { workExecutor } from "@cubby/schemas/work-queue";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { emailReadSnapshot } from "~/server/db/read-snapshot-schema";
import { email } from "~/server/db/retained-tables";
import { emailSnapshotOutcomeSql } from "~/server/domains/email/repo/import-outcome";
import { isoText } from "~/server/kernel/sql-time";

export const RESEARCH_REASON = "Unresolved mail import";
/** Needs you's purchaser question, followed by the sender's domain. */
export const PURCHASER_QUESTION_REASON = "Which member bought this order from ";
export const PURCHASE_LINK_QUESTION_REASON =
  "Which Purchase did this order confirm, or is it distinct?";
const currentDistinctChoice = sql`EXISTS (
  SELECT 1 FROM "Decision" distinct_choice
  WHERE distinct_choice.subject = 'email:' || "Email".id::text
    AND distinct_choice.channel = ${decisionChannel.enum.assignment}
    AND distinct_choice.slot LIKE 'link:%'
    AND distinct_choice.kind = ${decisionKind.enum.set}
    AND distinct_choice.value->>${kernelGapKind.enum.decision}::text = ${emailLinkEvidenceKind.enum.distinct}
    AND distinct_choice."actorKind" = ${decisionActorKind.enum.member}
    AND distinct_choice.value->>'evidenceChecksum' = "Email".checksum
    AND NOT EXISTS (
      SELECT 1 FROM "Decision" newer_choice
      WHERE newer_choice.subject = distinct_choice.subject
        AND newer_choice.channel = distinct_choice.channel
        AND newer_choice.slot = distinct_choice.slot
        AND (newer_choice.at, newer_choice.id) > (distinct_choice.at, distinct_choice.id)
    )
)`;
const currentPurchaserChoice = sql`EXISTS (
  SELECT 1 FROM "Decision" purchaser
  WHERE purchaser.subject = 'email:' || "Email".id::text
    AND purchaser.channel = ${decisionChannel.enum.assignment}
    AND purchaser.slot = ${"purchaser"}
    AND purchaser.kind = ${decisionKind.enum.set}
    AND purchaser.value->>'checksum' = "Email".checksum
)`;
const unansweredPurchaseLinkQuestion = sql`(
  EXISTS (
    SELECT 1 FROM "RunOperation" question
    WHERE question.kind = 'target_outcome'
      AND question.state = ${runStatus.enum.completed}
      AND question.result->'mailOutcome' IS NOT NULL
      AND question.result #>> '{target,entityId}' = "Email".id::text
      AND question.result #>> '{mailOutcome,checksum}' = "Email".checksum
      AND question.result #>> '{mailOutcome,judgment,question}' = ${mailImportQuestion.enum.purchase_link}
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" purchaser
        WHERE purchaser.subject = 'email:' || "Email".id::text
          AND purchaser.channel = ${decisionChannel.enum.assignment}
          AND purchaser.slot = ${"purchaser"}
          AND purchaser.kind = ${decisionKind.enum.set}
          AND purchaser.value->>'checksum' = "Email".checksum
          AND purchaser.at >= question."completedAt"
      )
      AND NOT EXISTS (
        SELECT 1 FROM "RunOperation" newer
        WHERE newer.kind = question.kind
          AND newer.state = question.state
          AND newer.result #>> '{target,entityId}' = "Email".id::text
          AND newer."completedAt" > question."completedAt"
      )
  ) OR EXISTS (
    SELECT 1 FROM "Decision" explicit_question
    WHERE explicit_question.subject = 'email:' || "Email".id::text
      AND explicit_question.channel = ${decisionChannel.enum.assignment}
      AND explicit_question.slot = 'outcome:' || "Email".checksum
      AND explicit_question.kind = ${decisionKind.enum.set}
      AND explicit_question.value->>'question' = ${mailImportQuestion.enum.purchase_link}
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" purchaser
        WHERE purchaser.subject = explicit_question.subject
          AND purchaser.channel = ${decisionChannel.enum.assignment}
          AND purchaser.slot = ${"purchaser"}
          AND purchaser.kind = ${decisionKind.enum.set}
          AND purchaser.value->>'checksum' = "Email".checksum
          AND purchaser.at >= explicit_question.at
      )
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" newer
        WHERE newer.subject = explicit_question.subject
          AND newer.channel = explicit_question.channel
          AND newer.slot = explicit_question.slot
          AND newer.kind = ${decisionKind.enum.set}
          AND newer.at > explicit_question.at
      )
      AND NOT EXISTS (
        SELECT 1 FROM "RunOperation" newer
        WHERE newer.kind = 'target_outcome'
          AND newer.result #>> '{target,entityId}' = "Email".id::text
          AND newer."completedAt" > explicit_question.at
      )
  )
)`;
const questionReason = sql`CASE
          WHEN ${currentDistinctChoice} AND NOT ${currentPurchaserChoice}
            THEN ${RESEARCH_REASON}
          WHEN ${unansweredPurchaseLinkQuestion} THEN ${PURCHASE_LINK_QUESTION_REASON}
          WHEN ${currentPurchaserChoice} OR ${currentDistinctChoice}
            THEN ${RESEARCH_REASON}
          WHEN EXISTS (
            SELECT 1 FROM "RunOperation" op
            WHERE op.kind = 'target_outcome' AND op.result->'mailOutcome' IS NOT NULL
              AND op.result #>> '{target,entityId}' = "Email".id::text
              AND op.result #>> '{mailOutcome,checksum}' = "Email".checksum
              AND op.result #>> '{mailOutcome,judgment,question}' = ${mailImportQuestion.enum.purchaser}
              AND NOT EXISTS (
                SELECT 1 FROM "VendorAccount" account
                WHERE account."ledgerPartyId" = "Email"."ledgerPartyId"
                  AND account."ledgerPartyId"::text = op.result #>> '{mailOutcome,purchaserGroup,partyId}'
                  AND account."vendorId"::text = op.result #>> '{mailOutcome,purchaserGroup,vendorId}'
                  AND account."updatedAt" > op."completedAt"
                  AND account."standingMailPurchaser" AND ${notDeleted("account")}
              )
              AND NOT EXISTS (
                SELECT 1 FROM "Decision" purchaser
                WHERE purchaser.subject = 'email:' || "Email".id::text
                  AND purchaser.channel = ${decisionChannel.enum.assignment}
                  AND purchaser.slot = ${"purchaser"}
                  AND purchaser.kind = ${decisionKind.enum.set}
                  AND purchaser.value->>'checksum' = "Email".checksum
                  AND purchaser.at >= op."completedAt"
              )
              AND NOT EXISTS (SELECT 1 FROM "RunOperation" newer
                WHERE newer.kind = op.kind
                  AND newer.result #>> '{target,entityId}' = "Email".id::text
                  AND newer."completedAt" > op."completedAt")
          ) THEN ${PURCHASER_QUESTION_REASON} || coalesce(lower(substring("Email".sender from '@([^>[:space:]]+)')), 'an unknown sender')
          ELSE ${RESEARCH_REASON} END`;

/** Admission and routing of an unresolved Email import, for a census or a point lookup. */
export function emailImportWorkSql(recordId?: SQL) {
  return sql`SELECT ${email.id} AS id,${email.shortcode} AS shortcode,${email.checksum} AS checksum,coalesce(${email.subject},'Email') AS name,
    ${email.ledgerPartyId} AS party,${email.receivedAt} AS received,
    ${isoText(sql`coalesce(${emailReadSnapshot.relationshipFactsComputedAt},${email.createdAt})`)} AS since, mail_gap.reason,
    CASE WHEN mail_gap.reason=${RESEARCH_REASON} THEN ${workExecutor.enum.agent}::text ELSE ${workExecutor.enum.human}::text END AS executor,
    CASE WHEN mail_gap.reason=${RESEARCH_REASON} THEN ${gapWorkClass.enum.agent_work}::text ELSE ${gapWorkClass.enum.member_hold}::text END AS class
    FROM ${email} JOIN ${emailReadSnapshot} ON ${emailReadSnapshot.entityId}=${email.id}
    CROSS JOIN LATERAL (SELECT (${questionReason})::text AS reason OFFSET 0) mail_gap
    WHERE ${email.status}=${emailStatus.enum.unsettled} AND ${notDeleted(email)} AND ${emailSnapshotOutcomeSql} IN (${emailImportOutcome.enum.needs_research},${emailImportOutcome.enum.needs_member})
    ${recordId ? sql`AND ${email.id}=${recordId}` : sql``}`;
}

export async function memberEmailWorkRecords(
  db: Database,
  party: LedgerPartyId | null,
  executor: "human" | "agent",
  selection?: { ids?: readonly string[] },
) {
  return (
    await getDb(db).execute<{
      entity: "email";
      id: string;
      reason: string;
      since: string;
    }>(sql`SELECT ${entitySchema.enum.email}::text AS entity,shortcode AS id,reason,since
    FROM (${emailImportWorkSql()}) work WHERE party=${party}::uuid AND executor=${executor}
    ${selection?.ids ? sql`AND shortcode=ANY(${textArrayParam([...selection.ids])})` : sql``} ORDER BY since,shortcode`)
  ).rows;
}
