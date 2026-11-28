import { systemActor, type ActorContext } from "@cubby/schemas/context";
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
import { MAX_SCOPE_ATTEMPTS, passRoutineSql } from "~/server/kernel/claim";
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
  const kinds = [...kernel.registry.reconcilers.keys()];
  const asks = [...kernel.registry.asks.values()].map(({ feature, label }) => ({
    feature,
    label,
  }));
  const passes = [...kernel.registry.passes.keys()];
  const windows = resolveWorkWindows(now);
  const routineAdmissionOpen =
    eligibleAt(now, "routine").getTime() === now.getTime();
  const passRoutine = passRoutineSql(sql`p`, kernel.registry.passes.values());
  const protectedFacts = [...kernel.registry.evidence.values()]
    .filter((evidence) => evidence.owner)
    .map((evidence) => {
      const columns = getTableColumns(evidence.table);
      const directOwner = columns.actorUserId ?? columns.userId;
      const visible = directOwner
        ? sql`${directOwner} = ${viewer.userId}`
        : columns.ledgerPartyId
          ? sql`EXISTS (SELECT 1 FROM "LedgerParty" party WHERE party.id=${columns.ledgerPartyId} AND ${notDeleted("party")}  AND party."userId"=${viewer.userId})`
          : columns.emailId
            ? sql`EXISTS (SELECT 1 FROM "Email" email JOIN "LedgerParty" party ON party.id=email."ledgerPartyId" WHERE email.id=${columns.emailId} AND ${notDeleted("email")} AND ${notDeleted("party")}  AND party."userId"=${viewer.userId})`
            : sql`false`;
      return sql`SELECT ${evidence.kind}::text AS kind, ${columns.id}::text AS id FROM ${evidence.table}
        WHERE ${columns.id} IN (SELECT CASE WHEN pg_input_is_valid(ref.id, ${"uuid"}::text) THEN ref.id::uuid END
          FROM candidate_evidence ref WHERE ref.kind=${evidence.kind})
        AND NOT coalesce(${visible}, false)`;
    });
  const hiddenFacts = protectedFacts.length
    ? sql.join(protectedFacts, sql` UNION ALL `)
    : sql`SELECT NULL::text AS kind, NULL::text AS id WHERE false`;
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
  }>(sql`
    WITH consumers AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(consumerScopes)}::jsonb) c(kind text, entity text)),
    candidate_scopes AS MATERIALIZED (
      SELECT "scopeKind", "scopeKey" FROM "ScopeDirty"
      UNION SELECT s."scopeKind", s."scopeKey" FROM "AskScope" s JOIN "Ask" a ON a.id=s."askId"
        WHERE s."cancelledAt" IS NULL AND a."cancelledAt" IS NULL AND a.state IN (${"queued"}::text, ${"sent"}::text, ${"unknown"}::text)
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
    ), kinds AS (SELECT jsonb_array_elements_text(${JSON.stringify(kinds)}::jsonb) AS kind),
    asks AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(asks)}::jsonb) AS a(feature text, label text)),
    passes AS (SELECT jsonb_array_elements_text(${JSON.stringify(passes)}::jsonb) AS name),
    work AS (
      SELECT ${"scope"}::text AS kind, d."scopeKind" AS name, d."scopeKey" AS key,
        ${"Record reconciliation"}::text AS label, nullif(d."availableAt", 'infinity'::timestamp) AS "availableAt", d."claimDeadline", d."claimToken", d."waitCause", d.attempts,
        ${MAX_SCOPE_ATTEMPTS}::int AS maximum, false AS uncertain, NULL::uuid AS "runId",
        d."scopeKind", d."scopeKey", d."createdAt", false AS routine
      FROM "ScopeDirty" d JOIN kinds ON kinds.kind=d."scopeKind"
      UNION ALL
      SELECT ${"pass"}::text, p.name, p.key, replace(replace(p.name, '.', ' '), ${"_"}::text, ' '), ${passFreeAt(sql`p`)}, p."claimDeadline", p."claimToken", p."waitCause", p.attempts,
        p."maxAttempts", false, p."runId", NULL, NULL, p."createdAt", ${passRoutine}
      FROM "Pass" p JOIN passes ON passes.name=p.name
      WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL
      UNION ALL
      SELECT ${"ask"}::text, a.feature, a.id::text, asks.label, nullif(a."availableAt", 'infinity'::timestamp), a."claimDeadline", a."claimToken", a."waitCause", a.attempts,
        a."maxAttempts", a.state=${"unknown"}::text, link."runId", link."scopeKind", link."scopeKey", a."createdAt", false
      FROM "Ask" a JOIN asks ON asks.feature=a.feature
      LEFT JOIN LATERAL (
        SELECT s."runId", s."scopeKind", s."scopeKey" FROM "AskScope" s
        WHERE s."askId"=a.id AND s."cancelledAt" IS NULL
          AND NOT EXISTS (SELECT 1 FROM hidden_scopes h WHERE h."scopeKind"=s."scopeKind" AND h."scopeKey"=s."scopeKey")
          AND (s."runId" IS NULL OR EXISTS (SELECT 1 FROM "Run" requester WHERE requester.id=s."runId" AND ${notDeleted("requester")}  AND requester."actorUserId" IN (${viewer.userId}, ${systemActor().userId})))
        ORDER BY s."createdAt" LIMIT 1
      ) link ON true
      WHERE a.state IN (${"queued"}::text,${"sent"}::text,${"unknown"}::text) AND a."cancelledAt" IS NULL AND link."scopeKind" IS NOT NULL
    ), visible AS MATERIALIZED (
      SELECT w.*, r.shortcode AS "runCode", entity.kind AS "recordKind", entity.shortcode AS "recordCode"
      FROM work w
      LEFT JOIN "Run" r ON r.id=w."runId" AND ${notDeleted("r")}
      LEFT JOIN LATERAL (
        SELECT e.kind, e.shortcode, e.id FROM candidate_records target
        JOIN "Entity" e ON e.id=target.id AND e.kind=target.entity
        WHERE target."scopeKind"=w."scopeKind" AND target."scopeKey"=w."scopeKey" AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL
        ORDER BY e.kind, e.shortcode LIMIT 1
      ) entity ON true
      WHERE (w."runId" IS NULL OR (r.id IS NOT NULL AND r."actorUserId" IN (${viewer.userId}, ${systemActor().userId})))
      AND NOT EXISTS (SELECT 1 FROM hidden_scopes h WHERE h."scopeKind"=w."scopeKind" AND h."scopeKey"=w."scopeKey")
      AND NOT EXISTS (
        SELECT 1 FROM "Email" mail JOIN "LedgerParty" owner ON owner.id=mail."ledgerPartyId"
        WHERE ${notDeleted("mail")} AND ${notDeleted("owner")} AND mail.id=entity.id AND entity.kind=${"email"}::text AND owner."userId" IS DISTINCT FROM ${viewer.userId}
      )
    ), classified AS (
      SELECT *, CASE WHEN "claimToken" IS NOT NULL AND "claimDeadline">${now} THEN ${"active"}::text
        WHEN (NOT routine OR ${routineAdmissionOpen}) AND attempts<maximum AND NOT uncertain AND "availableAt"<=${now} THEN ${"eligible"}::text
        ELSE ${"waiting"}::text END AS state FROM visible
    ), page AS (
      SELECT * FROM classified ORDER BY CASE state WHEN ${"active"}::text THEN 0 WHEN ${"eligible"}::text THEN 1 ELSE 2 END,
        "availableAt", "createdAt", kind, name, key LIMIT ${input.limit ?? 50} OFFSET ${input.offset ?? 0}
    )
    SELECT (SELECT count(*)::int FROM visible) AS count,
      (SELECT ${isoText(sql`min(at)`)} FROM (
        SELECT "availableAt" AS at FROM classified WHERE state=${"waiting"}::text AND attempts<maximum AND NOT uncertain AND "availableAt">${now}
        UNION ALL SELECT "claimDeadline" FROM classified WHERE state=${"active"}::text
      ) relevant) AS "nextAt",
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        ${"id"}::text, md5(kind || ':' || name || ':' || key), ${"kind"}::text, kind, ${"label"}::text, label,
        ${"workClass"}::text, CASE WHEN routine THEN ${"routine"}::text ELSE ${"immediate"}::text END,
        ${"state"}::text, state, ${"reason"}::text, CASE WHEN state=${"active"}::text THEN ${"In progress"}::text
          WHEN uncertain THEN ${"Waiting for a member to settle an unknown outcome"}::text
          WHEN attempts>=maximum THEN ${"Waiting for retry"}::text
          WHEN "waitCause" IS NOT NULL THEN ${"Waiting for "}::text || replace("waitCause", ${"_"}::text, ' ')
          WHEN routine AND state=${"waiting"}::text THEN ${"Waiting for a routine work window"}::text
          WHEN state=${"eligible"}::text THEN ${"Ready to start"}::text ELSE ${"Waiting until eligible"}::text END,
        ${"eligibleAt"}::text, CASE WHEN uncertain OR attempts>=maximum THEN NULL ELSE ${isoText(sql`"availableAt"`)} END,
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
