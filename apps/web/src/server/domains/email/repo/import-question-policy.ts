import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  kernelGapKind,
  kernelGap,
} from "@cubby/schemas/kernel/stage";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { runStatus } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

export const EMAIL_IMPORT_RESEARCH = "Unresolved mail import";
const PURCHASER_QUESTION = "purchaser";
const PURCHASE_LINK_QUESTION = "purchase_link";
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
      AND question.result #>> '{mailOutcome,judgment,question}' = ${PURCHASE_LINK_QUESTION}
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
        WHERE newer.kind = 'target_outcome' AND newer.state = ${sqlEnumConstant(runStatus, "completed")}
          AND left(newer.result #>> '{target,entityId}',64) = "Email".id::text
          AND newer.result #>> '{target,entityId}' = "Email".id::text
          AND newer."completedAt" > question."completedAt"
      )
  ) OR EXISTS (
    SELECT 1 FROM "Decision" explicit_question
    WHERE explicit_question.subject = 'email:' || "Email".id::text
      AND explicit_question.channel = ${decisionChannel.enum.assignment}
      AND explicit_question.slot = 'outcome:' || "Email".checksum
      AND explicit_question.kind = ${decisionKind.enum.set}
      AND explicit_question.value->>'question' = ${PURCHASE_LINK_QUESTION}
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
        WHERE newer.kind = 'target_outcome' AND newer.state = ${sqlEnumConstant(runStatus, "completed")}
          AND left(newer.result #>> '{target,entityId}',64) = "Email".id::text
          AND newer.result #>> '{target,entityId}' = "Email".id::text
          AND newer."completedAt" > explicit_question.at
      )
  )
)`;

const emailImportQuestionReason = sql`CASE
          WHEN ${currentDistinctChoice} AND NOT ${currentPurchaserChoice}
            THEN ${EMAIL_IMPORT_RESEARCH}
          WHEN ${unansweredPurchaseLinkQuestion} THEN ${PURCHASE_LINK_QUESTION_REASON}
          WHEN ${currentPurchaserChoice} OR ${currentDistinctChoice}
            THEN ${EMAIL_IMPORT_RESEARCH}
          WHEN EXISTS (
            SELECT 1 FROM "RunOperation" op
            WHERE op.kind = 'target_outcome' AND op.result->'mailOutcome' IS NOT NULL
              AND op.result #>> '{target,entityId}' = "Email".id::text
              AND op.result #>> '{mailOutcome,checksum}' = "Email".checksum
              AND op.result #>> '{mailOutcome,judgment,question}' = ${PURCHASER_QUESTION}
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
                WHERE newer.kind = 'target_outcome' AND newer.state = ${sqlEnumConstant(runStatus, "completed")}
                  AND left(newer.result #>> '{target,entityId}',64) = "Email".id::text
                  AND newer.result #>> '{target,entityId}' = "Email".id::text
                  AND newer."completedAt" > op."completedAt")
          ) THEN ${PURCHASER_QUESTION_REASON} || coalesce(lower(substring("Email".sender from '@([^>[:space:]]+)')), 'an unknown sender')
          ELSE ${EMAIL_IMPORT_RESEARCH} END`;

export async function readEmailImportQuestionReasons(
  db: Database,
  records: { ids: readonly string[] } | { shortcodes: readonly string[] },
) {
  const ids = "ids" in records ? records.ids : records.shortcodes;
  if (!ids.length) return [];
  const admission =
    "ids" in records
      ? sql`id = ANY(${textArrayParam(ids)}::uuid[])`
      : sql`shortcode = ANY(${textArrayParam(ids)})`;
  const { rows } = await repositoryQueries(db).execute<{
    id: string;
    shortcode: string;
    reason: string;
  }>(sql`
    SELECT id, shortcode, ${emailImportQuestionReason} AS reason
    FROM "Email" WHERE ${admission}
      AND status = ${sqlEnumConstant(emailStatus, "unsettled")} AND ${notDeleted("Email")}
  `);
  return rows;
}

export async function readPublishedEmailImportHold(
  db: Database,
  memberPartyId: LedgerPartyId,
  shortcode: string,
) {
  const { rows } = await repositoryQueries(db).execute<{
    id: string;
    gap: unknown;
  }>(sql`
    SELECT e.id, offered.gap
    FROM "Email" e
    JOIN "ScopeState" s ON s."scopeKind" = 'emailState' AND s."scopeKey" = e.id::text
    CROSS JOIN LATERAL jsonb_array_elements(s.gaps) offered(gap)
    WHERE e.shortcode = ${shortcode} AND e."ledgerPartyId" = ${memberPartyId}::uuid
      AND ${notDeleted("e")} AND s."mergedIntoKey" IS NULL
      AND (offered.gap @> '{"workClass":"member_hold","holdKind":"identity_ambiguity"}'::jsonb
        OR (offered.gap @> '{"actor":"agent","cohort":"email:import-gap"}'::jsonb
          AND starts_with(offered.gap->>'input', ${PURCHASER_QUESTION_REASON})))
  `);
  if (!rows.length) return null;
  const gaps = rows.flatMap((row) => {
    const parsed = kernelGap.safeParse(row.gap);
    return parsed.success ? [parsed.data] : [];
  });
  const link = gaps.find((gap) => gap.input === PURCHASE_LINK_QUESTION_REASON);
  if (link) return link;
  const [question] = await readEmailImportQuestionReasons(db, {
    ids: [rows[0]!.id],
  });
  return gaps.find((gap) => gap.input === question?.reason) ?? null;
}
