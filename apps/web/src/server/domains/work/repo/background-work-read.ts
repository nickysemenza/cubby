import type { ActorContext } from "@cubby/schemas/context";
import {
  backgroundWork,
  type BackgroundWork,
} from "@cubby/schemas/kernel/background-work";
import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
  eligibleAt,
  resolveWorkWindows,
  WORK_WINDOW_TIME_ZONE,
} from "@cubby/schemas/kernel/work-windows";
import { RUN_ASK_OUTCOME_WAIT } from "@cubby/schemas/run-fields";
import { getTableColumns, getTableName, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { STALE_STATEMENT_ACCOUNT } from "~/server/domains/financial-transaction/repo/bank-event";
import { loadRunController } from "~/server/domains/run/repo/control-scope";
import {
  preparedImportWaitingSql,
  PREPARED_IMPORT_WAIT,
} from "~/server/domains/run/repo/run-execution";
import { workRunVisibleTo } from "~/server/domains/run/repo/work-owners";
import { CLASSIFY_HISTORY } from "~/server/domains/transaction-import/repo/statement-history";
import {
  passCanRunNow,
  scopeCanRunNow,
} from "~/server/domains/work/repo/background-work-admission";
import { askRejectedSql } from "~/server/kernel/ask-rejection";
import {
  freeAt,
  MAX_SCOPE_ATTEMPTS,
  passRoutineSql,
  runnerAsk,
  runnerAskKinds,
  runWaiterImmediateSql,
} from "~/server/kernel/claim";
import { evidenceVisibleTo } from "~/server/kernel/define";
import { productionKernel } from "~/server/kernel/kernel";
import { passFreeAt } from "~/server/kernel/pass-timing";
import { isoText } from "~/server/kernel/sql-time";
import { readWorkSchedule } from "~/server/kernel/work-schedule-context";

/** Metadata only. Frozen provider inputs, cursors and raw failures stay in their owning reads. */
export async function readBackgroundWork(
  db: Database,
  viewer: ActorContext,
  input: {
    limit?: number;
    offset?: number;
    itemId?: string;
    groupKey?: string;
  },
  now: Date = new Date(),
): Promise<BackgroundWork> {
  const [kernel, schedule, controller] = await Promise.all([
    productionKernel(),
    readWorkSchedule(),
    viewer.runId ? undefined : loadRunController(db, viewer),
  ]);
  const viewerCanRunNow = Boolean(controller);
  const observedAt = now.toISOString();
  const observed = sql`${observedAt}::timestamp`;
  const kinds = [...kernel.registry.reconcilers.keys()];
  const asks = [...kernel.registry.asks.values()].map(({ feature, label }) => ({
    feature,
    label,
  }));
  const passes = [...kernel.registry.passes.keys()];
  const runnerFeatures = runnerAskKinds(kernel.registry).map(
    (kind) => kind.feature,
  );
  const windows = resolveWorkWindows(now, schedule);
  const routineAdmissionOpen =
    eligibleAt(now, "routine", schedule).getTime() === now.getTime();
  const routineAdmitUntil = windows.current?.admitUntil.toISOString() ?? null;
  const passRoutine = passRoutineSql(sql`p`, kernel.registry.passes.values());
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
  const scopeItem = itemId
    ? sql`AND md5('scope:' || d."scopeKind" || ':' || d."scopeKey")=${itemId}`
    : sql``;
  const askItem = itemId
    ? sql`AND md5('ask:' || feature || ':' || id::text)=${itemId}`
    : sql``;
  const passItem = itemId
    ? sql`AND md5('pass:' || p.name || ':' || p.key)=${itemId}`
    : sql``;
  const groupId = sql`md5(jsonb_build_array(kind, name, label, routine, state, reason)::text)`;
  const read = await repositoryQueries(db).execute<{
    items: unknown;
    groups: unknown;
    count: number;
    nextAt: string | null;
    nextRoutineAt: string | null;
  }>(sql`
    WITH consumers AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(consumerScopes)}::jsonb) c(kind text, entity text)),
    open_asks AS MATERIALIZED (
      SELECT id, feature, state, hosted, executor, "cancelledAt", "availableAt", "claimDeadline",
        "claimToken", "waitCause", attempts, "maxAttempts", "createdAt", "lastError" IS NOT NULL AS retrying
      FROM "Ask"
      WHERE state IN (${"queued"}::text, ${"sent"}::text, ${"unknown"}::text) AND "cancelledAt" IS NULL ${askItem}
        -- A content rejection settled the Ask: it is no background work.
        AND NOT ${askRejectedSql(sql`"Ask"`)}
    ), candidate_ask_links AS MATERIALIZED (
      SELECT s."askId", s."scopeKind", s."scopeKey", s."runId", s."createdAt"
      FROM open_asks a JOIN "AskScope" s ON s."askId"=a.id AND s."cancelledAt" IS NULL
    ), pass_targets AS (
      SELECT p.name, p.key, ${"fields"}::text AS "scopeKind", p.cursor->>'key' AS "scopeKey"
      FROM "Pass" p
      WHERE p.name = 'fields.reconcile' AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL ${passItem}
        AND p.cursor->>'key' ~ '^[A-Za-z][A-Za-z0-9_-]*:[0-9a-f-]{36}$'
      UNION ALL
      SELECT p.name,p.key,'bankEvent',p.cursor->>'active' FROM "Pass" p
      WHERE p.name=${CLASSIFY_HISTORY} AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL ${passItem}
    ), accepted_heads AS (
      SELECT d.at,d.value,o."currentObservationId",o.id,coalesce(p.cursor->'failed'->>o.id::text, CASE WHEN o.id::text > p.cursor->>'drained' THEN p.cursor->>'stoppedError' END) AS failure FROM "Decision" d JOIN "SourceOccurrence" o ON d.subject='bank:' || o.id
      LEFT JOIN "Pass" p ON p.name=${CLASSIFY_HISTORY} AND p.key=d.value->>'selection'
      WHERE d.slot=${"accept"} AND d.channel=${"assignment"} AND d.value ? 'selection'
        AND ${notDeleted("o")} AND o."withdrawnAt" IS NULL AND o."supersededByOccurrenceId" IS NULL
        AND o.disposition=${"open"}
        AND NOT EXISTS (SELECT 1 FROM "Decision" newer WHERE newer.subject=d.subject AND newer.slot=d.slot
          AND newer.channel=d.channel AND (newer.at,newer.id)>(d.at,d.id))
        AND ((p.cursor->'failed') ? o.id::text OR (o."acceptedTransactionId" IS NULL AND NOT EXISTS (SELECT 1 FROM "RecordKey" k WHERE k."scopeKind"='bankEvent' AND k."scopeKey"=o.id::text AND k.entity=${"financialTransaction"})))
        ${itemId ? sql`AND md5('scope:bankEvent:' || o.id)=${itemId}` : sql``}
    ), history_rows AS (
      SELECT a.id,a.at,a.failure, p."availableAt",p."claimDeadline",p."claimToken",p."waitCause",p.attempts,p."maxAttempts",
        a.value->>'observationId' IS DISTINCT FROM a."currentObservationId"::text OR
          s."firstGap"=${STALE_STATEMENT_ACCOUNT} AS stale
      FROM accepted_heads a LEFT JOIN "Pass" p ON p.name=${CLASSIFY_HISTORY} AND p.key=a.value->>'selection'
      LEFT JOIN "ScopeState" s ON s."scopeKind"='bankEvent' AND s."scopeKey"=a.id::text
      WHERE a.failure IS NOT NULL OR a.value->>'observationId' IS DISTINCT FROM a."currentObservationId"::text
        OR s."firstGap"=${STALE_STATEMENT_ACCOUNT}
        OR (p.key IS NOT NULL AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL
          AND a.id::text > coalesce(p.cursor->>'drained',''))
    ), candidate_scopes AS MATERIALIZED (
      SELECT d."scopeKind", d."scopeKey" FROM "ScopeDirty" d WHERE true ${scopeItem}
      UNION SELECT "scopeKind", "scopeKey" FROM candidate_ask_links
      UNION SELECT "scopeKind", "scopeKey" FROM pass_targets
      UNION SELECT 'bankEvent',id::text FROM history_rows
    ), candidate_evidence AS MATERIALIZED (
      SELECT DISTINCT input->${"fact"}::text->>${"kind"}::text AS kind, input->${"fact"}::text->>${"id"}::text AS id
      FROM candidate_scopes c JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
      CROSS JOIN LATERAL jsonb_array_elements(s.inputs) input WHERE input->>${"kind"}::text=${"evidence"}::text
    ), candidate_records AS MATERIALIZED (
      SELECT c."scopeKind", c."scopeKey", k.entity, k."entityId" AS id FROM candidate_scopes c
      JOIN "RecordKey" k USING ("scopeKind", "scopeKey") WHERE k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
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
      SELECT r.id, r."createdAt" FROM "Run" r
      WHERE ${notDeleted("r")} AND ${preparedImportWaitingSql({ id: sql`r.id`, purpose: sql`r.purpose`, status: sql`r.status` })}
        ${itemId ? sql`AND md5(${"run:file_import:"}::text || r.id::text)=${itemId}` : sql``}
    ), candidate_runs AS MATERIALIZED (
      SELECT id FROM prepared_runs UNION

      SELECT p."runId" AS id FROM "Pass" p WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p."runId" IS NOT NULL ${passItem}
      UNION SELECT "runId" FROM candidate_ask_links WHERE "runId" IS NOT NULL
      UNION SELECT target.id FROM candidate_records target WHERE target.entity=${"run"}::text AND target.id IS NOT NULL
    ), visible_runs AS MATERIALIZED (
      SELECT r.id, r.shortcode, (r.status=${"paused"}::text AND r."failureCode"=${RUN_ASK_OUTCOME_WAIT}) AS "awaitingOutcome" FROM candidate_runs candidate JOIN "Run" r ON r.id=candidate.id
      WHERE ${notDeleted("r")} AND ${workRunVisibleTo(sql`r`, viewer.userId)}
    ), hidden_facts AS (${hiddenFacts}),
    hidden_scopes AS (
      SELECT DISTINCT c."scopeKind", c."scopeKey" FROM candidate_scopes c JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
      CROSS JOIN LATERAL jsonb_array_elements(s.inputs) input
      JOIN hidden_facts h ON h.kind=input->${"fact"}::text->>${"kind"}::text AND h.id=input->${"fact"}::text->>${"id"}::text
      WHERE input->>${"kind"}::text=${"evidence"}::text
      UNION
      SELECT target."scopeKind", target."scopeKey" FROM candidate_records target
      JOIN "Email" email ON target.entity=${"email"}::text AND target.id=email.id
      LEFT JOIN "LedgerParty" party ON party.id=email."ledgerPartyId" AND ${notDeleted("party")}
      WHERE ${notDeleted("email")} AND party."userId" IS DISTINCT FROM ${viewer.userId}
      UNION
      SELECT target."scopeKind", target."scopeKey" FROM candidate_records target
      WHERE target.entity=${"run"}::text AND NOT EXISTS (SELECT 1 FROM visible_runs r WHERE r.id=target.id)
    ), first_visible_ask_link AS (
      SELECT DISTINCT ON (s."askId") s."askId", s."runId", s."scopeKind", s."scopeKey"
      FROM candidate_ask_links s
      LEFT JOIN visible_runs requester ON requester.id=s."runId"
      WHERE NOT EXISTS (
        SELECT 1 FROM hidden_scopes h WHERE h."scopeKind"=s."scopeKind" AND h."scopeKey"=s."scopeKey"
      ) AND (s."runId" IS NULL OR requester.id IS NOT NULL)
      ORDER BY s."askId", s."createdAt", s."scopeKind", s."scopeKey"
    ), immediate_ask_runs AS MATERIALIZED (
      SELECT requester."runId"
      FROM (SELECT DISTINCT "runId" FROM candidate_ask_links WHERE "runId" IS NOT NULL) requester
      WHERE ${runWaiterImmediateSql(sql`requester`)}
    ), immediate_asks AS (
      SELECT DISTINCT s."askId"
      FROM candidate_ask_links s LEFT JOIN immediate_ask_runs r ON r."runId"=s."runId"
      WHERE s."runId" IS NULL OR r."runId" IS NOT NULL
    ), visible_asks AS MATERIALIZED (
      SELECT a.*, link."runId", link."scopeKind", link."scopeKey", ${runnerAsk(sql`a`, runnerFeatures)} AS runnable,
        immediate."askId" IS NOT NULL AS immediate
      FROM open_asks a JOIN first_visible_ask_link link ON link."askId"=a.id
      LEFT JOIN immediate_asks immediate ON immediate."askId"=a.id
    ), first_record AS (
      SELECT DISTINCT ON (target."scopeKind", target."scopeKey") target."scopeKind", target."scopeKey", e.kind, e.shortcode, e.id
      FROM candidate_records target
      JOIN "Entity" e ON e.id=target.id AND e.kind=target.entity
      WHERE ${notDeleted("e")} AND e."mergedIntoId" IS NULL
      ORDER BY target."scopeKind", target."scopeKey", e.kind, e.shortcode
    ), kinds AS (SELECT jsonb_array_elements_text(${JSON.stringify(kinds)}::jsonb) AS kind),
    asks AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(asks)}::jsonb) AS a(feature text, label text)),
    passes AS (SELECT jsonb_array_elements_text(${JSON.stringify(passes)}::jsonb) AS name),
    work AS (
      SELECT ${"scope"}::text AS kind, d."scopeKind" AS name, d."scopeKey" AS key,
        ${"Record reconciliation"}::text AS label, nullif(${freeAt(sql`d`)}, 'infinity'::timestamp) AS "availableAt", d."claimDeadline", d."claimToken", d."waitCause", d.attempts,
        ${MAX_SCOPE_ATTEMPTS}::int AS maximum, false AS uncertain, NULL::uuid AS "runId",
        d."scopeKind", d."scopeKey", d."createdAt", d.routine AS routine, true AS runnable, false AS settling,
        d."lastError" IS NOT NULL AS retrying, (${viewerCanRunNow} AND ${scopeCanRunNow(sql`d`, sql`now()`)}) AS "actionable"
      FROM "ScopeDirty" d JOIN kinds ON kinds.kind=d."scopeKind" WHERE true ${scopeItem}
        AND NOT EXISTS (SELECT 1 FROM history_rows h WHERE d."scopeKind"='bankEvent' AND d."scopeKey"=h.id::text)
      UNION ALL
      SELECT ${"scope"}::text,'bankEvent',h.id::text,'Accepted bank history',CASE WHEN h.failure IS NULL AND NOT coalesce(h.stale,false) THEN h."availableAt" END,
        NULL,NULL,CASE WHEN h.failure IS NOT NULL THEN 'statement_failure' WHEN h.stale THEN 'fresh_acceptance' ELSE h."waitCause" END,coalesce(h.attempts,0),coalesce(h."maxAttempts",1),
        false,NULL,'bankEvent',h.id::text,h.at,true,h.failure IS NULL AND NOT coalesce(h.stale,false),false,false,false FROM history_rows h
      UNION ALL
      SELECT ${"pass"}::text::text, p.name, p.key,
        CASE WHEN p.name='fields.reconcile' AND target."scopeKey" LIKE 'run:%' THEN 'Run summary'
          WHEN p.name='fields.reconcile' AND target."scopeKey" LIKE 'location:%' THEN 'Location description'
          WHEN p.name='fields.reconcile' THEN 'Field refresh'
          WHEN p.name=${CLASSIFY_HISTORY} THEN 'Classify accepted bank history'
          ELSE replace(replace(p.name, '.', ' '), '_', ' ') END,
        ${passFreeAt(sql`p`)}, p."claimDeadline", p."claimToken", CASE WHEN p.name=${CLASSIFY_HISTORY}
          AND p.cursor->>'evidenceWait'='true' THEN 'statement_evidence' ELSE p."waitCause" END, p.attempts,
        p."maxAttempts", false, p."runId",
        target."scopeKind", target."scopeKey",
        p."createdAt", ${passRoutine}, true, false, p."transientFailures" > 0 OR p."lastError" IS NOT NULL,
        (${viewerCanRunNow} AND ${passCanRunNow(sql`p`, sql`now()`, viewer.userId)})
      FROM "Pass" p JOIN passes ON passes.name=p.name
      LEFT JOIN pass_targets target ON target.name=p.name AND target.key=p.key
      WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL ${passItem}
      UNION ALL
      SELECT ${"ask"}::text, a.feature, a.id::text, asks.label, CASE WHEN a.state=${"sent"}::text THEN a."claimDeadline" ELSE nullif(${freeAt(sql`a`)}, 'infinity'::timestamp) END, a."claimDeadline", a."claimToken", a."waitCause", a.attempts,
        a."maxAttempts", a.state=${"unknown"}::text, a."runId", a."scopeKind", a."scopeKey", a."createdAt",
        a.runnable AND NOT a.immediate,
        a.runnable, a.state=${"sent"}::text, a.retrying, false
      FROM visible_asks a JOIN asks ON asks.feature=a.feature
      UNION ALL
      SELECT ${"run"}::text, ${"file_import"}::text, r.id::text, 'Prepared import', NULL, NULL, NULL, NULL, 0, 1,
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
      )
    ), classified AS (
      SELECT *, CASE WHEN NOT uncertain AND "claimToken" IS NOT NULL AND "claimDeadline">${observed} THEN ${"active"}::text
        WHEN runnable AND (NOT routine OR ${routineAdmissionOpen}) AND attempts<maximum AND NOT uncertain AND "availableAt"<=${observed} THEN ${"eligible"}::text
        ELSE ${"waiting"}::text END AS state FROM visible
    ), explained AS MATERIALIZED (
      SELECT *,
        md5(kind || ':' || name || ':' || key) AS "itemId",
        CASE WHEN state=${"active"}::text THEN 'In progress'
          WHEN uncertain THEN 'Request sent with an unknown outcome'
          WHEN settling THEN 'Waiting for an answer or claim recovery'
          WHEN "waitCause"='statement_failure' THEN (SELECT h.failure FROM history_rows h WHERE h.id::text=key)
          WHEN attempts>=maximum THEN 'Attempt limit reached'
          WHEN "waitCause" = ${kernelWaitCause.enum.stopped} THEN 'Automatic AI work is stopped'
          WHEN "waitCause" IS NOT NULL AND ("availableAt" IS NULL OR "availableAt">${observed}) THEN
            CASE "waitCause" WHEN 'fresh_acceptance' THEN 'Waiting for fresh acceptance of the current observation'
              WHEN 'statement_evidence' THEN 'Waiting for statement evidence or a duplicate decision'
              WHEN ${"in_flight"}::text THEN 'Waiting for its answers'
              ELSE 'Waiting for ' || replace("waitCause", '_', ' ') END
          WHEN kind=${"run"}::text THEN ${PREPARED_IMPORT_WAIT}
          WHEN NOT runnable THEN 'Waiting for its producer'
          WHEN "availableAt" IS NULL AND kind=${"pass"}::text AND name='run.execute' AND "awaitingOutcome"
            THEN 'Waiting for the provider result or a member decision on the Run'
          WHEN "availableAt" IS NULL THEN 'Waiting for a dependency'
          WHEN "availableAt">${observed} AND (attempts>0 OR retrying) THEN 'Retry backoff'
          WHEN routine AND state=${"waiting"}::text AND (
            NOT ${routineAdmissionOpen} OR "availableAt">=${routineAdmitUntil}::timestamp
          ) THEN 'Waiting for a routine work window'
          WHEN state=${"eligible"}::text THEN 'Ready to start' ELSE 'Waiting until eligible' END AS reason,
        coalesce("actionable" AND
          ((kind=${"scope"}::text AND "recordCode" IS NOT NULL AND "recordKind"<>${"run"}::text)
            OR (kind=${"pass"}::text AND "runCode" IS NOT NULL)), false) AS "canRunNow"
      FROM classified
    ), selected AS NOT MATERIALIZED (
      SELECT * FROM explained WHERE true
        ${input.groupKey ? sql`AND ${groupId}=${input.groupKey}` : sql``}
    ), for_group AS MATERIALIZED (
      SELECT kind, name, label, routine, state, reason, "recordKind", "recordCode", "runCode", "availableAt",
        runnable, uncertain, attempts, maximum, "itemId", "canRunNow",
        ${groupId} AS "groupId"
      FROM selected ${input.itemId ? sql`WHERE false` : sql``}
    ), group_rollups AS (
      SELECT "groupId", kind, name, label, routine, state, reason, count(*)::int AS count,
        count(*) FILTER (WHERE "recordCode" IS NULL AND "runCode" IS NULL)::int AS unknown,
        count(*) FILTER (WHERE "canRunNow")::int AS actionable,
        min("availableAt") FILTER (WHERE runnable AND NOT uncertain AND attempts<maximum AND state<>${"active"}::text) AS "nextEligibleAt"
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
      SELECT * FROM selected
      ${input.itemId ? sql`WHERE "itemId"=${input.itemId}` : sql``}
      ORDER BY CASE state WHEN ${"active"}::text THEN 0 WHEN ${"eligible"}::text THEN 1 ELSE 2 END,
        "availableAt", "createdAt", kind, name, key LIMIT ${input.limit ?? 50} OFFSET ${input.offset ?? 0}
    )
    SELECT (SELECT count(*)::int FROM selected) AS count,
      (SELECT ${isoText(sql`min(at)`)} FROM (
        SELECT CASE WHEN settling THEN greatest("availableAt", ${observed}) ELSE "availableAt" END AS at
        FROM classified WHERE state=${"waiting"}::text AND NOT routine AND NOT uncertain
          AND (settling OR (runnable AND attempts<maximum)) AND (settling OR "availableAt">${observed})
        UNION ALL SELECT "claimDeadline" FROM classified WHERE state=${"active"}::text
      ) relevant) AS "nextAt",
      (SELECT ${isoText(sql`min("availableAt")`)} FROM classified
        WHERE state=${"waiting"}::text AND routine AND runnable AND attempts<maximum AND NOT uncertain) AS "nextRoutineAt",
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        ${"id"}::text, g."groupId", ${"kind"}::text, g.kind, ${"label"}::text, g.label, ${"workClass"}::text, CASE WHEN g.routine THEN ${"routine"}::text ELSE ${"immediate"}::text END,
        ${"actor"}::text, CASE WHEN g.kind=${"run"}::text OR g.name IN (${"image.process"}, ${"image.process.lift"}) THEN ${"agent"}::text END, ${"state"}::text, g.state, ${"reason"}::text, g.reason, ${"count"}::text, g.count, ${"unknownTargetCount"}::text, g.unknown,
        ${"canRunNowCount"}::text, g.actionable, ${"nextEligibleAt"}::text, ${isoText(sql`g."nextEligibleAt"`)}, ${"samples"}::text, coalesce(s.samples, '[]'::jsonb)
      ) ORDER BY CASE g.state WHEN ${"active"}::text THEN 0 WHEN ${"eligible"}::text THEN 1 ELSE 2 END,
        g."nextEligibleAt", g.label, g.reason, g."groupId")
      FROM group_rollups g LEFT JOIN group_samples s USING ("groupId")), '[]'::jsonb) AS groups,
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        ${"id"}::text, "itemId", ${"kind"}::text, kind, ${"label"}::text, label,
        ${"workClass"}::text, CASE WHEN routine THEN ${"routine"}::text ELSE ${"immediate"}::text END,
        ${"actor"}::text, CASE WHEN kind=${"run"}::text OR name IN (${"image.process"}, ${"image.process.lift"}) THEN ${"agent"}::text END, ${"state"}::text, state, ${"reason"}::text, reason, ${"canRunNow"}::text, "canRunNow",
        ${"eligibleAt"}::text, CASE WHEN NOT runnable OR uncertain OR attempts>=maximum THEN NULL ELSE ${isoText(sql`"availableAt"`)} END,
        ${"record"}::text, CASE WHEN "recordCode" IS NULL THEN NULL ELSE jsonb_build_object(${"entity"}::text, "recordKind", ${"id"}::text, "recordCode") END,
        ${"run"}::text, CASE WHEN "runCode" IS NULL THEN NULL ELSE jsonb_build_object(${"entity"}::text, ${"run"}::text, ${"id"}::text, "runCode") END
      ) ORDER BY CASE state WHEN ${"active"}::text THEN 0 WHEN ${"eligible"}::text THEN 1 ELSE 2 END, "availableAt", "createdAt", kind, name, key) FROM page), '[]'::jsonb) AS items
  `);
  const snapshot = backgroundWork.parse({
    observedAt,
    schedule: {
      timeZone: WORK_WINDOW_TIME_ZONE,
      current: windows.current
        ? {
            start: windows.current.start.toISOString(),
            end: windows.current.end.toISOString(),
          }
        : null,
      next: {
        start: windows.next.start.toISOString(),
        end: windows.next.end.toISOString(),
      },
      version: schedule.version,
      windows: schedule.windows,
    },
    items: read.rows[0]?.items ?? [],
    groups: read.rows[0]?.groups ?? [],
    count: read.rows[0]?.count ?? 0,
    nextRelevantAt:
      [
        windows.current?.end.toISOString() ?? windows.next.start.toISOString(),
        read.rows[0]?.nextAt,
        read.rows[0]?.nextRoutineAt
          ? eligibleAt(
              new Date(
                Math.max(Date.parse(read.rows[0].nextRoutineAt), now.getTime()),
              ),
              "routine",
              schedule,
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
          schedule,
        ).toISOString()
      : null;
  return {
    ...snapshot,
    items: snapshot.items.map((item) => ({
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
