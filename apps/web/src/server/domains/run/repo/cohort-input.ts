import { entitySchema } from "@cubby/schemas/entity-core";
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

/** Match a current, actionable hold for this record. Completion also requires a new hold. */
export const cohortHasMemberChoice = (
  id: SQL,
  subject: SQL,
  since: SQL = sql`'-infinity'::timestamptz`,
) => sql`EXISTS (
  SELECT FROM "ScopeState" scope CROSS JOIN LATERAL jsonb_array_elements(scope.gaps) gap
  WHERE scope."mergedIntoKey" IS NULL
    AND gap->>'workClass'=${gapWorkClass.enum.member_hold}
    AND gap->>'holdKind' IN (${"duplicate"}, ${"settlement_conflict"}, ${"identity_ambiguity"})
    AND (gap->>'since')::timestamptz >= ${since}
    AND EXISTS (
      SELECT FROM jsonb_array_elements(gap->'actions') action
      WHERE scope."scopeKey" IN (${id}::text, ${subject}, 'work:' || ${subject})
        OR ${subject} IN (action->>'subject', action->>'field')
    )
)`;

/** A source wait reported by the Pi counts only while its owner has a durable scheduled wake. */
export const scheduledCohortSourceWait = (
  id: SQL,
  subject: SQL,
  reconciler: string,
) => sql`(
  SELECT jsonb_build_object('reason', gap->>'input', 'until', gap->>'until')
  FROM "ScopeState" scope JOIN "ScopeDirty" wake USING ("scopeKind", "scopeKey")
  CROSS JOIN LATERAL jsonb_array_elements(scope.gaps) gap
  WHERE scope."mergedIntoKey" IS NULL AND scope."scopeKind"=${reconciler}
    AND scope."scopeKey" IN (${id}::text, ${subject}, 'work:' || ${subject})
    AND gap->>'workClass'=${gapWorkClass.enum.evidence_wait}
    AND gap->>'actor' LIKE 'source:%'
    AND (gap->>'until')::timestamptz > now()
    AND wake."availableAt" > now() AND isfinite(wake."availableAt")
    AND wake."availableAt" <= (gap->>'until')::timestamptz AT TIME ZONE 'UTC'
  ORDER BY (gap->>'until')::timestamptz LIMIT 1
)`;

