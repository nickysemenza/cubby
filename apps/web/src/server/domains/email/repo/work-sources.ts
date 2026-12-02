import { emailFiltersSchema } from "@cubby/schemas/email";
import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  gapWorkClass,
  kernelGapKind,
  memberHoldKind,
} from "@cubby/schemas/kernel/stage";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { runStatus } from "@cubby/schemas/run-fields";
import { workExecutor } from "@cubby/schemas/work-queue";
import { and, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import {
  emailImportGapWhere,
  emailReadSnapshot,
} from "~/server/db/read-snapshot-schema";
import { email } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { emailScaffold } from "~/server/domains/email/repo/email";
import {
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
} from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";
import { isoText } from "~/server/kernel/sql-time";

const declaration = gapDeclaration("email", "dynamic");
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
const { human, agent, automatic } = workExecutor.enum;

/** A typed purchaser or Purchase-link question offers an identity decision. */
const importGap: WorkSource = {
  id: "email:import-gap",
  preserveReason: true,
  family: "email",
  executor: "dynamic",
  entity: "email",
  link: { kind: "record" },
  reasons: [{ key: "email:import-gap", label: "Unresolved mail import" }],
  candidates: async (db, scope) => {
    const questionReason = sql`CASE
          WHEN ${currentDistinctChoice} AND NOT ${currentPurchaserChoice}
            THEN ${importGap.reasons[0]!.label}
          WHEN ${unansweredPurchaseLinkQuestion} THEN ${PURCHASE_LINK_QUESTION_REASON}
          WHEN ${currentPurchaserChoice} OR ${currentDistinctChoice}
            THEN ${importGap.reasons[0]!.label}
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
          ELSE ${importGap.reasons[0]!.label} END`;
    const reason = sql`mail_gap.reason`;
    return {
      query: selectWorkCandidates(db, importGap, {
        entity: "email",
        id: sql`${email.shortcode}`,
        name: sql`coalesce("Email".subject, 'Email')`,
        owners: sql`ARRAY["Email"."ledgerPartyId"]`,
        exclusiveOwner: sql`"Email"."ledgerPartyId"`,
        date: householdDaySql(sql`"Email"."receivedAt"`),
        executor: sql`CASE WHEN (${reason}) = ${importGap.reasons[0]!.label}
          THEN ${agent} ELSE ${human} END`,
        reason,
        cause: sql`jsonb_build_object(
          'reconciler', ${importGap.id}::text, 'gapKind', ${kernelGapKind.enum.decision}::text,
          'workClass', CASE WHEN (${reason}) = ${importGap.reasons[0]!.label} THEN ${gapWorkClass.enum.agent_work}::text ELSE ${gapWorkClass.enum.member_hold}::text END,
          'holdKind', CASE WHEN (${reason}) <> ${importGap.reasons[0]!.label} THEN ${memberHoldKind.enum.identity_ambiguity}::text END,
          'since', ${isoText(sql`coalesce(${emailReadSnapshot.relationshipFactsComputedAt}, ${email.createdAt})`)}
        )`,
        reasonKeys: [importGap.id],
      })
        .from(sql`(
          SELECT "entityId", "relationshipFactsComputedAt" FROM ${emailReadSnapshot}
          WHERE ${emailImportGapWhere(sql`${emailReadSnapshot.relationshipFacts}`)} OFFSET 0
        ) "EmailReadSnapshot"`)
        .innerJoin(
          sql`LATERAL (
          SELECT id, shortcode, subject, checksum, sender, "ledgerPartyId", "receivedAt", "createdAt"
          FROM ${email} WHERE ${email.id} = ${emailReadSnapshot.entityId}
            AND ${email.status} = ${sqlEnumConstant(emailStatus, "unsettled")} AND ${notDeleted(email)}

          OFFSET 0
        ) "Email"`,
          sql`true`,
        )
        .crossJoinLateral(
          sql`(SELECT (${questionReason})::text AS reason OFFSET 0) mail_gap`,
        )
        .where(and(recordScope(scope, sql`${email.shortcode}`))),
    };
  },
};
/** Email quality gaps never need the member; import and preview gaps close
 * through background Mail import. */
export const emailWorkSources: WorkSource[] = [
  {
    ...declaration,
    candidates: async (db, scope) => {
      const readGap = gapPublicationRead({ scope, entity: "email" });
      if (!readGap) return null;
      const baseWhere = await emailScaffold.prepareWhere(
        db,
        emailFiltersSchema.parse(readGap.filters),
      );
      return selectWorkGapCandidates(db, declaration, {
        table: email,
        readGap,
        where: and(baseWhere, recordScope(scope, sql`${email.shortcode}`)),
        columns: {
          entity: "email",
          id: sql`${email.shortcode}`,
          name: sql`coalesce("Email".subject, 'Email')`,
          owners: sql`ARRAY["Email"."ledgerPartyId"]`,
          exclusiveOwner: sql`"Email"."ledgerPartyId"`,
          date: householdDaySql(sql`"Email"."receivedAt"`),
          // Deciding relevance is reversible (a correction re-reads the
          // original), so uncertain or unpublished relevance and a missing
          // original are an agent's; import and preview gaps wait on Mail import.
          executor: sql`CASE
            WHEN ${readGap.missingInputs} THEN ${agent}
            WHEN ${readGap.failed("email_relevance_undecided")} THEN ${agent}
            WHEN ${readGap.failed("email_original_missing")} THEN ${agent}
            ELSE ${automatic} END`,
        },
      });
    },
  },
  importGap,
];
