import type { ActorContext } from "@cubby/schemas/context";
import { ImageStatus } from "@cubby/schemas/image";
import {
  imageProcessingJobKind,
  imageProcessingJobState,
} from "@cubby/schemas/image-processing";
import {
  backgroundWork,
  PREPARED_IMPORT_SCOPE,
  STATEMENT_HISTORY_FAILURE_SCOPE,
  STALE_STATEMENT_ACCEPTANCE,
  STALE_STATEMENT_ACCOUNT,
  STALE_STATEMENT_OBSERVATION,
  type BackgroundWork,
} from "@cubby/schemas/kernel/background-work";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
  MAIL_DISCOVERY_ADMISSION_WAIT,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { RUN_ASK_OUTCOME_WAIT } from "@cubby/schemas/run-fields";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION } from "~/server/domains/image-processing/repo/processor-policy";
import { recordedPurchaseItemisationWait } from "~/server/domains/purchase-import/repo/work-sources";
import { loadRunController } from "~/server/domains/run/repo/control-scope";
import { PREPARED_IMPORT_PRODUCTS } from "~/server/domains/run/repo/prepared-import-work";
import {
  HOSTED_TURN_RETIREMENT_PASS,
  PURCHASE_AGENT_TURN_FEATURE,
  retiringHostedTurnsFor,
} from "~/server/domains/run/repo/run-work-retirement";
import { parkedMailDiscoveryPredicate } from "~/server/domains/run/repo/work-attention";
import { workRunVisibleTo } from "~/server/domains/run/repo/work-owners";
import { CLASSIFY_HISTORY } from "~/server/domains/transaction-import/repo/statement-history";
import {
  passCanRunNow,
  scopeCanRunNow,
} from "~/server/domains/work/repo/background-work-admission";
import { kernelWorkRows } from "~/server/domains/work/repo/kernel-diagnostics";
import { catalogResearchWaits } from "~/server/generic/data-quality/repo/sql";
import {
  askRecoveryPolicies,
  askFeatureIn,
  askRunPaused,
  askRunCanProduce,
  askRunOwnerMode,
  terminalAskRecovery,
  terminalAskRecoveryAt,
} from "~/server/kernel/ask-rejection";
import {
  memberAskRetryGaps,
  unknownAskScope,
} from "~/server/kernel/ask-retry-publication";
import {
  freeAt,
  livePartitionClaims,
  runnerAskKinds,
} from "~/server/kernel/claim";
import { evidenceVisibleTo } from "~/server/kernel/define";
import { productionKernel } from "~/server/kernel/kernel";
import { passEligibleAt, passFreeAt } from "~/server/kernel/pass-timing";
import { isoText } from "~/server/kernel/sql-time";
import { jsonCursor } from "~/server/lib/json-cursor";

const RESEARCH_WAIT_LABEL = "Research evidence";

const groupCursor = jsonCursor(
  z.object({ group: z.string(), after: z.string() }),
  {
    invalid: "Invalid Background Work cursor.",
  },
);