/** A completed assignment's wait is owed only until its next durable input. */
export function currentCohortWaits(record?: SQL) {
  return sql`
    SELECT binding.shortcode, binding.kind, session."ledgerPartyId" AS owner,
      receipt.result #>> '{wait,reason}' AS reason,
      receipt.result #> '{wait,shared}' = 'true'::jsonb AS shared,
      coalesce(receipt.result #> '{wait,attempted}', 'false'::jsonb) = 'true'::jsonb AS attempted,
      coalesce(receipt.result #> '{wait,unreported}', 'false'::jsonb) = 'true'::jsonb AS unreported,
      receipt.result #>> '{wait,cause}' AS cause, session."endedAt" AS ended,
      ${cohortHasMemberChoice(sql`binding.id`, sql`binding.kind || ':' || binding.id`)} AS "memberHold"
    FROM "Run" session
    JOIN "RunOperation" assignment ON assignment."runId" = session.id
    JOIN "Entity" binding ON assignment."operationId" = 'member-session:' || binding.shortcode
      AND binding.id::text = assignment.result->>'entityId'
      AND binding.kind = assignment.result->>'entityKind'
    LEFT JOIN "RunOperation" cohort ON cohort."runId" = session.id AND cohort."operationId" = 'cohort'
    LEFT JOIN LATERAL (
      SELECT offer FROM jsonb_array_elements(coalesce(cohort.result->'work', '[]'::jsonb)) offer
      WHERE offer->>'record' = binding.shortcode LIMIT 1
    ) offer ON true
    CROSS JOIN LATERAL (
      SELECT CASE WHEN assignment.result ? 'wait' THEN assignment.result
        WHEN assignment.state = ${runStatus.enum.failed} AND offer.offer IS NOT NULL THEN
          jsonb_build_object('wait', jsonb_build_object(
            'unreported', true, 'cause', coalesce(cohort.result->>'workCause', cohort.result->>'cause'),
            'gap', offer.offer->'gap', 'fields', coalesce(offer.offer->'fields', '[]'::jsonb),
            'sourceChecksum', offer.offer->'sourceChecksum'))
        ELSE assignment.result END AS result
    ) receipt
    WHERE session.purpose = ${runPurpose.enum.agent_work} AND session.status IN (${runStatus.enum.completed}, ${runStatus.enum.needs_review}, ${runStatus.enum.failed}, ${runStatus.enum.dispatch_failed})
      AND session."endedAt" IS NOT NULL AND ${notDeleted("session")}
      AND assignment.kind = 'member_session_assignment' AND assignment.state IN (${runStatus.enum.completed}, ${runStatus.enum.failed})
      AND receipt.result ? 'wait'
      AND coalesce((receipt.result #>> '{wait,until}')::timestamptz, 'infinity'::timestamptz) > now()
      AND ${notDeleted("binding")} AND binding."mergedIntoId" IS NULL
      AND ${record ? sql`binding.shortcode = ${record}` : sql`true`}
      AND NOT (
        coalesce(receipt.result #>> '{wait,unreported}' = 'true', false) AND
        coalesce(${cohortInputAt(sql`binding.id`, sql`binding.kind || ':' || binding.id`, sql`session.id`)}
          > assignment."startedAt", false)
      )
      AND NOT EXISTS (
        SELECT FROM "Decision" d
        WHERE d.at > assignment."startedAt" AND d."actorKind" = ${decisionActorKind.enum.member}
          AND (
            (d.subject = binding.kind || ':' || binding.id
              AND (receipt.result #> '{wait,fields}') ? d.field)
            OR (receipt.result #> '{wait,memberChoice}' = 'true'::jsonb
              AND d.channel = ${"identity"} AND binding.kind || ':' || binding.id IN (d.subject, d.field))
          )
      )
      AND NOT EXISTS (
        SELECT FROM "AuditLog" a
        WHERE a."entityId" = binding.id AND a."createdAt" > assignment."startedAt"
          AND a.provenance IS NULL AND a.channel <> ${"system"}
          AND NOT EXISTS (
            SELECT FROM "Run" writer WHERE writer.id = a."runId" AND ${notDeleted("writer")}
              AND writer.purpose = ${runPurpose.enum.agent_work}
          )
          AND EXISTS (
            SELECT FROM jsonb_array_elements_text(coalesce(receipt.result #> '{wait,fields}', '[]'::jsonb)) field
            WHERE a.changes ? field
          )
      )
      AND NOT EXISTS (
        SELECT FROM "ScopeState" source
        CROSS JOIN LATERAL jsonb_array_elements(source.gaps) changed(gap)
        WHERE source."scopeKind" = split_part(receipt.result #>> '{wait,cause}', '/', 2)
          AND source."scopeKey" IN (binding.id::text, binding.kind || ':' || binding.id,
            'work:' || binding.kind || ':' || binding.id)
          AND source."mergedIntoKey" IS NULL
          AND changed.gap->>'kind' = split_part(receipt.result #>> '{wait,cause}', '/', 3)
          AND changed.gap->>'input' = receipt.result #>> '{wait,gap}'
          AND changed.gap->>'inputHash' IS NOT NULL
          AND (changed.gap->>'since')::timestamptz > assignment."startedAt"
      )
      AND NOT EXISTS (
        SELECT FROM "RunOperation" preparation
        WHERE binding.kind = ${entitySchema.enum.run} AND preparation."runId" = binding.id
          AND preparation."completedAt" > assignment."startedAt"
          AND preparation.kind = 'prepare_purchase_import'
          AND preparation.state = ${runStatus.enum.completed}
          AND split_part(receipt.result #>> '{wait,cause}', '/', 2) = 'preparedImport'
      )
      AND NOT EXISTS (
        SELECT FROM "Email" original
        WHERE split_part(receipt.result #>> '{wait,cause}', '/', 1) = 'email:email'
          AND original.id = binding.id AND ${notDeleted("original")}
          AND original.checksum <> (receipt.result #>> '{wait,sourceChecksum}')
      )
      AND NOT EXISTS (
        SELECT FROM "SourceOrderObservation" original
        WHERE split_part(receipt.result #>> '{wait,cause}', '/', 1) = 'order-source-review'
          AND original."purchaseId" = binding.id
          AND original."createdAt" > assignment."startedAt"
          AND original."runId" IS DISTINCT FROM session.id
      )
  `;
}

/** A wait replaces only the original Agent work cause, even on a multi-gap record. */
export const cohortWorkWaitDeferral = () => sql`
  executor = ${workExecutor.enum.agent} AND work.id IS NOT NULL AND work.entity IS NOT NULL AND (
    work.entity, work.id, concat(work.source, '/', coalesce(work.cause->>'reconciler',''),
      '/', coalesce(work.cause->>'gapKind',''), '/', ${gapWorkClass.enum.agent_work}::text)
  ) IN (
    SELECT waiting.kind, waiting.shortcode, waiting.cause FROM (${currentCohortWaits()}) waiting WHERE NOT waiting.attempted AND NOT waiting.unreported
  )
`;
