import { entitySchema } from "@cubby/schemas/entity-core";
import { decisionActorKind, gapWorkClass } from "@cubby/schemas/kernel/stage";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { workExecutor } from "@cubby/schemas/work-queue";
import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";

const UNREPORTED_ATTEMPT_LIMIT = 2;

/** Timestamp of a new input for a record. Projection and reconciliation audit rows cannot reopen it. */
function cohortInputAt(id: SQL, kind: SQL, previous: SQL) {
  const subject = sql`${kind} || ':' || ${id}::text`;
  return sql`greatest(
    (select max(a."createdAt") from "AuditLog" a where a."entityKind"=${kind} AND a."entityId"=${id}::uuid
      and a.provenance IS NULL and a."runId" IS DISTINCT FROM ${previous}::uuid),
    (select max(d.at) from "Decision" d where d."actorKind"=${decisionActorKind.enum.member} and ${subject} in (d.subject,d.other)),
    (select max(ans."createdAt") from "AskScope" s
      join "Ask" question on question.id=s."askId"
      join lateral (
        select answer."createdAt", answer."runId" from "Answer" answer
        where answer."inputHash"=question."inputHash" and answer."askId"=question.id
        offset 0
      ) ans on true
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
    AND scope.gaps @> ${JSON.stringify([{ workClass: gapWorkClass.enum.member_hold }])}::jsonb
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

/**
 * Return the latest assignment outcome for each record and cause on its current input.
 * Expired retry receipts still count toward the per-revision cap. Only scheduled
 * evidence waits expire on the clock.
 */
export function currentCohortWaits(
  record?: SQL,
  { evidenceOnly = false } = {},
) {
  const assignments = sql`
    SELECT assignment.*, session.id AS "cohortId",
      session."ledgerPartyId" AS owner, session."endedAt" AS ended
    FROM "Run" session
    JOIN LATERAL (
      SELECT assignment."operationId", assignment."startedAt", assignment.result,
        coalesce(assignment.result #> '{wait,attempted}', 'false'::jsonb) = 'true'::jsonb AS attempted,
        coalesce(assignment.result #> '{wait,unreported}', 'false'::jsonb) = 'true'::jsonb AS unreported
      FROM "RunOperation" assignment
      WHERE assignment."runId" = session.id
        AND assignment.kind = 'member_session_assignment'
        AND assignment.state IN (${runStatus.enum.completed}, ${runStatus.enum.failed})
        AND assignment.result ? 'wait'
        ${record ? sql`AND assignment."operationId" = 'member-session:' || ${record}` : sql``}
      OFFSET 0
    ) assignment ON true
    -- Both routine values use the leading column of the live Run index.
    WHERE session.routine IN (true, false) AND session.purpose = ${runPurpose.enum.agent_work} AND session.status IN (${runStatus.enum.completed}, ${runStatus.enum.needs_review}, ${runStatus.enum.failed}, ${runStatus.enum.dispatch_failed})
      AND session."endedAt" IS NOT NULL AND ${notDeleted("session")}
  `;
  // Evidence reads keep newer attempt rows for the same cause, so an older
  // evidence wait cannot supersede the latest outcome.
  return sql`
    WITH waiting AS MATERIALIZED (${assignments}),
    ${
      evidenceOnly
        ? sql`potential_evidence AS MATERIALIZED (
          SELECT result->>'entityId' AS entity, result #>> '{wait,cause}' AS cause
          FROM waiting GROUP BY 1, 2
          HAVING bool_or(NOT unreported) OR count(*) FILTER (WHERE unreported) >= ${UNREPORTED_ATTEMPT_LIMIT}
        ),`
        : sql``
    }
    current_revision AS (
    SELECT binding.id, binding.shortcode, binding.kind, assignment.owner,
      assignment.result #>> '{wait,reason}' AS reason,
      assignment.result #> '{wait,shared}' = 'true'::jsonb AS shared,
      assignment.attempted, assignment.unreported,
      assignment.result #>> '{wait,cause}' AS cause, assignment.ended,
      assignment."cohortId",
      (assignment.result #>> '{wait,until}')::timestamptz AS "waitUntil"
    FROM waiting assignment
    ${
      evidenceOnly
        ? sql`JOIN potential_evidence candidate ON candidate.entity = assignment.result->>'entityId'
          AND candidate.cause IS NOT DISTINCT FROM (assignment.result #>> '{wait,cause}')`
        : sql``
    }
    JOIN LATERAL (
      SELECT binding.id, binding.shortcode, binding.kind FROM "Entity" binding
      WHERE binding.id = CASE WHEN pg_input_is_valid(assignment.result->>'entityId', ${"uuid"})
        THEN (assignment.result->>'entityId')::uuid END
        AND binding.id::text = assignment.result->>'entityId'
        AND assignment."operationId" = 'member-session:' || binding.shortcode
        AND binding.kind = assignment.result->>'entityKind'
        AND ${notDeleted("binding")} AND binding."mergedIntoId" IS NULL
        AND ${record ? sql`binding.shortcode = ${record}` : sql`true`}
      OFFSET 0
    ) binding ON true
    WHERE CASE WHEN assignment.result #>> '{wait,sourceChecksum}' IS NOT NULL THEN EXISTS (
        SELECT FROM "Email" original
        WHERE original.id = binding.id AND ${notDeleted("original")}
          AND original.checksum = (assignment.result #>> '{wait,sourceChecksum}')
          AND (original.classification IS NULL OR original.classification = ${mailboxClassification.enum.uncertain})
      ) ELSE
      CASE WHEN (assignment.attempted OR assignment.unreported) AND assignment.result #>> '{wait,gapSince}' IS NULL
        THEN NOT coalesce(${cohortInputAt(sql`binding.id`, sql`binding.kind`, sql`assignment."cohortId"`)}
          > assignment."startedAt", false)
        ELSE true END
      AND NOT EXISTS (
        SELECT FROM "Decision" d
        WHERE d.at > assignment."startedAt" AND d."actorKind" = ${decisionActorKind.enum.member}
          AND d.subject = binding.kind || ':' || binding.id
          AND (assignment.result #> '{wait,fields}') ? d.field
      )
      AND CASE WHEN assignment.result #> '{wait,memberChoice}' = 'true'::jsonb THEN NOT EXISTS (
        SELECT FROM "Decision" d
        WHERE d.at > assignment."startedAt" AND d."actorKind" = ${decisionActorKind.enum.member}
          AND d.channel = ${"identity"} AND binding.kind || ':' || binding.id IN (d.subject, d.field)
      ) ELSE true END
      AND NOT EXISTS (
        SELECT FROM "AuditLog" a
        WHERE a."entityKind" = binding.kind AND a."entityId" = binding.id AND a."createdAt" > assignment."startedAt"
          AND a.provenance IS NULL AND a.channel <> ${"system"}
          AND NOT EXISTS (
            SELECT FROM "Run" writer WHERE writer.id = a."runId" AND ${notDeleted("writer")}
              AND writer.purpose = ${runPurpose.enum.agent_work}
          )
          AND EXISTS (
            SELECT FROM jsonb_array_elements_text(coalesce(assignment.result #> '{wait,fields}', '[]'::jsonb)) field
            WHERE a.changes ? field
          )
      )
      AND NOT EXISTS (
        SELECT FROM "ScopeState" source
        CROSS JOIN LATERAL jsonb_array_elements(source.gaps) changed(gap)
        WHERE source."scopeKind" = split_part(assignment.result #>> '{wait,cause}', '/', 2)
          AND source."scopeKey" IN (
            SELECT unnest(ARRAY[binding.id::text, binding.kind || ':' || binding.id,
              'work:' || binding.kind || ':' || binding.id])
            UNION ALL
            SELECT k."scopeKey" FROM "RecordKey" k
            WHERE k.entity = binding.kind AND k."entityId" = binding.id
              AND k."scopeKind" = split_part(assignment.result #>> '{wait,cause}', '/', 2)
              AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL)
          AND source."mergedIntoKey" IS NULL
          AND changed.gap->>'kind' = split_part(assignment.result #>> '{wait,cause}', '/', 3)
          AND (assignment.result #>> '{wait,gapSince}' IS NOT NULL OR (
            changed.gap->>'inputHash' IS NOT NULL AND changed.gap->>'input' = assignment.result #>> '{wait,gap}'))
          AND (changed.gap->>'since')::timestamptz > greatest(
            (assignment.result #>> '{wait,gapSince}')::timestamptz, assignment."startedAt" AT TIME ZONE 'UTC')
      )
      AND NOT EXISTS (
        SELECT FROM "RunOperation" preparation
        WHERE binding.kind = ${entitySchema.enum.run} AND preparation."runId" = binding.id
          AND preparation."completedAt" > assignment."startedAt"
          AND preparation.kind = 'prepare_purchase_import'
          AND preparation.state = ${runStatus.enum.completed}
          AND split_part(assignment.result #>> '{wait,cause}', '/', 2) = 'preparedImport'
      )
      AND CASE WHEN split_part(assignment.result #>> '{wait,cause}', '/', 1) = 'order-source-review' THEN NOT EXISTS (
        SELECT FROM "SourceOrderObservation" original
        WHERE original."purchaseId" = binding.id
          AND original."createdAt" > assignment."startedAt"
          AND original."runId" IS DISTINCT FROM assignment."cohortId"
      ) ELSE true END
    END
    ), latest AS (
      SELECT DISTINCT ON (id, cause) current_revision.*,
        count(*) FILTER (WHERE unreported) OVER (PARTITION BY id, cause) AS failures
      FROM current_revision
      ORDER BY id, cause, ended DESC, "cohortId" DESC
    )
    SELECT id, shortcode, kind, owner, shared, attempted, unreported, cause, ended,
      CASE
        WHEN attempted THEN 'Waiting for new evidence. The agent found no proof in this revision.'
        WHEN unreported AND failures >= ${UNREPORTED_ATTEMPT_LIMIT} THEN 'Waiting for new evidence. The agent could not verify an outcome after two attempts.'
        ELSE reason
      END AS reason,
      CASE WHEN unreported AND failures < ${UNREPORTED_ATTEMPT_LIMIT} THEN
        coalesce("waitUntil", (ended AT TIME ZONE 'UTC') + interval '1 hour') END AS "retryAt"
    FROM latest
    WHERE attempted OR unreported OR "waitUntil" IS NULL OR "waitUntil" > now()
  `;
}

/** A wait replaces only the original Agent work cause, even on a multi-gap record. */
export const cohortWorkWaitDeferral = () => sql`
  executor = ${workExecutor.enum.agent} AND work.id IS NOT NULL AND work.entity IS NOT NULL AND (
    work.entity, work.id, concat(work.source, '/', coalesce(work.cause->>'reconciler',''),
      '/', coalesce(work.cause->>'gapKind',''), '/', ${gapWorkClass.enum.agent_work}::text)
  ) IN (
    SELECT waiting.kind, waiting.shortcode, waiting.cause FROM (${currentCohortWaits(undefined, { evidenceOnly: true })}) waiting WHERE waiting."retryAt" IS NULL
  )
`;
