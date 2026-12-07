import { entitySchema } from "@cubby/schemas/entity";
import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import { bindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  GROUP_ANSWER_FIELD,
  HELD_BASELINE_INPUT,
  gapWorkClass,
  kernelGap,
  kernelGapKind,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { visibleFieldGapSql } from "~/server/ai/policy/field-rules";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  repositoryTransactionOn,
  type RepositoryQueryClient,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { isoText } from "~/server/kernel/sql-time";

const ASK_RETRY_SCOPE = "askRetry";
const RESEARCH_DUPLICATE_SCOPE = "researchDuplicate";
const CUBBY_DRIFT_CHECK_INPUT =
  "Cubby's check that the change keeps recorded money";
const DRIFT_GAP_INPUTS = [
  HELD_BASELINE_INPUT,
  CUBBY_DRIFT_CHECK_INPUT,
] as const;
const PRICED_ORDER_LINES_WAIT =
  "priced order lines that conserve the accepted total";
const MISSING_PURCHASE_PAPERWORK =
  "priced paperwork lines that explain the recorded Purchase total";

const gapSinceExpr = (gap: SQL, driftCreatedAt: SQL, fallback: SQL) =>
  sql`coalesce((${gap})->>'since',
    CASE WHEN (${gap})->>${"input"} = ANY(${textArrayParam([...DRIFT_GAP_INPUTS])})
      THEN ${isoText(driftCreatedAt)} END, ${isoText(fallback)})`;

const livePublishedPairExpr = (kind: SQL, key: SQL) => sql`(
  ${kind} <> ${RESEARCH_DUPLICATE_SCOPE} OR NOT EXISTS (
    SELECT FROM (VALUES (split_part(${key}, '|', 1)), (split_part(${key}, '|', 2))) AS pair(ref)
    WHERE NOT EXISTS (SELECT FROM "Entity" e
      WHERE e.id = CASE WHEN pg_input_is_valid(split_part(pair.ref, ':', 2), ${"uuid"})
        THEN split_part(pair.ref, ':', 2)::uuid END
        AND e.kind = split_part(pair.ref, ':', 1) AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL)
  ))`;

const storedCatalogResearchWait = (kind: SQL, key: SQL, gap: SQL) =>
  sql`(${kind} = 'quality' AND split_part(${key}, ':', 1) IN (${"product"}, ${"vendor"})
    AND ${gap}->>'kind' = ${"evidence"})`;

const purchaseHasOrderOwnerExpr = (id: SQL) => sql<boolean>`EXISTS (
  SELECT FROM "RecordKey" owner
  WHERE owner."scopeKind" = 'purchaseEvent' AND owner.entity = ${entitySchema.enum.purchase}
    AND owner."entityId" = ${id} AND owner."mergedAt" IS NULL AND owner."rejectedAt" IS NULL
    AND (starts_with(owner."scopeKey", 'order:') OR EXISTS (
      SELECT FROM "EvidenceBinding" b WHERE b."factKind" = 'orderObservation'
        AND (b."eventKey" = owner."scopeKey" OR
          (b.basis = ${bindingBasis.enum.baseline} AND b."scopeKind" = 'purchaseEvent' AND b."scopeKey" = owner."scopeKey"))
    ))
)`;

const livePurchasePaperworkWaitExpr = (
  kind: SQL,
  key: SQL,
  gap: SQL,
) => sql<boolean>`(
  ${kind} = 'purchaseEvent' AND starts_with(${key}, 'work:purchase:')
    AND (${gap})->>'kind' = ${kernelGapKind.enum.evidence} AND (${gap})->>'input' = ${MISSING_PURCHASE_PAPERWORK}
    AND NOT ${purchaseHasOrderOwnerExpr(sql`CASE WHEN pg_input_is_valid(split_part(${key}, ':', 3), 'uuid')
      THEN split_part(${key}, ':', 3)::uuid END`)}
)`;

export type WorkItemQueryInput =
  | RepositoryQueryInput
  | Pick<RepositoryQueryClient, "execute">;

const queryClient = (
  db: WorkItemQueryInput,
): Pick<RepositoryQueryClient, "execute"> =>
  "execute" in db ? db : repositoryQueries(db);

export type WorkItemConsumer = {
  entity: string;
  kind: string;
};

export type WorkItemScopeRef = {
  kind: string;
  key: string;
};

/**
 * Production scope-kind -> Entity bindings declared by machinery modules,
 * `emailState`, and `preparedImport`. Callers with a custom test registry
 * pass `workItemConsumers(registry)` instead.
 */
const PRODUCTION_WORK_CONSUMERS: readonly WorkItemConsumer[] = [
  { entity: "sourceOccurrence", kind: "bankEvent" },
  { entity: "financialTransaction", kind: "purchaseEvent" },
  { entity: entitySchema.enum.email, kind: "emailState" },
  { entity: entitySchema.enum.run, kind: PREPARED_IMPORT_SCOPE },
];

export const workItemConsumers = (registry?: {
  machinery: ReadonlyMap<
    string,
    { entity: string; scopes?: readonly string[] }
  >;
  reconcilers: ReadonlyMap<string, unknown>;
}): WorkItemConsumer[] => {
  if (!registry) return [...PRODUCTION_WORK_CONSUMERS];
  const consumers: WorkItemConsumer[] = [
    ...registry.machinery.values(),
  ].flatMap((capability) =>
    (capability.scopes ?? []).map((kind) => ({
      entity: capability.entity,
      kind,
    })),
  );
  if (registry.reconcilers.has("emailState"))
    consumers.push({ entity: entitySchema.enum.email, kind: "emailState" });
  consumers.push({
    entity: entitySchema.enum.run,
    kind: PREPARED_IMPORT_SCOPE,
  });
  return consumers;
};

const publicEntity = alias(entityIdentity, "e");

/** The cluster key of a gap; Needs you groups and filters on it. */
export const clusterKeySql = (
  entity: SQL,
  scopeKind: SQL,
  gap: SQL,
) => sql`coalesce(
  (SELECT action->'value'->>'groupKey' FROM jsonb_array_elements(coalesce((${gap})->'actions', '[]'::jsonb)) action
    WHERE action->>'field' = ${GROUP_ANSWER_FIELD} LIMIT 1),
  CASE WHEN (${gap})->>'cohort' IS NOT NULL THEN md5(jsonb_build_array(
    ${entity}::text, ${scopeKind}::text, (${gap})->>'kind', (${gap})->>'holdKind', (${gap})->>'cohort'
  )::text) END,
  md5((
  jsonb_build_array(${entity}::text, ${scopeKind}::text, (${gap})->>'kind', (${gap})->>${"input"},
    (SELECT coalesce(jsonb_agg(jsonb_build_array(a->>'channel', a->>'kind', a->>${"field"}, a->>${"label"})
        ORDER BY a->>'channel', a->>'kind', a->>${"field"}, a->>${"label"}), '[]'::jsonb)
      FROM jsonb_array_elements(coalesce((${gap})->'actions', '[]'::jsonb)) a))
  || CASE WHEN (${gap})->'actions' @> '[{"field":"approval"}]'::jsonb
    THEN jsonb_build_array((${gap})->>'holdKind') ELSE '[]'::jsonb END)::text))`;

const scopeStageSeveritySql = (stage: SQL) =>
  sql`CASE ${stage} WHEN ${"ended"} THEN 0 WHEN ${"stuck"} THEN 1
    WHEN ${"working"} THEN 2 WHEN ${"needs_you"} THEN 3 WHEN ${"waiting"} THEN 4 ELSE 5 END`;

const subjectTokensSql = (gap: SQL) => sql`ARRAY(
  SELECT DISTINCT ref.token
  FROM jsonb_array_elements(coalesce((${gap})->'actions', '[]'::jsonb)) action
  CROSS JOIN LATERAL (VALUES (action->>'subject'), (action->>${"field"})) ref(token)
  WHERE ref.token IS NOT NULL
  UNION
  SELECT ref.token
  FROM jsonb_array_elements_text(coalesce(nullif((${gap})->'relatedSubjects', 'null'::jsonb), '[]'::jsonb)) ref(token)
  WHERE (${gap})->>'workClass' <> ${gapWorkClass.enum.member_hold}
    AND jsonb_array_length(coalesce((${gap})->'actions', '[]'::jsonb)) = 0
)`;

/**
 * Authoritative projection query from `ScopeState` + `Drift` + `RecordKey` +
 * `Entity` + `Email` into `WorkItem` rows. Shared by incremental choke-point
 * sync, full rebuild, and the consistency check so the projection cannot drift
 * from the live semantics.
 */
function projectWorkItemsSql(
  consumers: readonly WorkItemConsumer[] = PRODUCTION_WORK_CONSUMERS,
  scopeFilter?: SQL,
): SQL {
  return sql`
    WITH consumers AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(consumers)}::jsonb) c(entity text, kind text)
    ), member_scopes AS MATERIALIZED (
      SELECT s."scopeKind", s."scopeKey", (stored.pos - 1)::int AS "gapIndex", s.stage, s.rules, detail.gap,
        ${gapSinceExpr(sql`detail.gap`, sql`p."createdAt"`, sql`coalesce(s."inputsChangedAt", s."reconciledAt")`)} AS since,
        ${subjectTokensSql(sql`detail.gap`)} AS subject_tokens,
        coalesce(s."scopeKind" = 'purchaseEvent' AND (
          (detail.gap->>'workClass' = ${gapWorkClass.enum.agent_work} AND (
            starts_with(s."scopeKey", 'order:')
            OR (detail.gap->>'kind' = ${kernelGap.shape.kind.enum.decision}
              AND jsonb_array_length(coalesce(detail.gap->'actions', '[]'::jsonb)) = 0
              AND EXISTS (
                SELECT 1 FROM "EvidenceBinding" binding
                WHERE binding."scopeKind" = 'purchaseEvent'
                  AND binding."factKind" = 'orderObservation'
                  AND ((binding.basis = ${bindingBasis.enum.baseline} AND binding."scopeKey" = s."scopeKey")
                    OR (binding.basis <> ${bindingBasis.enum.baseline} AND binding."eventKey" = s."scopeKey"))
              )
            )
          ))
          OR (detail.gap->>'kind' = ${kernelGap.shape.kind.enum.evidence} AND detail.gap->>'input' = ${PRICED_ORDER_LINES_WAIT})
        ), false) AS "preferPurchase"
      FROM "ScopeState" s
      LEFT JOIN "Drift" p USING ("scopeKind", "scopeKey")
      CROSS JOIN LATERAL jsonb_array_elements(s.gaps) WITH ORDINALITY AS stored(gap, pos)
      CROSS JOIN LATERAL (SELECT stored.gap WHERE ${visibleFieldGapSql(sql`s."scopeKind"`, sql`stored.gap`)} OFFSET 0) detail
      WHERE s."scopeKind" NOT IN (${ASK_RETRY_SCOPE}, 'importReview', ${PREPARED_IMPORT_SCOPE})
        AND ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
        AND NOT ${storedCatalogResearchWait(sql`s."scopeKind"`, sql`s."scopeKey"`, sql`stored.gap`)}
        AND ${livePublishedPairExpr(sql`s."scopeKind"`, sql`s."scopeKey"`)}
        AND detail.gap->>'askState' IS DISTINCT FROM ${kernelGap.shape.askState.unwrap().unwrap().enum.abandoned}
        AND detail.gap->>${"inputHash"} IS NULL
        ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
    ), canonical_subjects AS (
      SELECT DISTINCT ON (ref."scopeKind", ref."scopeKey", ref."preferPurchase")
        ref."scopeKind", ref."scopeKey", ref."preferPurchase",
        e.id AS "entityId", e.kind AS entity, e.shortcode, e."createdAt"
      FROM (
        SELECT m."scopeKind", m."scopeKey", m."preferPurchase", k."entityId" AS id, k.entity AS kind, false AS related
        FROM member_scopes m JOIN "RecordKey" k USING ("scopeKind", "scopeKey")
        WHERE k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
        UNION ALL
        SELECT m."scopeKind", m."scopeKey", m."preferPurchase", parsed.id, split_part(m."scopeKey", ':', 1), false
        FROM member_scopes m
        CROSS JOIN LATERAL (
          SELECT CASE WHEN pg_input_is_valid(split_part(m."scopeKey", ':', 2), ${"uuid"})
                      THEN split_part(m."scopeKey", ':', 2)::uuid END AS id
        ) parsed
        WHERE m."scopeKind" IN ('fields', 'quality')
          AND m."scopeKey" = split_part(m."scopeKey", ':', 1) || ':' || parsed.id::text
        UNION ALL
        SELECT m."scopeKind", m."scopeKey", m."preferPurchase", parsed.id, consumer.entity, false
        FROM member_scopes m JOIN consumers consumer ON consumer.kind = m."scopeKind"
        CROSS JOIN LATERAL (
          SELECT CASE WHEN pg_input_is_valid(m."scopeKey", ${"uuid"}) THEN m."scopeKey"::uuid END AS id
        ) parsed
        WHERE m."scopeKey" = parsed.id::text
        UNION ALL
        SELECT m."scopeKind", m."scopeKey", m."preferPurchase",
          CASE WHEN pg_input_is_valid(split_part(m."scopeKey", ':', 3), ${"uuid"})
            THEN split_part(m."scopeKey", ':', 3)::uuid END,
          ${entitySchema.enum.email}, false
        FROM member_scopes m
        WHERE m."scopeKind" = 'bankEvent' AND starts_with(m."scopeKey", 'work:payment-notice:')
        UNION ALL
        SELECT m."scopeKind", m."scopeKey", m."preferPurchase",
          CASE WHEN pg_input_is_valid(split_part(m."scopeKey", ':', 6), ${"uuid"})
            THEN split_part(m."scopeKey", ':', 6)::uuid END,
          split_part(m."scopeKey", ':', 5), false
        FROM member_scopes m
        WHERE m."scopeKind" = 'shipmentPacket' AND starts_with(m."scopeKey", 'work:shipment-packet:')
          AND pg_input_is_valid(split_part(m."scopeKey", ':', 4), ${"uuid"})
        UNION ALL
        SELECT m."scopeKind", m."scopeKey", m."preferPurchase", parsed.id, split_part(ref.token, ':', 1),
          jsonb_array_length(coalesce(m.gap->'actions', '[]'::jsonb)) = 0
        FROM member_scopes m
        CROSS JOIN LATERAL unnest(m.subject_tokens) ref(token)
        CROSS JOIN LATERAL (
          SELECT CASE WHEN pg_input_is_valid(split_part(ref.token, ':', 2), ${"uuid"})
                      THEN split_part(ref.token, ':', 2)::uuid END AS id
          OFFSET 0
        ) parsed
        WHERE ref.token = split_part(ref.token, ':', 1) || ':' || parsed.id::text
      ) ref
      JOIN "Entity" e ON e.id = ref.id AND e.kind = ref.kind
        AND ${notDeleted(publicEntity)} AND e."mergedIntoId" IS NULL
      ORDER BY ref."scopeKind", ref."scopeKey", ref."preferPurchase", ref.related,
        (ref."preferPurchase" AND e.kind = ${entitySchema.enum.purchase}) DESC,
        (e.kind = 'sourceOccurrence'), e.kind, e.shortcode
    )
    SELECT
      m."scopeKind",
      m."scopeKey",
      m."gapIndex",
      subject.entity,
      subject."entityId",
      subject.shortcode,
      m.stage,
      CASE WHEN m.stage IN (${"ended"}, ${"stuck"}, ${"working"})
        THEN ${scopeStageSeveritySql(sql`m.stage`)}
        ELSE CASE WHEN m.gap->>'workClass' = ${gapWorkClass.enum.member_hold} THEN 3 ELSE 4 END
      END AS severity,
      m.gap->>'workClass' AS "workClass",
      m.gap->>'kind' AS "gapKind",
      m.gap->>'holdKind' AS "holdKind",
      m.gap->>'actor' AS actor,
      ${clusterKeySql(sql`subject.entity`, sql`m."scopeKind"`, sql`m.gap`)} AS cluster,
      coalesce(m.gap->>'input', '') AS "firstGap",
      coalesce(m.since, ${isoText(sql`subject."createdAt"`)}) AS since,
      CASE
        WHEN m."scopeKind" = 'shipmentPacket' AND starts_with(m."scopeKey", 'work:shipment-packet:')
          THEN split_part(m."scopeKey", ':', 4)::uuid
        WHEN subject.entity = ${entitySchema.enum.email}
          THEN mail."ledgerPartyId"
        ELSE NULL::uuid
      END AS "memberPartyId",
      (
        (m."scopeKind" = 'shipmentPacket' AND starts_with(m."scopeKey", 'work:shipment-packet:'))
        OR (subject.entity = ${entitySchema.enum.email} AND m."scopeKind" = 'bankEvent' AND starts_with(m."scopeKey", 'work:payment-notice:'))
      ) AS "memberScoped",
      (m."scopeKind" = 'quality' AND m.rules IS NOT DISTINCT FROM 'derived-work' AND m.gap->>'cohort' IS NOT NULL) AS "isPublishedQuality",
      (coalesce(m.gap->'actions', '[]'::jsonb) @> ${JSON.stringify([{ field: GROUP_ANSWER_FIELD }])}::jsonb) AS "isGroupAnswer",
      (jsonb_array_length(coalesce(m.gap->'actions', '[]'::jsonb)) > 0) AS "hasActions",
      (
        m."scopeKind" IN ('bankEvent', 'purchaseEvent')
        AND starts_with(m."scopeKey", 'work:')
        AND NOT (m."scopeKind" = 'bankEvent' AND starts_with(m."scopeKey", 'work:payment-notice:'))
        AND NOT ${livePurchasePaperworkWaitExpr(sql`m."scopeKind"`, sql`m."scopeKey"`, sql`m.gap`)}
      ) AS "isWorkKey",
      m.gap
    FROM canonical_subjects subject
    JOIN member_scopes m USING ("scopeKind", "scopeKey", "preferPurchase")
    LEFT JOIN "Email" mail ON subject.entity = ${entitySchema.enum.email}
      AND mail.id = subject."entityId" AND ${notDeleted("mail")}
    WHERE subject.shortcode IS NOT NULL
      AND (subject.entity <> ${entitySchema.enum.email} OR mail.id IS NOT NULL)
  `;
}

const dedupeScopes = (
  scopes: readonly WorkItemScopeRef[],
): WorkItemScopeRef[] => {
  const seen = new Map<string, WorkItemScopeRef>();
  for (const scope of scopes) {
    if (!scope.kind || !scope.key) continue;
    seen.set(`${scope.kind}\0${scope.key}`, scope);
  }
  return [...seen.values()];
};

/**
 * Incrementally resync `WorkItem` rows for a set of `(scopeKind, scopeKey)`
 * pairs inside the caller's transaction.
 */
export async function syncWorkItemsForScopes(
  db: WorkItemQueryInput,
  scopes: readonly WorkItemScopeRef[],
  consumers: readonly WorkItemConsumer[] = PRODUCTION_WORK_CONSUMERS,
): Promise<void> {
  const unique = dedupeScopes(scopes);
  if (!unique.length) return;
  const q = queryClient(db);
  const payload = JSON.stringify(unique);
  await q.execute(sql`
    DELETE FROM "WorkItem" w
    USING jsonb_to_recordset(${payload}::jsonb) AS t(kind text, key text)
    WHERE w."scopeKind" = t.kind AND w."scopeKey" = t.key
  `);
  await q.execute(sql`
    INSERT INTO "WorkItem" (
      "scopeKind", "scopeKey", "gapIndex", entity, "entityId", shortcode,
      stage, severity, "workClass", "gapKind", "holdKind", actor,
      cluster, "firstGap", since, "memberPartyId", "memberScoped",
      "isPublishedQuality", "isGroupAnswer", "hasActions", "isWorkKey", gap
    )
    SELECT
      "scopeKind", "scopeKey", "gapIndex", entity, "entityId", shortcode,
      stage, severity, "workClass", "gapKind", "holdKind", actor,
      cluster, "firstGap", since, "memberPartyId", "memberScoped",
      "isPublishedQuality", "isGroupAnswer", "hasActions", "isWorkKey", gap
    FROM (${projectWorkItemsSql(
      consumers,
      sql`EXISTS (
        SELECT 1 FROM jsonb_to_recordset(${payload}::jsonb) AS target(kind text, key text)
        WHERE target.kind = s."scopeKind" AND target.key = s."scopeKey"
      )`,
    )}) projected
    ON CONFLICT ("scopeKind", "scopeKey", "gapIndex") DO UPDATE SET
      entity = excluded.entity,
      "entityId" = excluded."entityId",
      shortcode = excluded.shortcode,
      stage = excluded.stage,
      severity = excluded.severity,
      "workClass" = excluded."workClass",
      "gapKind" = excluded."gapKind",
      "holdKind" = excluded."holdKind",
      actor = excluded.actor,
      cluster = excluded.cluster,
      "firstGap" = excluded."firstGap",
      since = excluded.since,
      "memberPartyId" = excluded."memberPartyId",
      "memberScoped" = excluded."memberScoped",
      "isPublishedQuality" = excluded."isPublishedQuality",
      "isGroupAnswer" = excluded."isGroupAnswer",
      "hasActions" = excluded."hasActions",
      "isWorkKey" = excluded."isWorkKey",
      gap = excluded.gap,
      "updatedAt" = now()
  `);
}

/**
 * Resync every `WorkItem` scope affected when one or more entities are
 * soft-deleted, merged, or have their status/owner changed.
 */
export async function syncWorkItemsForEntities(
  db: WorkItemQueryInput,
  entityIds: readonly string[],
  consumers: readonly WorkItemConsumer[] = PRODUCTION_WORK_CONSUMERS,
): Promise<void> {
  const uniqueIds = [...new Set(entityIds.filter(Boolean))];
  if (!uniqueIds.length) return;
  const q = queryClient(db);
  const { rows } = await q.execute<{ kind: string; key: string }>(sql`
    SELECT DISTINCT kind, key FROM (
      SELECT "scopeKind" AS kind, "scopeKey" AS key
      FROM "WorkItem"
      WHERE "entityId" = ANY(${columnArrayParam(uniqueIds)})
      UNION
      SELECT "scopeKind" AS kind, "scopeKey" AS key
      FROM "RecordKey"
      WHERE "entityId" = ANY(${columnArrayParam(uniqueIds)})
        AND "mergedAt" IS NULL
      UNION
      SELECT "scopeKind" AS kind, "scopeKey" AS key
      FROM "ScopeState"
      WHERE "scopeKind" = 'emailState' AND "scopeKey" = ANY(${textArrayParam(uniqueIds)})
      UNION
      SELECT "scopeKind" AS kind, "scopeKey" AS key
      FROM "ScopeState"
      WHERE "scopeKind" = ${RESEARCH_DUPLICATE_SCOPE}
        AND ${openScopeWorkWhere(sql`gaps`, sql`"mergedIntoKey"`)}
        AND (
          split_part(split_part("scopeKey", '|', 1), ':', 2) = ANY(${textArrayParam(uniqueIds)})
          OR split_part(split_part("scopeKey", '|', 2), ':', 2) = ANY(${textArrayParam(uniqueIds)})
        )
    ) affected
  `);
  if (rows.length) await syncWorkItemsForScopes(q, rows, consumers);
}

export type WorkItemConsistencyReport = {
  consistent: boolean;
  storedCount: number;
  liveCount: number;
  missingCount: number;
  extraCount: number;
  mismatchedCount: number;
  sampleDriftingScopes: Array<{
    scopeKind: string;
    scopeKey: string;
    reason: "missing" | "extra" | "mismatched";
  }>;
};

/**
 * Compare the maintained `WorkItem` table against the live `ScopeState`
 * projection and report any missing, extra, or mismatched rows.
 */
export async function checkWorkItemConsistency(
  db: RepositoryQueryInput,
  consumers: readonly WorkItemConsumer[] = PRODUCTION_WORK_CONSUMERS,
): Promise<WorkItemConsistencyReport> {
  const q = repositoryQueries(db);
  const {
    rows: [summary],
  } = await q.execute<{
    storedCount: number;
    liveCount: number;
    missingCount: number;
    extraCount: number;
    mismatchedCount: number;
    sampleDriftingScopes: WorkItemConsistencyReport["sampleDriftingScopes"];
  }>(sql`
    WITH live AS MATERIALIZED (${projectWorkItemsSql(consumers)}),
    diff AS MATERIALIZED (
      SELECT
        coalesce(w."scopeKind", l."scopeKind") AS "scopeKind",
        coalesce(w."scopeKey", l."scopeKey") AS "scopeKey",
        CASE
          WHEN w."scopeKind" IS NULL THEN ${"missing"}::text
          WHEN l."scopeKind" IS NULL THEN ${"extra"}::text
          WHEN (
            w.entity, w."entityId", w.shortcode, w.stage, w.severity,
            w."workClass", w."gapKind", w."holdKind", w.actor, w.cluster,
            w."firstGap", w.since, w."memberPartyId", w."memberScoped",
            w."isPublishedQuality", w."isGroupAnswer", w."hasActions", w."isWorkKey"
          ) IS DISTINCT FROM (
            l.entity, l."entityId", l.shortcode, l.stage, l.severity,
            l."workClass", l."gapKind", l."holdKind", l.actor, l.cluster,
            l."firstGap", l.since, l."memberPartyId", l."memberScoped",
            l."isPublishedQuality", l."isGroupAnswer", l."hasActions", l."isWorkKey"
          ) THEN ${"mismatched"}::text
          ELSE NULL
        END AS reason
      FROM "WorkItem" w
      FULL OUTER JOIN live l
        ON w."scopeKind" = l."scopeKind"
        AND w."scopeKey" = l."scopeKey"
        AND w."gapIndex" = l."gapIndex"
    ),
    drifting AS (
      SELECT DISTINCT ON ("scopeKind", "scopeKey") "scopeKind", "scopeKey", reason
      FROM diff
      WHERE reason IS NOT NULL
      ORDER BY "scopeKind", "scopeKey", reason
      LIMIT 25
    )
    SELECT
      (SELECT count(*)::int FROM "WorkItem") AS "storedCount",
      (SELECT count(*)::int FROM live) AS "liveCount",
      (SELECT count(*)::int FROM diff WHERE reason = ${"missing"}) AS "missingCount",
      (SELECT count(*)::int FROM diff WHERE reason = ${"extra"}) AS "extraCount",
      (SELECT count(*)::int FROM diff WHERE reason = ${"mismatched"}) AS "mismatchedCount",
      coalesce(
        (SELECT jsonb_agg(to_jsonb(d) ORDER BY d."scopeKind", d."scopeKey") FROM drifting d),
        '[]'::jsonb
      ) AS "sampleDriftingScopes"
  `);
  const report = summary ?? {
    storedCount: 0,
    liveCount: 0,
    missingCount: 0,
    extraCount: 0,
    mismatchedCount: 0,
    sampleDriftingScopes: [],
  };
  return {
    ...report,
    consistent:
      report.missingCount === 0 &&
      report.extraCount === 0 &&
      report.mismatchedCount === 0,
  };
}

/** Transactionally rebuild the entire `WorkItem` projection from live `ScopeState`. */
export async function rebuildWorkItems(
  db: RepositoryQueryInput,
  consumers: readonly WorkItemConsumer[] = PRODUCTION_WORK_CONSUMERS,
): Promise<{ rowCount: number }> {
  return repositoryTransactionOn(db, async (q) => {
    await q.execute(sql`DELETE FROM "WorkItem"`);
    const {
      rows: [inserted],
    } = await q.execute<{ rowCount: number }>(sql`
      WITH written AS (
        INSERT INTO "WorkItem" (
          "scopeKind", "scopeKey", "gapIndex", entity, "entityId", shortcode,
          stage, severity, "workClass", "gapKind", "holdKind", actor,
          cluster, "firstGap", since, "memberPartyId", "memberScoped",
          "isPublishedQuality", "isGroupAnswer", "hasActions", "isWorkKey", gap
        )
        SELECT
          "scopeKind", "scopeKey", "gapIndex", entity, "entityId", shortcode,
          stage, severity, "workClass", "gapKind", "holdKind", actor,
          cluster, "firstGap", since, "memberPartyId", "memberScoped",
          "isPublishedQuality", "isGroupAnswer", "hasActions", "isWorkKey", gap
        FROM (${projectWorkItemsSql(consumers)}) projected
        RETURNING 1
      )
      SELECT count(*)::int AS "rowCount" FROM written
    `);
    return { rowCount: inserted?.rowCount ?? 0 };
  });
}