/** Metadata only. Frozen provider inputs, cursors and raw failures stay in their owning reads. */
export async function readBackgroundWork(
  db: Database,
  viewer: ActorContext,
  input: {
    limit?: number;
    cursor?: string;
    summary?: boolean;
    itemId?: string;
    groupKey?: string;
  },
  now: Date = new Date(),
): Promise<BackgroundWork> {
  const cursor = input.cursor
    ? z
        .string()
        .transform((encoded, ctx) => {
          try {
            const decoded = groupCursor.decode(encoded);
            if (input.groupKey && decoded.group === input.groupKey)
              return decoded;
          } catch {
            // SILENT: invalid encoding and the wrong group share the same validation error.
          }
          ctx.addIssue({
            code: "custom",
            message: "Use a cursor from this Background Work group.",
            path: ["cursor"],
          });
          return z.NEVER;
        })
        .parse(input.cursor)
    : null;
  const limit = input.limit ?? 50;
  const pageOrder = input.groupKey
    ? sql`"itemId"`
    : sql`CASE state WHEN ${"active"}::text THEN 0 WHEN ${"eligible"}::text THEN 1 ELSE 2 END,
      "availableAt", "createdAt", kind, name, key`;
  const [kernel, controller] = await Promise.all([
    productionKernel(),
    viewer.runId ? undefined : loadRunController(db, viewer),
  ]);
  const viewerCanRunNow = Boolean(controller);
  const observedAt = now.toISOString();
  const observed = sql`${observedAt}::timestamp`;
  const asks = [...kernel.registry.asks.values()].map(
    ({ feature, label, claimLimit }) => ({
      feature,
      label,
      partition: claimLimit?.partition,
      slots: claimLimit?.slots,
    }),
  );
  const recovery = askRecoveryPolicies(kernel.registry.asks.values());
  const runnerFeatures = runnerAskKinds(kernel.registry).map(
    (kind) => kind.feature,
  );
  const routineAdmissionOpen = !quietHoursEnd(now);
  const protectedFacts = [...kernel.registry.evidence.values()]
    .filter((evidence) => evidence.ownership)
    .map((evidence) => {
      const columns = getTableColumns(evidence.table);
      const visible = evidenceVisibleTo(evidence.ownership, viewer.userId);
      return sql`SELECT ref.kind, ref.id FROM candidate_evidence ref
        LEFT JOIN ${evidence.table} ON ${columns.id}=CASE WHEN pg_input_is_valid(ref.id, ${"uuid"}::text) THEN ref.id::uuid END
        WHERE ref.kind=${evidence.kind} AND (${columns.id} IS NULL OR NOT ${visible})`;
    });
  const hiddenFacts = sql.join(
    [
      ...protectedFacts,
      sql`SELECT ref.kind, ref.id FROM candidate_evidence ref WHERE NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify([...kernel.registry.evidence.keys()])}::jsonb) registered(kind)
      WHERE registered.kind=ref.kind
    )`,
    ],
    sql` UNION ALL `,
  );
  const capabilityScopes = [...kernel.registry.machinery.values()].flatMap(
    (capability) =>
      [
        ...(capability.owning ? [capability.owning] : []),
        ...(capability.scopes ?? []),
      ].map((kind) => ({
        kind,
        entity: capability.entity,
      })),
  );
  const evidenceEntities = new Map(
    [...kernel.registry.evidence.values()].flatMap((evidence) =>
      evidence.entity
        ? [[getTableName(evidence.table), evidence.entity] as const]
        : [],
    ),
  );
  const consumerScopes = [
    { kind: "bankEvent", entity: "sourceOccurrence" },
    ...capabilityScopes,
    ...[...kernel.registry.reconcilers.values()].flatMap((reconciler) =>
      reconciler.writes.flatMap((target) => {
        const entity = target.entity ?? evidenceEntities.get(target.name);
        return entity ? [{ kind: reconciler.scope, entity }] : [];
      }),
    ),
  ];
  // A targeted control lookup resolves the same visibility rules for just its candidate.
  const itemId = input.itemId;
  const researchKey = sql`s."scopeKey" || ':' || md5(s.reason)`;
  const recovering = sql`"waitCause" IN ('late_answer_check', 'late_answer_cache', 'hosted_answer_publication')`;
  const itemisationWaitLabel = "Recorded Purchase itemisation";
  const waitingOnRun = sql`"waitCause" = 'run_paused'`;
  const autoRetry = sql`"waitCause" IN ('pass_retry', ${"attempt_limit_retrying"})`;
  const passesAttemptGate = sql`(attempts<maximum OR kind = ${"scope"} OR ${autoRetry})`;
  const visibleEligibility = sql`(${recovering} OR ${waitingOnRun}
    OR ((runnable OR "waitCause"='hosted_run_pass') AND NOT uncertain AND ${passesAttemptGate}))`;
  const groupId = sql`md5(jsonb_build_array(kind, name, label, routine, state, reason)::text)`;
  const read = await repositoryQueries(db).execute<{
    items: unknown;
    groups: unknown;
    count: number;
    imagesWaitingForDevice: number | null;
    nextAt: string | null;
    nextRoutineAt: string | null;
  }>(sql`
    WITH consumers AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(consumerScopes)}::jsonb) c(kind text, entity text)),
    kernel_work AS NOT MATERIALIZED (${kernelWorkRows(runnerFeatures, recovery, kernel.registry.passes.values(), kernel.registry.reconcilers.keys(), itemId)}),
    ask_rows AS NOT MATERIALIZED (
      SELECT a.*, a.name AS feature, a.key AS "inputHash", a."lastError" IS NOT NULL AS retrying
      FROM kernel_work a WHERE a.type = ${"ask"}
    ), open_asks AS MATERIALIZED (
      SELECT a.*, NULL::text AS "retryReason" FROM ask_rows a WHERE a.state <> ${"unknown"} AND NOT a.settled
      UNION ALL
      SELECT a.*, s."firstGap" FROM "ScopeState" s
      JOIN LATERAL (
        SELECT * FROM ask_rows a WHERE a.id = CASE WHEN pg_input_is_valid(s."scopeKey", ${"uuid"}) THEN s."scopeKey"::uuid END
          AND a.state = ${"unknown"}
        OFFSET 0
      ) a ON true
      WHERE s."scopeKind" = ${unknownAskScope}
        AND ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
    ), retry_reasons AS MATERIALIZED (
      SELECT hash, g.gap->>'input' AS reason
      FROM (${memberAskRetryGaps(controller?.ledgerPartyId ?? null)}) g
      CROSS JOIN LATERAL jsonb_array_elements_text(g.gap->'inputHashes') ref(hash)
    ), candidate_ask_links AS MATERIALIZED (
      SELECT s."askId", s."scopeKind", s."scopeKey", s."runId", s."createdAt"
      FROM open_asks a JOIN LATERAL (
        SELECT * FROM "AskScope" s WHERE s."askId"=a.id AND s."cancelledAt" IS NULL OFFSET 0
      ) s ON true
    ), open_passes AS MATERIALIZED (
      SELECT * FROM kernel_work WHERE type = ${"pass"}
    ), pass_targets AS (
      SELECT p.name, p.key, ${"fields"}::text AS "scopeKind", p.cursor->>'key' AS "scopeKey"
      FROM open_passes p
      WHERE p.name = 'fields.reconcile'
        AND p.cursor->>'key' ~ '^[A-Za-z][A-Za-z0-9_-]*:[0-9a-f-]{36}$'
      UNION ALL
      SELECT p.name,p.key,'bankEvent',p.cursor->>'active' FROM open_passes p
      WHERE p.name=${CLASSIFY_HISTORY}
    ), history_rows AS (
      SELECT DISTINCT ON (s."scopeKey") s."scopeKey" AS id,
        coalesce((stored.gap->>'since')::timestamp, s."reconciledAt", s."inputsChangedAt", now()) AS at,
        CASE WHEN stored.gap->>'input' = ${STALE_STATEMENT_OBSERVATION}
          THEN 'Waiting for fresh acceptance of the current observation'
          ELSE stored.gap->>'input' END AS reason
      FROM "ScopeState" s
      JOIN LATERAL (
        SELECT 1 FROM "SourceOccurrence" o
        WHERE o.id = CASE WHEN pg_input_is_valid(s."scopeKey", ${"uuid"}) THEN s."scopeKey"::uuid END
          AND ${notDeleted("o")} AND o."withdrawnAt" IS NULL AND o."supersededByOccurrenceId" IS NULL
          AND o.disposition = ${"open"} OFFSET 0
      ) live ON true CROSS JOIN LATERAL jsonb_array_elements(s.gaps) stored(gap)
      WHERE ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
        AND s."scopeKind" IN (${STATEMENT_HISTORY_FAILURE_SCOPE}, ${"bankEvent"})
        AND (s."scopeKind" = ${STATEMENT_HISTORY_FAILURE_SCOPE}
          OR (s."scopeKind" = 'bankEvent' AND (
            stored.gap->>'cohort' = ${STALE_STATEMENT_ACCEPTANCE}
            OR stored.gap->>'input' IN (${STALE_STATEMENT_ACCOUNT}, ${STALE_STATEMENT_OBSERVATION})
          )))
        ${itemId ? sql`AND md5('scope:bankEvent:' || s."scopeKey")=${itemId}` : sql``}
      ORDER BY s."scopeKey", (s."scopeKind" = ${STATEMENT_HISTORY_FAILURE_SCOPE}) DESC
    ), research_waits AS MATERIALIZED (
      SELECT DISTINCT s."scopeKey", ${researchKey} AS key, s.reason, s.at
      FROM (${catalogResearchWaits()}) s
      ${itemId ? sql`WHERE md5('scope:quality:' || ${researchKey})=${itemId}` : sql``}
    ), candidate_scopes AS MATERIALIZED (
      SELECT name AS "scopeKind", key AS "scopeKey" FROM kernel_work WHERE type = ${"scope"}
      UNION SELECT "scopeKind", "scopeKey" FROM candidate_ask_links
      UNION SELECT "scopeKind", "scopeKey" FROM pass_targets
      UNION SELECT 'bankEvent',id::text FROM history_rows
      UNION SELECT 'quality',"scopeKey" FROM research_waits
    ), candidate_evidence AS MATERIALIZED (
      SELECT DISTINCT input->${"fact"}::text->>${"kind"}::text AS kind, input->${"fact"}::text->>${"id"}::text AS id
      FROM candidate_scopes c JOIN LATERAL (
        SELECT s.inputs FROM "ScopeState" s
        WHERE s."scopeKind"=c."scopeKind" AND s."scopeKey"=c."scopeKey" OFFSET 0
      ) s ON true
      CROSS JOIN LATERAL jsonb_array_elements(s.inputs) input WHERE input->>${"kind"}::text=${"evidence"}::text
    ), candidate_records AS MATERIALIZED (
      SELECT c."scopeKind", c."scopeKey", k.entity, k."entityId" AS id FROM candidate_scopes c
      JOIN LATERAL (
        SELECT k.entity, k."entityId" FROM "RecordKey" k
        WHERE k."scopeKind"=c."scopeKind" AND k."scopeKey"=c."scopeKey"
          AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL OFFSET 0
      ) k ON true
      UNION
      SELECT c."scopeKind", c."scopeKey", consumer.entity,
        CASE WHEN pg_input_is_valid(c."scopeKey", ${"uuid"}::text) THEN c."scopeKey"::uuid END
      FROM candidate_scopes c JOIN consumers consumer ON consumer.kind=c."scopeKind"
      UNION
      SELECT c."scopeKind", c."scopeKey", split_part(c."scopeKey", ':', 1),
        CASE WHEN pg_input_is_valid(split_part(c."scopeKey", ':', 2), ${"uuid"}::text) THEN split_part(c."scopeKey", ':', 2)::uuid END
      FROM candidate_scopes c WHERE c."scopeKind" IN (${"fields"}::text, ${"quality"}::text)
      UNION
      SELECT c."scopeKind", c."scopeKey", ${"run"}::text,
        CASE WHEN pg_input_is_valid(c."scopeKey", ${"uuid"}::text) THEN c."scopeKey"::uuid END
      FROM candidate_scopes c WHERE c."scopeKind"=${"run"}::text
    ), prepared_runs AS MATERIALIZED (
      SELECT r.id, r."createdAt" FROM "ScopeState" s
      JOIN LATERAL (
        SELECT r.id, r."createdAt" FROM "Run" r
        WHERE r.id = CASE WHEN pg_input_is_valid(s."scopeKey", ${"uuid"}) THEN s."scopeKey"::uuid END
          AND ${notDeleted("r")} AND r."retiredAt" IS NULL AND r.status = ${"running"}
        OFFSET 0
      ) r ON true
      WHERE s."scopeKind" = ${PREPARED_IMPORT_SCOPE}
        AND s.gaps->0->>'workClass' = ${"evidence_wait"}
        AND ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
        ${itemId ? sql`AND md5(${"run:file_import:"}::text || r.id::text)=${itemId}` : sql``}
    ), candidate_runs AS MATERIALIZED (
      SELECT id FROM prepared_runs UNION

      SELECT p."runId" AS id FROM open_passes p WHERE p."runId" IS NOT NULL
      UNION SELECT "runId" FROM candidate_ask_links WHERE "runId" IS NOT NULL
      UNION SELECT target.id FROM candidate_records target WHERE target.entity=${"run"}::text AND target.id IS NOT NULL
    ), visible_runs AS MATERIALIZED (
      SELECT r.id, r.shortcode, r.status, r.purpose, r."failureCode", r."retiredAt", r."deletedAt",
        CASE WHEN r."failureCode"=${MAIL_DISCOVERY_ADMISSION_WAIT}
          AND r.progress #>> '{databaseRetry,until}' > ${isoText(observed)}
          THEN 'database_retry' ELSE r.progress #>> '{admissionRecovery,reason}' END AS "admissionReason",
        r.progress->>'slotYield' AS "slotYield",
        (r.status=${"paused"}::text AND r."failureCode"=${RUN_ASK_OUTCOME_WAIT}) AS "awaitingOutcome"
      FROM candidate_runs candidate JOIN LATERAL (
        SELECT r.* FROM "Run" r WHERE r.id=candidate.id
          AND ${notDeleted("r")} AND ${workRunVisibleTo(sql`r`, viewer.userId)}
        OFFSET 0
      ) r ON true
    ), hidden_facts AS (${hiddenFacts}),
    hidden_scopes AS (
      SELECT DISTINCT c."scopeKind", c."scopeKey" FROM candidate_scopes c JOIN LATERAL (
        SELECT s.inputs FROM "ScopeState" s WHERE s."scopeKind"=c."scopeKind" AND s."scopeKey"=c."scopeKey" OFFSET 0
      ) s ON true
      CROSS JOIN LATERAL jsonb_array_elements(s.inputs) input
      JOIN hidden_facts h ON h.kind=input->${"fact"}::text->>${"kind"}::text AND h.id=input->${"fact"}::text->>${"id"}::text
      WHERE input->>${"kind"}::text=${"evidence"}::text
      UNION
      SELECT target."scopeKind", target."scopeKey" FROM candidate_records target
      JOIN LATERAL (
        SELECT 1 FROM "Email" email
        LEFT JOIN "LedgerParty" party ON party.id=email."ledgerPartyId" AND ${notDeleted("party")}
        WHERE target.entity=${"email"}::text AND target.id=email.id
          AND ${notDeleted("email")} AND party."userId" IS DISTINCT FROM ${viewer.userId}
        OFFSET 0
      ) forbidden ON true
      UNION
      SELECT target."scopeKind", target."scopeKey" FROM candidate_records target
      WHERE target.entity=${"run"}::text AND NOT EXISTS (SELECT 1 FROM visible_runs r WHERE r.id=target.id)
    ), first_visible_ask_link AS (
      SELECT DISTINCT ON (s."askId") s."askId", s."runId", s."scopeKind", s."scopeKey"
      FROM candidate_ask_links s JOIN open_asks a ON a.id=s."askId"
      LEFT JOIN visible_runs requester ON requester.id=s."runId"
      WHERE NOT EXISTS (
        SELECT 1 FROM hidden_scopes h WHERE h."scopeKind"=s."scopeKind" AND h."scopeKey"=s."scopeKey"
      ) AND (s."runId" IS NULL OR requester.id IS NOT NULL)
      ORDER BY s."askId",
        CASE WHEN NOT (${askFeatureIn(sql`a`, recovery.runOwned)}) THEN 0
          WHEN ${askRunCanProduce("requester", askRunOwnerMode(sql`a`, recovery))} THEN 0
          WHEN requester.status IN (${"paused"}, ${"paused_auth"}, ${"paused_offline"}) THEN 1 ELSE 2 END,
        s."createdAt", s."scopeKind", s."scopeKey"
    ), retiring_hosted_turns AS MATERIALIZED (
      ${retiringHostedTurnsFor(sql`
        SELECT a.id FROM open_asks a JOIN first_visible_ask_link link ON link."askId"=a.id
        WHERE a.feature = ${PURCHASE_AGENT_TURN_FEATURE}`)}
    ), visible_asks AS MATERIALIZED (
      SELECT a.*, link."runId" AS "waitingRunId", link."scopeKind", link."scopeKey",
        (${askFeatureIn(sql`a`, recovery.runOwned)} AND ${askRunPaused(sql`a`, askRunOwnerMode(sql`a`, recovery))}) AS "runPaused",
        ${terminalAskRecovery(sql`a`, recovery)} AS "lateAnswerCheck",
        retiring.id IS NOT NULL AS "retiringHostedTurn"
      FROM open_asks a JOIN first_visible_ask_link link ON link."askId"=a.id
      LEFT JOIN retiring_hosted_turns retiring ON retiring.id=a.id
    ), first_record AS (
      SELECT DISTINCT ON (target."scopeKind", target."scopeKey") target."scopeKind", target."scopeKey", e.kind, e.shortcode, e.id
      FROM candidate_records target
      JOIN LATERAL (
        SELECT e.kind, e.shortcode, e.id FROM "Entity" e
        WHERE e.id=target.id AND e.kind=target.entity AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL OFFSET 0
      ) e ON true
      ORDER BY target."scopeKind", target."scopeKey", e.kind, e.shortcode
    ),
    asks AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(asks)}::jsonb) AS a(feature text, label text, partition text, slots int)),
    ask_slot_labels AS MATERIALIZED (
      SELECT asks.feature, CASE WHEN slots.running >= asks.slots
        THEN format('Queued behind %s running (limit %s)', slots.running, asks.slots)
        ELSE 'Waiting for the next Cubby slot check' END AS detail
      FROM asks CROSS JOIN LATERAL (
        SELECT ${livePartitionClaims(sql`asks.partition`, observed)} AS running OFFSET 0
      ) slots WHERE EXISTS (
        SELECT 1 FROM visible_asks a WHERE a.feature=asks.feature AND a."claimPartition"=asks.partition
          AND a."waitCause" = ${kernelWaitCause.enum.provider_capacity} AND NOT a.retrying
      )
    ),
    work AS (
      SELECT CASE WHEN d.attempts >= d."maxAttempts" AND NOT d.runnable
        THEN ${"finding"}::text ELSE ${"scope"}::text END AS kind,
        d.name, d.key,
        CASE WHEN d.attempts >= d."maxAttempts" AND NOT d.runnable THEN 'Work health · ' || d.name
          ELSE 'Record reconciliation' END AS label, nullif(${freeAt(sql`d`)}, 'infinity'::timestamp) AS "availableAt", d."claimDeadline", d."claimToken", CASE WHEN d.attempts >= d."maxAttempts" AND NOT d.runnable THEN coalesce(
          (SELECT s."errorClass" FROM "ScopeState" s WHERE s."scopeKind"=d.name AND s."scopeKey"=d.key), ${"unclassified"}::text
        ) ELSE d."waitCause" END, d.attempts,
        d."maxAttempts" AS maximum, false AS uncertain, NULL::uuid AS "runId",
        d.name AS "scopeKind", d.key AS "scopeKey", d."createdAt", d.routine, d.runnable AS runnable, false AS settling,
        d."lastError" IS NOT NULL AS retrying, (${viewerCanRunNow} AND ${scopeCanRunNow(sql`d`, sql`now()`)}) AS "actionable"
      FROM kernel_work d
      WHERE d.type = ${"scope"} AND (${JSON.stringify([...kernel.registry.reconcilers.keys()])}::jsonb ? d.name OR d.attempts >= d."maxAttempts")
        AND NOT EXISTS (SELECT 1 FROM history_rows h WHERE d.name='bankEvent' AND d.key=h.id::text)
      UNION ALL
      SELECT ${"scope"}::text,'bankEvent',h.id,'Accepted bank history',NULL,
        NULL,NULL,h.reason,0,1,
        false,NULL,'bankEvent',h.id,h.at,true,false,false,false,false FROM history_rows h
      UNION ALL
      SELECT ${"scope"}::text,${"quality"}::text,w.key,${RESEARCH_WAIT_LABEL},NULL,
        NULL,NULL,w.reason,0,1,
        false,NULL,'quality',w."scopeKey",w.at,false,false,false,false,false FROM research_waits w
      UNION ALL
      SELECT ${"scope"}::text, 'importReview', 'purchase-itemisation', ${itemisationWaitLabel}, NULL,
        NULL,NULL,w.reason,0,1,false,NULL,NULL,NULL,w.at,false,false,false,false,false
      FROM (${recordedPurchaseItemisationWait(viewer.userId)}) w
      UNION ALL
      SELECT ${"pass"}::text::text, p.name, p.key,
        CASE WHEN p.name='fields.reconcile' AND target."scopeKey" LIKE 'run:%' THEN 'Run summary'
          WHEN p.name='fields.reconcile' AND target."scopeKey" LIKE 'location:%' THEN 'Location description'
          WHEN p.name='fields.reconcile' THEN 'Field refresh'
          WHEN p.name=${CLASSIFY_HISTORY} THEN 'Classify accepted bank history'
          ELSE replace(replace(p.name, '.', ' '), '_', ' ') END,
        ${passFreeAt(sql`p`)}, p."claimDeadline", p."claimToken",
        CASE WHEN p.name=${CLASSIFY_HISTORY} AND p.cursor->>'evidenceWait'='true' THEN 'statement_evidence'
          WHEN p.name='run.execute' AND owner."admissionReason"='database_retry'
            THEN 'mail_database_retry'
          WHEN p.name='run.execute' AND p."availableAt"='infinity'::timestamp
            AND owner."admissionReason"=${mailboxDiscoveryProgress.shape.admissionRecovery.unwrap().shape.reason.enum.broad_busy}
            THEN 'mail_broad_slot'
          WHEN p.name='run.execute' AND p."availableAt" > ${observed} AND owner."slotYield" IS NOT NULL
            THEN 'mail_slot_' || owner."slotYield"
          ELSE p."waitCause" END, p.attempts,
        p."maxAttempts", false, p."runId",
        target."scopeKind", target."scopeKey",
        p."createdAt", p.routine, true, false, p."transientFailures" > 0 OR p."lastError" IS NOT NULL,
        (${viewerCanRunNow} AND ${passCanRunNow(sql`p`, sql`now()`, viewer.userId)})
      FROM open_passes p LEFT JOIN pass_targets target ON target.name=p.name AND target.key=p.key
      LEFT JOIN visible_runs owner ON owner.id=p."runId"
      WHERE ${JSON.stringify([...kernel.registry.passes.keys()])}::jsonb ? p.name
        AND NOT coalesce(${parkedMailDiscoveryPredicate({ purpose: sql`owner.purpose`, status: sql`owner.status`, failureCode: sql`owner."failureCode"` })}, false)
      UNION ALL
      SELECT ${"ask"}::text, a.feature, a.id::text, asks.label,
        CASE WHEN a."retiringHostedTurn" THEN NULL
          WHEN a."lateAnswerCheck" THEN ${terminalAskRecoveryAt(sql`a`, observed)}
          WHEN a.state=${"sent"}::text AND (NOT a."runPaused" OR a."claimDeadline" > ${observed}) THEN a."claimDeadline"
          WHEN producer.key IS NOT NULL THEN ${passEligibleAt(sql`producer`)}
          WHEN NOT a."runPaused" THEN nullif(${freeAt(sql`a`)}, 'infinity'::timestamp) END,
        a."claimDeadline", a."claimToken",
        CASE WHEN a."retiringHostedTurn" THEN 'hosted_turn_retirement'
          WHEN a."lateAnswerCheck" AND a."waitCause" = ${"in_flight"} THEN 'late_answer_cache'
          WHEN a."lateAnswerCheck" THEN 'late_answer_check'
          WHEN a.hosted AND a.state = ${"sent"} AND a."waitCause" = ${"in_flight"} THEN 'hosted_answer_publication'
          WHEN a."runPaused" AND producer.key IS NULL THEN 'run_paused_member'
          WHEN a."runPaused" THEN 'run_paused'
          WHEN ${askFeatureIn(sql`a`, recovery.retainedMail)}
            AND a."availableAt"='infinity'::timestamp AND a."waitCause" IS NULL THEN 'retained_original'
          WHEN a.feature = ${PURCHASE_AGENT_TURN_FEATURE} AND producer.key IS NULL THEN 'hosted_run_replay'
          WHEN asks.partition=a."claimPartition" AND NOT a.retrying AND a."waitCause" = ${kernelWaitCause.enum.provider_capacity} THEN 'claim_slots'
          ELSE coalesce(retry.reason, a."retryReason", a."waitCause",
            CASE WHEN producer.key IS NOT NULL AND a.state=${"queued"} THEN 'hosted_run_pass' END) END, a.attempts,
        a."maxAttempts", a.state=${"unknown"}::text, a."waitingRunId", a."scopeKind", a."scopeKey", a."createdAt",
        a."lateAnswerCheck" OR (a.runnable AND a.routine),
        a.runnable, a.state=${"sent"}::text, a.retrying, false
      FROM visible_asks a JOIN asks ON asks.feature=a.feature
      LEFT JOIN "Pass" producer ON (a.hosted OR a."runPaused")
        AND producer.name='run.execute' AND producer.key=a."waitingRunId"::text
        AND producer."doneAt" IS NULL AND producer."cancelledAt" IS NULL AND producer.attempts < producer."maxAttempts"
      LEFT JOIN retry_reasons retry ON retry.hash=a."inputHash"
      UNION ALL
      SELECT ${"run"}::text, ${"file_import"}::text, r.id::text, 'Prepared import', NULL, NULL, NULL, ${PREPARED_IMPORT_PRODUCTS}, 0, 1,
        false, r.id, NULL, NULL, r."createdAt", false, false, false, false, false
      FROM prepared_runs r
    ), visible AS MATERIALIZED (
      SELECT w.*, r."awaitingOutcome", r.shortcode AS "runCode", entity.kind AS "recordKind", entity.shortcode AS "recordCode"
      FROM work w
      LEFT JOIN visible_runs r ON r.id=w."runId"
      LEFT JOIN first_record entity ON entity."scopeKind"=w."scopeKind" AND entity."scopeKey"=w."scopeKey"
      WHERE (w."runId" IS NULL OR r.id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM hidden_scopes h WHERE h."scopeKind"=w."scopeKind" AND h."scopeKey"=w."scopeKey")
      AND NOT EXISTS (
        SELECT 1 FROM "Email" mail JOIN "LedgerParty" owner ON owner.id=mail."ledgerPartyId"
        WHERE ${notDeleted("mail")} AND ${notDeleted("owner")} AND mail.id=entity.id AND entity.kind=${"email"}::text AND owner."userId" IS DISTINCT FROM ${viewer.userId}
        OFFSET 0
      )
    ), classified AS (
      SELECT *, CASE WHEN kind <> ${"finding"}::text AND NOT uncertain AND "claimToken" IS NOT NULL AND "claimDeadline">${observed}
          AND "waitCause" IS DISTINCT FROM 'hosted_answer_publication' THEN ${"active"}::text
        WHEN runnable AND (NOT routine OR ${routineAdmissionOpen}) AND ${passesAttemptGate} AND NOT uncertain AND "availableAt"<=${observed} THEN ${"eligible"}::text
        ELSE ${"waiting"}::text END AS state FROM visible
    ), explained AS MATERIALIZED (
      SELECT *,
        md5(kind || ':' || name || ':' || key) AS "itemId",
        CASE WHEN state=${"active"}::text THEN 'In progress'
          WHEN "waitCause" = 'late_answer_check' THEN 'Checking for a late answer'
          WHEN "waitCause" = 'late_answer_cache' THEN 'Waiting for the late-answer cache'
          WHEN "waitCause" = 'hosted_answer_publication' THEN 'Waiting to publish the retained model response'
          WHEN "waitCause" = 'retained_original' THEN 'Waiting for the original Email to be retained'
          WHEN "waitCause" = 'run_paused_member' OR (${waitingOnRun} AND "availableAt" IS NULL)
            THEN 'Open the Run to resolve its pause'
          WHEN "waitCause" = 'run_paused' THEN 'Waiting for its Run to resume'
          WHEN "waitCause" = 'hosted_turn_retirement' THEN 'Waiting for Run retirement to check the retained response'
          WHEN "waitCause" = 'hosted_run_replay' THEN 'Waiting for the Run to file the model turn again'
          WHEN name = ${HOSTED_TURN_RETIREMENT_PASS} AND "waitCause" = ${"in_flight"}
            THEN 'Waiting to check retained hosted responses'
          WHEN "waitCause" = 'hosted_run_pass' THEN 'Waiting for its Run to resume the model turn'
          WHEN uncertain THEN coalesce("waitCause", 'Retry state is being published')
          WHEN settling THEN 'Waiting for an answer or claim recovery'
          WHEN kind = ${"finding"}::text THEN 'Attempt limit reached · ' || "waitCause"
          WHEN label IN ('Accepted bank history', ${RESEARCH_WAIT_LABEL}, ${itemisationWaitLabel}) THEN "waitCause"
          WHEN NOT coalesce(${passesAttemptGate}, false) THEN 'Attempt limit reached'
          WHEN "waitCause" = ${kernelWaitCause.enum.stopped} THEN 'Automatic AI work is stopped'
          WHEN kind=${"run"}::text THEN "waitCause"
          WHEN "waitCause" IS NOT NULL AND ("availableAt" IS NULL OR "availableAt">${observed}) THEN
            CASE "waitCause" WHEN 'statement_evidence' THEN 'Waiting for statement evidence or a duplicate decision'
              WHEN 'mail_broad_slot' THEN 'Waiting for the broad mailbox crawl to release its slot'
              WHEN 'mail_database_retry' THEN 'Waiting to retry a database connection'
              WHEN 'mail_slot_quiet_hours' THEN 'Waiting for quiet hours to end'
              WHEN 'mail_slot_classification' THEN 'Waiting for mail classification answers'
              WHEN 'mail_slot_retry' THEN 'Waiting for the next mail discovery retry'
              WHEN ${kernelWaitCause.enum.sweep_turn} THEN 'Waiting for the preceding Sweep'
              WHEN ${kernelWaitCause.enum.configuration} THEN 'Waiting for configuration to change'
              WHEN ${kernelWaitCause.enum.rendition} THEN 'Waiting for a device JPEG'
              WHEN ${kernelWaitCause.enum.provider_capacity} THEN 'Waiting to retry'
              WHEN ${kernelWaitCause.enum.rate_limit} THEN 'Waiting for a provider rate limit'
              WHEN 'claim_slots' THEN 'Waiting for a Cubby slot'
              WHEN 'pass_retry' THEN 'Waiting for its next automatic retry'
              WHEN ${"attempt_limit_retrying"} THEN 'Still failing · waiting for its next automatic retry'
              WHEN ${"in_flight"}::text THEN 'Waiting for its answers'
              ELSE 'Waiting for ' || replace("waitCause", '_', ' ') END
          WHEN NOT runnable THEN 'No automatic producer is scheduled'
          WHEN "availableAt" IS NULL AND kind=${"pass"}::text AND name='run.execute' AND "awaitingOutcome"
            THEN 'Waiting for the provider result or a member decision on the Run'
          WHEN "availableAt" IS NULL THEN 'Waiting for a dependency'
          WHEN "availableAt">${observed} AND (attempts>0 OR retrying) THEN 'Retry backoff'
          WHEN routine AND state=${"waiting"}::text AND (
            NOT ${routineAdmissionOpen}
          ) THEN 'Waiting for quiet hours to end'
          WHEN state=${"eligible"}::text THEN 'Ready to start' ELSE 'Waiting until eligible' END AS reason,
        coalesce("actionable" AND
          ((kind=${"scope"}::text AND "recordCode" IS NOT NULL AND "recordKind"<>${"run"}::text)
            OR (kind=${"pass"}::text AND "runCode" IS NOT NULL)), false) AS "canRunNow"
      FROM classified
    ), selected AS NOT MATERIALIZED (
      SELECT explained.*, coalesce(slot.detail, explained.reason) AS "displayReason"
      FROM explained
      LEFT JOIN ask_slot_labels slot ON kind = ${"ask"} AND name=slot.feature AND explained.reason='Waiting for a Cubby slot'
      WHERE true
        ${input.groupKey ? sql`AND ${groupId}=${input.groupKey}` : sql``}
        ${input.itemId ? sql`AND "itemId"=${input.itemId}` : sql``}
    ), for_group AS MATERIALIZED (
      SELECT kind, name, label, routine, state, "displayReason" AS reason, "recordKind", "recordCode", "runCode", "availableAt",
        "itemId", "canRunNow", ${visibleEligibility} AS "visibleEligibility",
        ${groupId} AS "groupId"
      FROM selected ${input.itemId ? sql`WHERE false` : sql``}
    ), group_rollups AS (
      SELECT "groupId", kind, name, label, routine, state, reason, count(*)::int AS count,
        count(*) FILTER (WHERE "recordCode" IS NULL AND "runCode" IS NULL)::int AS unknown,
        count(*) FILTER (WHERE "canRunNow")::int AS actionable,
        min("availableAt") FILTER (WHERE "visibleEligibility" AND state<>${"active"}::text) AS "nextEligibleAt"
      FROM for_group GROUP BY "groupId", kind, name, label, routine, state, reason
    ), distinct_group_targets AS (
      SELECT DISTINCT ON ("groupId", "recordKind", "recordCode", "runCode")
        "groupId", "recordKind", "recordCode", "runCode", "availableAt", "itemId", "canRunNow"
      FROM for_group WHERE "recordCode" IS NOT NULL OR "runCode" IS NOT NULL
      ORDER BY "groupId", "recordKind", "recordCode", "runCode", "canRunNow" DESC, "availableAt", "itemId"
    ), ranked_group_targets AS (
      SELECT *, row_number() OVER (PARTITION BY "groupId"
        ORDER BY "canRunNow" DESC, "availableAt", "recordKind", "recordCode", "runCode") AS rank FROM distinct_group_targets
    ), group_samples AS (
      SELECT "groupId", jsonb_agg(jsonb_build_object(
        ${"record"}::text, CASE WHEN "recordCode" IS NOT NULL THEN jsonb_build_object(${"entity"}::text, "recordKind", ${"id"}::text, "recordCode") END,
        ${"run"}::text, CASE WHEN "runCode" IS NOT NULL THEN jsonb_build_object(${"entity"}::text, ${"run"}::text, ${"id"}::text, "runCode") END,
        ${"itemId"}::text, "itemId", ${"canRunNow"}::text, "canRunNow"
      ) ORDER BY rank) AS samples
      FROM ranked_group_targets WHERE rank<=3 GROUP BY "groupId"
    ), page AS (
      SELECT * FROM selected WHERE ${input.summary ? sql`false` : sql`true`}
      ${cursor ? sql`AND "itemId" > ${cursor.after}` : sql``}
      ORDER BY ${pageOrder} LIMIT ${input.groupKey ? limit + 1 : limit}
    )
    SELECT (SELECT count(*)::int FROM selected) AS count,
      ${
        input.groupKey || input.itemId
          ? sql`NULL`
          : sql`(
        SELECT count(DISTINCT j."imageId")::int
        FROM "ImageProcessingJob" j
        JOIN "Image" i ON i.id = j."imageId" AND ${notDeleted("i")}
          AND i.status = ${ImageStatus.enum.UPLOADED} AND i.sha256 = j."sourceContentHash"
        WHERE ${notDeleted("j")} AND j.state = ${imageProcessingJobState.enum.pending}
          AND j.lane = ${"device"} AND j."leaseUntil" IS NULL AND j."runAt" <= ${observed}
          AND (j."supersededAt" IS NULL OR (
            j.kind = ${imageProcessingJobKind.enum.describe_image}
            AND j."processorRevision" = ${IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION}
          ))
          AND NOT EXISTS (SELECT 1 FROM "Ask" a
            WHERE a.id = j."askId" AND a."cancelledAt" IS NULL
              AND a.state <> ${askState.enum.answered})
      )`
      } AS "imagesWaitingForDevice",
      (SELECT ${isoText(sql`min(at)`)} FROM (
        SELECT CASE WHEN settling THEN greatest("availableAt", ${observed}) ELSE "availableAt" END AS at
        FROM classified WHERE state=${"waiting"}::text AND NOT routine AND NOT uncertain
          AND (settling OR (runnable AND ${passesAttemptGate})) AND (settling OR "availableAt">${observed})
        UNION ALL SELECT "claimDeadline" FROM classified WHERE state=${"active"}::text
      ) relevant) AS "nextAt",
      (SELECT ${isoText(sql`min("availableAt")`)} FROM classified
        WHERE state=${"waiting"}::text AND routine AND (${recovering} OR (runnable AND ${passesAttemptGate} AND NOT uncertain))) AS "nextRoutineAt",
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        ${"id"}::text, g."groupId", ${"kind"}::text, g.kind, ${"label"}::text, g.label, ${"workClass"}::text, CASE WHEN g.routine THEN ${"routine"}::text ELSE ${"immediate"}::text END,
        ${"actor"}::text, CASE WHEN g.kind=${"run"}::text OR g.name IN (${"image.process"}, ${"image.process.lift"}) THEN ${"agent"}::text END, ${"state"}::text, g.state, ${"reason"}::text, g.reason, ${"count"}::text, g.count, ${"unknownTargetCount"}::text, g.unknown,
        ${"canRunNowCount"}::text, g.actionable, ${"nextEligibleAt"}::text, ${isoText(sql`g."nextEligibleAt"`)}, ${"samples"}::text, coalesce(s.samples, '[]'::jsonb)
      ) ORDER BY CASE g.state WHEN ${"active"}::text THEN 0 WHEN ${"eligible"}::text THEN 1 ELSE 2 END,
        g."nextEligibleAt", g.label, g.reason, g."groupId")
      FROM group_rollups g LEFT JOIN group_samples s USING ("groupId")), '[]'::jsonb) AS groups,
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        ${"id"}::text, "itemId", ${"kind"}::text, kind, ${"label"}::text, label, ${"producer"}::text, name,
        ${"workClass"}::text, CASE WHEN routine THEN ${"routine"}::text ELSE ${"immediate"}::text END,
        ${"actor"}::text, CASE WHEN kind=${"run"}::text OR name IN (${"image.process"}, ${"image.process.lift"}) THEN ${"agent"}::text END, ${"state"}::text, state, ${"reason"}::text, "displayReason", ${"canRunNow"}::text, "canRunNow",
        ${"eligibleAt"}::text, CASE WHEN ${visibleEligibility} THEN ${isoText(sql`"availableAt"`)} END,
        ${"record"}::text, CASE WHEN "recordCode" IS NULL THEN NULL ELSE jsonb_build_object(${"entity"}::text, "recordKind", ${"id"}::text, "recordCode") END,
        ${"run"}::text, CASE WHEN "runCode" IS NULL THEN NULL ELSE jsonb_build_object(${"entity"}::text, ${"run"}::text, ${"id"}::text, "runCode") END
      ) ORDER BY ${pageOrder}) FROM page), '[]'::jsonb) AS items
  `);
  const eligibleAt = (at: Date, workClass: string) =>
    workClass === "routine" ? (quietHoursEnd(at) ?? at) : at;
  const snapshot = backgroundWork.parse({
    observedAt,
    items: read.rows[0]?.items ?? [],
    nextCursor: null,
    groupKey: input.groupKey,
    groups: read.rows[0]?.groups ?? [],
    count: read.rows[0]?.count ?? 0,
    imagesWaitingForDevice: read.rows[0]?.imagesWaitingForDevice ?? undefined,
    nextRelevantAt:
      [
        read.rows[0]?.nextAt,
        read.rows[0]?.nextRoutineAt
          ? eligibleAt(
              new Date(
                Math.max(Date.parse(read.rows[0].nextRoutineAt), now.getTime()),
              ),
              "routine",
            ).toISOString()
          : null,
      ]
        .filter((value): value is string => Boolean(value))
        .sort()[0] ?? null,
  });
  const resolveEligibility = (
    at: string | null,
    workClass: "routine" | "immediate",
  ) =>
    at
      ? eligibleAt(
          new Date(
            workClass === "routine"
              ? Math.max(Date.parse(at), now.getTime())
              : Date.parse(at),
          ),
          workClass,
        ).toISOString()
      : null;
  const last = snapshot.items[limit - 1];
  return {
    ...snapshot,
    nextCursor:
      input.groupKey && last && snapshot.items.length > limit
        ? groupCursor.encode({ group: input.groupKey, after: last.id })
        : null,
    items: snapshot.items.slice(0, limit).map((item) => ({
      ...item,
      eligibleAt: resolveEligibility(item.eligibleAt, item.workClass),
    })),
    groups: snapshot.groups.map((group) => ({
      ...group,
      nextEligibleAt: resolveEligibility(
        group.nextEligibleAt &&
          new Date(
            Math.max(Date.parse(group.nextEligibleAt), now.getTime()),
          ).toISOString(),
        group.workClass,
      ),
    })),
  };
}
