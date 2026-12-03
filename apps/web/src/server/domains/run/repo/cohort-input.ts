import { decisionActorKind, gapWorkClass } from "@cubby/schemas/kernel/stage";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { workExecutor } from "@cubby/schemas/work-queue";
import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";

/** Timestamp of a new input for a record. Projection and reconciliation audit rows cannot reopen it. */
export function cohortInputAt(id: SQL, subject: SQL, previous: SQL) {
  return sql`greatest(
    (select max(a."createdAt") from "AuditLog" a where a."entityId"=${id}::uuid
      and a.provenance IS NULL and a."runId" IS DISTINCT FROM ${previous}::uuid),
    (select max(d.at) from "Decision" d where d."actorKind"=${decisionActorKind.enum.member} and ${subject} in (d.subject,d.other)),
    (select max(ans."createdAt") from "AskScope" s join "Answer" ans on ans."askId"=s."askId"
      where s."scopeKey" in (${id}::text,${subject}) and not exists (
        select 1 from "Run" producer
        where producer.id in (ans."runId",s."runId") and (producer.id=${previous} or producer."parentRunId"=${previous}))),
    (select max(o."completedAt") from "RunOperation" o
      where o."runId" = ${id}::uuid AND ${subject} = 'run:' || o."runId"
        AND o.kind = 'prepare_purchase_import' AND o.state = ${runStatus.enum.completed}),
    (select max(obs."createdAt") from "SourceOccurrence" o join "SourceTransactionRecord" obs on obs.id=o."currentObservationId"
      where ${notDeleted("o")} and ${notDeleted("obs")} and o."acceptedTransactionId"=${id}::uuid)
  )`;
}

/** A completed assignment's wait is owed only until its next durable input. */
export function currentCohortWaits(record?: SQL) {
  return sql`
    SELECT binding.shortcode, binding.kind, session."ledgerPartyId" AS owner,
      assignment.result #>> '{wait,reason}' AS reason,
      assignment.result #>> '{wait,cause}' AS cause, session."endedAt" AS ended
    FROM "Run" session
    JOIN "RunOperation" assignment ON assignment."runId" = session.id
    JOIN "Entity" binding ON assignment."operationId" = 'member-session:' || binding.shortcode
      AND binding.id::text = assignment.result->>'entityId'
      AND binding.kind = assignment.result->>'entityKind'
    WHERE session.purpose = ${runPurpose.enum.agent_work} AND session.status = ${runStatus.enum.completed}
      AND session."endedAt" IS NOT NULL AND ${notDeleted("session")}
      AND assignment.kind = 'member_session_assignment' AND assignment.state = ${runStatus.enum.failed}
      AND assignment.result ? 'wait'
      AND ${notDeleted("binding")} AND binding."mergedIntoId" IS NULL
      AND ${record ? sql`binding.shortcode = ${record}` : sql`true`}
      AND coalesce(${cohortInputAt(sql`binding.id`, sql`binding.kind || ':' || binding.id`, sql`session.id`)}, '-infinity')
        <= assignment."startedAt"
      AND NOT EXISTS (
        SELECT FROM "ScopeState" scope
        WHERE scope."scopeKey" = binding.id::text AND scope."mergedIntoKey" IS NULL
          AND scope.gaps @> jsonb_build_array(jsonb_build_object('workClass', ${gapWorkClass.enum.member_hold}::text))
      )
  `;
}

/** A wait replaces only the original Agent work cause, even on a multi-gap record. */
export const cohortWorkWaitDeferral = () => sql`
  executor = ${workExecutor.enum.agent} AND EXISTS (
    SELECT FROM (${currentCohortWaits(sql`work.id`)}) waiting
    WHERE waiting.kind = work.entity
      AND waiting.cause = concat(work.source, '/', coalesce(work.cause->>'reconciler',''),
        '/', coalesce(work.cause->>'gapKind',''), '/', ${gapWorkClass.enum.agent_work}::text)
  )`;
