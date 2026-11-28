import type { ActorContext } from "@cubby/schemas/context";
import {
  backgroundWork,
  type BackgroundWork,
} from "@cubby/schemas/kernel/background-work";
import {
  eligibleAt,
  resolveWorkWindows,
  WORK_WINDOW_SCHEDULE,
  WORK_WINDOW_TIME_ZONE,
} from "@cubby/schemas/kernel/work-windows";
import { getTableColumns, getTableName, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { workRunVisibleTo } from "~/server/domains/run/repo/work-owners";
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

/** Metadata only. Frozen provider inputs, cursors and raw failures stay in their owning reads. */
export async function readBackgroundWork(
  db: Database,
  viewer: ActorContext,
  input: { limit?: number; offset?: number },
  now: Date = new Date(),
): Promise<BackgroundWork> {
  const kernel = await productionKernel();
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
  const windows = resolveWorkWindows(now);
  const routineAdmissionOpen =
    eligibleAt(now, "routine").getTime() === now.getTime();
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
    ...capabilityScopes,
    ...[...kernel.registry.reconcilers.values()].flatMap((reconciler) =>
      reconciler.writes.flatMap((target) => {
        const entity = target.entity ?? evidenceEntities.get(target.name);
        return entity ? [{ kind: reconciler.scope, entity }] : [];
      }),
    ),
  ];
  const read = await repositoryQueries(db).execute<{
    items: unknown;
    count: number;
    nextAt: string | null;
    nextRoutineAt: string | null;
  }>(sql`
    WITH consumers AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(consumerScopes)}::jsonb) c(kind text, entity text)),
    open_asks AS MATERIALIZED (
      SELECT id, feature, state, hosted, executor, "cancelledAt", "availableAt", "claimDeadline",
        "claimToken", "waitCause", attempts, "maxAttempts", "createdAt"
      FROM "Ask"
      WHERE state IN (${"queued"}::text, ${"sent"}::text, ${"unknown"}::text) AND "cancelledAt" IS NULL
    ), candidate_ask_links AS MATERIALIZED (
      SELECT s."askId", s."scopeKind", s."scopeKey", s."runId", s."createdAt"
      FROM open_asks a JOIN "AskScope" s ON s."askId"=a.id AND s."cancelledAt" IS NULL
    ), candidate_scopes AS MATERIALIZED (
      SELECT "scopeKind", "scopeKey" FROM "ScopeDirty"
      UNION SELECT "scopeKind", "scopeKey" FROM candidate_ask_links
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
    ), candidate_runs AS MATERIALIZED (
      SELECT p."runId" AS id FROM "Pass" p WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p."runId" IS NOT NULL
      UNION SELECT "runId" FROM candidate_ask_links WHERE "runId" IS NOT NULL
      UNION SELECT target.id FROM candidate_records target WHERE target.entity=${"run"}::text AND target.id IS NOT NULL
    ), visible_runs AS MATERIALIZED (
      SELECT r.id, r.shortcode FROM candidate_runs candidate JOIN "Run" r ON r.id=candidate.id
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
        d."scopeKind", d."scopeKey", d."createdAt", d.routine AS routine, true AS runnable, false AS settling
      FROM "ScopeDirty" d JOIN kinds ON kinds.kind=d."scopeKind"
      UNION ALL
      SELECT ${"pass"}::text, p.name, p.key, replace(replace(p.name, '.', ' '), ${"_"}::text, ' '), ${passFreeAt(sql`p`)}, p."claimDeadline", p."claimToken", p."waitCause", p.attempts,
        p."maxAttempts", false, p."runId", NULL, NULL, p."createdAt", ${passRoutine}, true, false
      FROM "Pass" p JOIN passes ON passes.name=p.name
      WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL
      UNION ALL
      SELECT ${"ask"}::text, a.feature, a.id::text, asks.label, CASE WHEN a.state=${"sent"}::text THEN a."claimDeadline" ELSE nullif(${freeAt(sql`a`)}, 'infinity'::timestamp) END, a."claimDeadline", a."claimToken", a."waitCause", a.attempts,
        a."maxAttempts", a.state=${"unknown"}::text, a."runId", a."scopeKind", a."scopeKey", a."createdAt",
        a.runnable AND NOT a.immediate,
        a.runnable, a.state=${"sent"}::text
      FROM visible_asks a JOIN asks ON asks.feature=a.feature
    ), visible AS MATERIALIZED (
      SELECT w.*, r.shortcode AS "runCode", entity.kind AS "recordKind", entity.shortcode AS "recordCode"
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
    ), page AS (
      SELECT * FROM classified ORDER BY CASE state WHEN ${"active"}::text THEN 0 WHEN ${"eligible"}::text THEN 1 ELSE 2 END,
        "availableAt", "createdAt", kind, name, key LIMIT ${input.limit ?? 50} OFFSET ${input.offset ?? 0}
    )
    SELECT (SELECT count(*)::int FROM visible) AS count,
      (SELECT ${isoText(sql`min(at)`)} FROM (
        SELECT CASE WHEN settling THEN greatest("availableAt", ${observed}) ELSE "availableAt" END AS at
        FROM classified WHERE state=${"waiting"}::text AND NOT routine AND NOT uncertain
          AND (settling OR (runnable AND attempts<maximum)) AND (settling OR "availableAt">${observed})
        UNION ALL SELECT "claimDeadline" FROM classified WHERE state=${"active"}::text
      ) relevant) AS "nextAt",
      (SELECT ${isoText(sql`min("availableAt")`)} FROM classified
        WHERE state=${"waiting"}::text AND routine AND runnable AND attempts<maximum AND NOT uncertain) AS "nextRoutineAt",
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        ${"id"}::text, md5(kind || ':' || name || ':' || key), ${"kind"}::text, kind, ${"label"}::text, label,
        ${"workClass"}::text, CASE WHEN routine THEN ${"routine"}::text ELSE ${"immediate"}::text END,
        ${"state"}::text, state, ${"reason"}::text, CASE WHEN state=${"active"}::text THEN ${"In progress"}::text
          WHEN uncertain THEN ${"Waiting for a member to settle an unknown outcome"}::text
          WHEN settling THEN ${"Waiting for an answer or claim recovery"}::text
          WHEN attempts>=maximum THEN ${"Waiting for retry"}::text
          WHEN "waitCause" IS NOT NULL THEN ${"Waiting for "}::text || replace("waitCause", ${"_"}::text, ' ')
          WHEN NOT runnable THEN ${"Waiting for its producer"}::text
          WHEN routine AND state=${"waiting"}::text THEN ${"Waiting for a routine work window"}::text
          WHEN state=${"eligible"}::text THEN ${"Ready to start"}::text ELSE ${"Waiting until eligible"}::text END,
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
      windows: WORK_WINDOW_SCHEDULE,
    },
    items: read.rows[0]?.items ?? [],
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
            ).toISOString()
          : null,
      ]
        .filter((value): value is string => Boolean(value))
        .sort()[0] ?? null,
  });
  return {
    ...snapshot,
    items: snapshot.items.map((item) => ({
      ...item,
      eligibleAt: item.eligibleAt
        ? eligibleAt(
            new Date(
              item.workClass === "routine"
                ? Math.max(Date.parse(item.eligibleAt), now.getTime())
                : Date.parse(item.eligibleAt),
            ),
            item.workClass,
          ).toISOString()
        : null,
    })),
  };
}
