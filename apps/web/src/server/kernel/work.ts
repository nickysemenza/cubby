import { entitySchema } from "@cubby/schemas/entity";
/** Batched reads for Needs you and the work carrying a Run. */
import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import {
  bindingBasis,
  passWork,
  type PassWork,
} from "@cubby/schemas/kernel/machinery";
import {
  GROUP_ANSWER_FIELD,
  gapWorkClass,
  kernelGap,
} from "@cubby/schemas/kernel/stage";
import {
  needsYouPage,
  runWork,
  type NeedsYouPage,
  type RunWork,
} from "@cubby/schemas/kernel/work";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { RESEARCH_EVIDENCE_ACTOR } from "@cubby/schemas/work-queue-policy";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";

import { visibleFieldGapSql } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  financialClaimGroupVisible,
  livePurchasePaperworkWait,
  pricedOrderLinesWait,
} from "~/server/domains/financial-transaction/repo/work-facts";
import { workScopeStateSql } from "~/server/domains/run/repo/run-execution";
import {
  catalogResearchWaits,
  storedCatalogResearchWait,
} from "~/server/generic/data-quality/repo/sql";
import { askRejectedSql } from "~/server/kernel/ask-rejection";
import { isoText } from "~/server/kernel/sql-time";

import { askRetryScope, memberAskRetryGaps } from "./ask-retry-publication";
import { MAX_SCOPE_ATTEMPTS, passOrder } from "./claim";
import { machineryErrorText } from "./error-presentation";
import { gapSinceSql } from "./held-gap";
import type { KernelRegistry } from "./registry";
import { ASK, STAGE } from "./vocab";
import { livePublishedPair } from "./work-publication";

/** The cluster key of a member gap; Needs you groups and filters on it. */
const clusterKeySql = (entity: SQL, scopeKind: SQL, gap: SQL) => sql`coalesce(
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

const publicEntity = alias(entityIdentity, "e");

type Q = Pick<RepositoryQueryClient, "execute">;

type WorkItem = NeedsYouPage["items"][number];
type WorkAction = WorkItem["actions"][number];
type NeedsYouSupplement = { cohort?: string } & Pick<
  WorkItem,
  "entity" | "shortcode" | "firstGap" | "since" | "reconciler" | "gapKind"
> &
  (
    | {
        workClass: "member_hold";
        holdKind: NonNullable<WorkItem["holdKind"]>;
        actions: readonly [WorkAction, ...WorkAction[]];
      }
    | { workClass: "evidence_wait" | "agent_work"; holdKind: null }
  );

export type NeedsYouOptions = {
  selected?: readonly { entity: string; shortcode: string }[];
  limit?: number;
  offset?: number;
  additional?: readonly NeedsYouSupplement[];
  /**
   * One cluster's records rather than one row per cluster, leaving out those
   * already queued for a rerun, so an answer is applied once.
   */
  cluster?: string;
  /**
   * `agent`: the same read over gaps an agent supplies, the research Cubby
   * routes out of Needs you. Supplements are member rows and are left out.
   */
  actor?: "you" | "agent" | "evidence";
  entities?: readonly string[];
  memberPartyId?: string | null;
  /** Counts by reason and record type instead of rows. */
  summary?: true;
  /** One reason and record type's rows. */
  group?: { key: string };
};

export async function loadRunPasses(q: Q, runId: string): Promise<PassWork[]> {
  const result = await q.execute<{
    name: string;
    key: string;
    stage: string;
    availableAt: string | null;
    waitCause: string | null;
    attempts: number;
    maxAttempts: number;
    lastError: string | null;
    doneAt: string | null;
    cancelledAt: string | null;
  }>(sql`
    SELECT name, key, ("durationHistory"->-1->>'ms')::float8 AS "durationMs", ${isoText(sql`"updatedAt"`)} AS "updatedAt",
      CASE WHEN "cancelledAt" IS NOT NULL THEN ${STAGE.ended}
        WHEN "doneAt" IS NOT NULL THEN ${STAGE.done}
        WHEN attempts >= "maxAttempts" THEN ${STAGE.stuck}
        WHEN "claimToken" IS NOT NULL AND "claimDeadline" > now() THEN ${STAGE.working}
        ELSE ${STAGE.waiting} END AS stage,
      ${isoText(sql`"availableAt"`)} AS "availableAt", "waitCause", attempts, "maxAttempts", "lastError",
      ${isoText(sql`"doneAt"`)} AS "doneAt", ${isoText(sql`"cancelledAt"`)} AS "cancelledAt"
    FROM "Pass" WHERE "runId" = ${runId}::uuid ORDER BY ${passOrder()}`);
  return result.rows.map((row) =>
    passWork.parse({
      ...row,
      lastError: machineryErrorText(row.lastError),
      costMicros: 0,
    }),
  );
}

const severity = sql`CASE stage WHEN ${STAGE.ended} THEN 0 WHEN ${STAGE.stuck} THEN 1
    WHEN ${STAGE.working} THEN 2 WHEN ${STAGE.needsYou} THEN 3 WHEN ${STAGE.waiting} THEN 4 ELSE 5 END`;

const machineryConsumers = (registry: KernelRegistry) =>
  [...registry.machinery.values()].flatMap((capability) =>
    (capability.scopes ?? []).map((kind) => ({
      entity: capability.entity,
      kind,
    })),
  );
/** The scope gap relation shared by Needs you and the Work queue. */
function includeCatalogWaits(
  options: NonNullable<Parameters<typeof scopeGapRecordsSql>[1]>,
) {
  return (
    (!options.workClass || options.workClass === "evidence_wait") &&
    (!options.selectedCause?.workClass ||
      options.selectedCause.workClass === "evidence_wait") &&
    (!options.selectedCause?.gapKind ||
      options.selectedCause.gapKind === "evidence") &&
    (!options.selectedCause?.reconciler ||
      options.selectedCause.reconciler === "quality")
  );
}

export function scopeGapRecordsSql(
  registry: KernelRegistry,
  options: {
    workClass?: z.output<typeof gapWorkClass>;
    excludeDirty?: boolean;
    excludePublishedQuality?: boolean;
    executableAgentOnly?: boolean;
    selectedCause?: {
      reconciler?: string;
      gapKind?: string;
      workClass?: string;
    };
    retryMemberPartyId?: string | null;
    entities?: readonly string[];
    record?: { entity: string; shortcode: string };
    memberPartyId?: string | null;
  } = {},
): SQL {
  const subjectTokens = (gap: SQL) => sql`ARRAY(
    SELECT DISTINCT ref.token
    FROM jsonb_array_elements(coalesce((${gap})->'actions', '[]'::jsonb)) action
    CROSS JOIN LATERAL (VALUES (action->>'subject'), (action->>${"field"})) ref(token)
    WHERE ref.token IS NOT NULL
    UNION
    SELECT ref.token
    FROM jsonb_array_elements_text(coalesce(nullif((${gap})->'relatedSubjects', 'null'::jsonb), '[]'::jsonb)) ref(token)
    WHERE (${gap})->>'workClass' <> ${"member_hold"}
      AND jsonb_array_length(coalesce((${gap})->'actions', '[]'::jsonb)) = 0
  )`;
  const canonicalSubjects = (scopes: SQL) => sql`
    SELECT DISTINCT ON (ref."scopeKind", ref."scopeKey", ref."preferPurchase")
      ref."scopeKind", ref."scopeKey", ref."preferPurchase", e.id, e.kind AS entity, e.shortcode, e."createdAt"
    FROM (
      SELECT m."scopeKind", m."scopeKey", m."preferPurchase", k."entityId" AS id, k.entity AS kind, false AS related
      FROM ${scopes} m JOIN "RecordKey" k USING ("scopeKind", "scopeKey")
      WHERE k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
      UNION ALL
      SELECT m."scopeKind", m."scopeKey", m."preferPurchase", parsed.id, split_part(m."scopeKey", ':', 1), false
      FROM ${scopes} m
      CROSS JOIN LATERAL (
        SELECT CASE WHEN pg_input_is_valid(split_part(m."scopeKey", ':', 2), ${"uuid"})
                    THEN split_part(m."scopeKey", ':', 2)::uuid END AS id
      ) parsed
      WHERE m."scopeKind" IN ('fields', 'quality')
        AND m."scopeKey" = split_part(m."scopeKey", ':', 1) || ':' || parsed.id::text
      UNION ALL
      SELECT m."scopeKind", m."scopeKey", m."preferPurchase", parsed.id, consumer.entity, false
      FROM ${scopes} m JOIN consumers consumer ON consumer.kind = m."scopeKind"
      CROSS JOIN LATERAL (
        SELECT CASE WHEN pg_input_is_valid(m."scopeKey", ${"uuid"}) THEN m."scopeKey"::uuid END AS id
      ) parsed
      WHERE m."scopeKey" = parsed.id::text
      UNION ALL
      SELECT m."scopeKind", m."scopeKey", m."preferPurchase", split_part(m."scopeKey", ':', 3)::uuid, ${entitySchema.enum.email}, false
      FROM ${scopes} m
      WHERE m."scopeKind" = 'bankEvent' AND starts_with(m."scopeKey", 'work:payment-notice:')
      UNION ALL
      SELECT m."scopeKind", m."scopeKey", m."preferPurchase", split_part(m."scopeKey", ':', 6)::uuid,
        split_part(m."scopeKey", ':', 5), false
      FROM ${scopes} m
      WHERE m."scopeKind" = 'shipmentPacket' AND starts_with(m."scopeKey", 'work:shipment-packet:')
        AND split_part(m."scopeKey", ':', 4) = ${options.memberPartyId ?? options.retryMemberPartyId ?? null}::text
      UNION ALL
      SELECT m."scopeKind", m."scopeKey", m."preferPurchase", parsed.id, split_part(ref.token, ':', 1),
        jsonb_array_length(coalesce(m.gap->'actions', '[]'::jsonb)) = 0
      FROM ${scopes} m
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
    ORDER BY ref."scopeKind", ref."scopeKey", ref."preferPurchase", ref.related, (ref."preferPurchase" AND e.kind = ${entitySchema.enum.purchase}) DESC, (e.kind = 'sourceOccurrence'), e.kind, e.shortcode`;
  return sql`
    WITH consumers AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(machineryConsumers(registry))}::jsonb) c(entity text, kind text)
      ${registry.reconcilers.has("emailState") ? sql`UNION SELECT ${entitySchema.enum.email}::text, 'emailState'` : sql``}
      UNION SELECT ${entitySchema.enum.run}::text, ${PREPARED_IMPORT_SCOPE}::text
    ), member_scopes AS MATERIALIZED (
      SELECT s."scopeKind", s."scopeKey", s.stage, detail.gap,
        ${gapSinceSql(sql`detail.gap`, sql`p."createdAt"`, sql`coalesce(s."inputsChangedAt", s."reconciledAt")`)} AS since,
        ${subjectTokens(sql`detail.gap`)} AS subject_tokens
      FROM ${workScopeStateSql()} s
      LEFT JOIN "Drift" p USING ("scopeKind", "scopeKey")
      CROSS JOIN LATERAL jsonb_array_elements(s.gaps) stored(gap)
      CROSS JOIN LATERAL (SELECT stored.gap WHERE ${visibleFieldGapSql(sql`s."scopeKind"`, sql`stored.gap`)} OFFSET 0) detail
      WHERE s."scopeKind" NOT IN (${askRetryScope}, 'importReview') AND ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
        AND NOT ${storedCatalogResearchWait(sql`s."scopeKind"`, sql`s."scopeKey"`, sql`stored.gap`)}
        AND ${livePublishedPair(sql`s."scopeKind"`, sql`s."scopeKey"`)}
        ${options.memberPartyId === undefined ? sql`` : sql`AND ${financialClaimGroupVisible(sql`detail.gap`, sql`${options.memberPartyId}::uuid`)}`}
        ${options.selectedCause?.reconciler ? sql`AND s."scopeKind" = ${options.selectedCause.reconciler}` : sql``}
        ${options.selectedCause?.gapKind ? sql`AND detail.gap->>'kind' = ${options.selectedCause.gapKind}` : sql``}
        ${options.selectedCause?.workClass ? sql`AND detail.gap->>'workClass' = ${options.selectedCause.workClass}` : sql``}
        ${
          options.excludePublishedQuality
            ? sql`AND NOT (s."scopeKind" = 'quality' AND s.rules IS NOT DISTINCT FROM 'derived-work'
          AND detail.gap->>'cohort' IS NOT NULL)`
            : sql``
        }
        ${
          options.workClass === "member_hold"
            ? sql``
            : sql`AND (NOT (s."scopeKind" IN ('bankEvent', 'purchaseEvent') AND starts_with(s."scopeKey", 'work:'))
          OR (s."scopeKind" = 'bankEvent' AND starts_with(s."scopeKey", 'work:payment-notice:'))
          OR ${livePurchasePaperworkWait(sql`s."scopeKind"`, sql`s."scopeKey"`, sql`detail.gap`)})`
        }
        AND ${
          options.workClass
            ? sql`detail.gap->>'workClass' = ${options.workClass}`
            : sql`detail.gap->>'workClass' <> ${gapWorkClass.enum.member_hold}`
        }
        AND detail.gap->>'askState' IS DISTINCT FROM ${kernelGap.shape.askState.unwrap().unwrap().enum.abandoned}
        AND detail.gap->>${"inputHash"} IS NULL
        ${
          options.workClass === "member_hold"
            ? sql`AND s.gaps @> '[{"actor":"you"}]'::jsonb
              AND detail.gap->>'actor' = 'you'
              AND detail.gap->>'holdKind' IS NOT NULL
              AND (jsonb_array_length(coalesce(detail.gap->'actions', '[]'::jsonb)) > 0
                OR (s."scopeKind" = ${PREPARED_IMPORT_SCOPE} AND detail.gap->>'holdKind' = ${"identity_ambiguity"}))`
            : sql``
        }
      ${
        includeCatalogWaits(options)
          ? sql`
        UNION ALL
        SELECT 'quality', "scopeKey", ${STAGE.waiting},
          jsonb_build_object('kind', ${"evidence"}::text, 'workClass', ${"evidence_wait"}::text,
            'holdKind', NULL, 'cause', ${"quality.catalog-research-wait"}::text, 'roster', ${"stable"}::text, 'input', reason,
            'actor', ${RESEARCH_EVIDENCE_ACTOR}::text, 'actions', '[]'::jsonb),
          ${isoText(sql`live.at`)}, ARRAY[]::text[]
        FROM (${catalogResearchWaits()}) live`
          : sql``
      }
      ${
        !options.executableAgentOnly &&
        (!options.workClass || options.workClass === "agent_work") &&
        (!options.selectedCause?.workClass ||
          options.selectedCause.workClass === "agent_work") &&
        (!options.selectedCause?.gapKind ||
          options.selectedCause.gapKind === "decision")
          ? sql`
      UNION ALL
      SELECT d."scopeKind", d."scopeKey", ${STAGE.stuck},
        jsonb_build_object('kind', ${kernelGap.shape.kind.enum.decision}::text, 'workClass', ${gapWorkClass.enum.agent_work}::text,
          'holdKind', NULL, 'cause', ${"kernel.isolated-failure"}::text, 'roster', ${"stable"}::text, 'input', 'Investigate the isolated reconciliation failure', 'actions', '[]'::jsonb),
        ${isoText(sql`d."updatedAt"`)}, ARRAY[]::text[]
      FROM "ScopeDirty" d JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
      WHERE d.attempts > ${MAX_SCOPE_ATTEMPTS} AND s."errorClass" = 'isolated' AND s."mergedIntoKey" IS NULL
        AND (NOT starts_with(d."scopeKey", 'work:')
          OR (d."scopeKind" = 'bankEvent' AND starts_with(d."scopeKey", 'work:payment-notice:')))
        ${options.selectedCause?.reconciler ? sql`AND d."scopeKind" = ${options.selectedCause.reconciler}` : sql``}
      `
          : sql``
      }
    ), actionable AS MATERIALIZED (
      SELECT m.*, coalesce(m."scopeKind" = 'purchaseEvent' AND (
        (m.gap->>'workClass' = ${gapWorkClass.enum.agent_work} AND (
          starts_with(m."scopeKey", 'order:')
          OR (m.gap->>'kind' = ${kernelGap.shape.kind.enum.decision}
            AND jsonb_array_length(coalesce(m.gap->'actions', '[]'::jsonb)) = 0
            AND EXISTS (
              -- Accepted orders can settle on the bank transaction scope.
              SELECT 1 FROM "EvidenceBinding" binding
              WHERE binding."scopeKind" = 'purchaseEvent'
                AND binding."factKind" = 'orderObservation'
                AND ((binding.basis = ${bindingBasis.enum.baseline} AND binding."scopeKey" = m."scopeKey")
                  OR (binding.basis <> ${bindingBasis.enum.baseline} AND binding."eventKey" = m."scopeKey"))
            )
          )
        ))
        OR (m.gap->>'kind' = ${kernelGap.shape.kind.enum.evidence} AND m.gap->>'input' = ${pricedOrderLinesWait})
      ), false) AS "preferPurchase"
      FROM member_scopes m WHERE NOT EXISTS (
        SELECT 1 FROM "ScopeDirty" d
        WHERE d."scopeKind" = m."scopeKind" AND d."scopeKey" = m."scopeKey"
          AND (${!!options.excludeDirty} OR m.gap->'actions' @> ${JSON.stringify([{ field: GROUP_ANSWER_FIELD }])}::jsonb)
      )
    ), scope_records AS (
      SELECT DISTINCT ON (entity, shortcode, cluster) entity, shortcode, id, "scopeKind", "scopeKey",
        since, severity, cluster, "firstGap", gap
      FROM (
        SELECT subject.*, coalesce(m.since, ${isoText(sql`subject."createdAt"`)}) AS since,
          m.gap->>${"input"} AS "firstGap", m.gap,
          ${clusterKeySql(sql`subject.entity`, sql`m."scopeKind"`, sql`m.gap`)} AS cluster,
          CASE WHEN stage IN (${STAGE.ended}, ${STAGE.stuck}, ${STAGE.working})
            THEN ${severity} ELSE CASE WHEN m.gap->>'workClass' = ${gapWorkClass.enum.member_hold} THEN 3 ELSE 4 END END AS severity
        FROM (${canonicalSubjects(sql`actionable`)}) subject
        JOIN actionable m USING ("scopeKind", "scopeKey", "preferPurchase")
        WHERE subject.shortcode IS NOT NULL
          ${
            options.executableAgentOnly
              ? sql`AND (
            m.gap->>'workClass' <> ${gapWorkClass.enum.agent_work}
            OR (m."preferPurchase" AND (subject.entity = ${entitySchema.enum.purchase} OR starts_with(m."scopeKey", 'order:')))
            OR jsonb_array_length(coalesce(m.gap->'actions', '[]'::jsonb)) > 0
          )`
              : sql``
          }
          AND (
            subject.entity <> ${entitySchema.enum.email}
            OR EXISTS (
              SELECT FROM "Email" source WHERE source.id = subject.id AND ${notDeleted("source")}
                ${options.memberPartyId === undefined ? sql`` : sql`AND source."ledgerPartyId" = ${options.memberPartyId}::uuid`}
                AND (m."scopeKind" <> 'bankEvent'
                  OR NOT starts_with(m."scopeKey", 'work:payment-notice:')
                  OR source."ledgerPartyId" = ${options.memberPartyId ?? options.retryMemberPartyId ?? null}::uuid)
                AND (
                  m."scopeKind" <> 'emailState'
                  OR (m.gap->>'cohort' IS DISTINCT FROM 'email:import-gap' AND m.gap->>'workClass' <> ${gapWorkClass.enum.member_hold})
                  OR source.status = ${sqlEnumConstant(emailStatus, "unsettled")}
                )
            )
          )
          AND (m."scopeKind" <> ${PREPARED_IMPORT_SCOPE} OR EXISTS (
            SELECT FROM "Run" r JOIN "LedgerParty" member ON member.id = r."ledgerPartyId"
              AND member."userId" = r."actorUserId" AND ${notDeleted("member")}
            WHERE r.id = subject.id AND ${notDeleted("r")}
              AND r."ledgerPartyId" = ${options.retryMemberPartyId ?? options.memberPartyId ?? null}::uuid
              AND r."retiredAt" IS NULL AND r.status = ${"running"} AND r.purpose = ${"file_import"}
          ))
          ${options.entities ? sql`AND subject.entity IN (SELECT jsonb_array_elements_text(${JSON.stringify(options.entities)}::jsonb))` : sql``}
          ${options.record ? sql`AND subject.entity = ${options.record.entity} AND subject.shortcode = ${options.record.shortcode}` : sql``}
      ) ranked
      ORDER BY entity, shortcode, cluster, since, "scopeKind", "scopeKey"
    )
    SELECT * FROM scope_records
    ${
      options.retryMemberPartyId !== undefined
        ? sql`
    UNION ALL
    SELECT candidate.entity, candidate.shortcode, candidate.id, candidate.gap->>'feature', NULL::text, candidate.gap->>'since',
      CASE WHEN candidate.gap->>'workClass' = ${gapWorkClass.enum.member_hold} THEN 3 ELSE 4 END,
      ${clusterKeySql(sql`candidate.entity`, sql`candidate.gap->>'feature'`, sql`candidate.gap`)},
      candidate.gap->>'input', candidate.gap
    FROM (${memberAskRetryGaps(options.retryMemberPartyId)}) candidate
    WHERE ${options.workClass ? sql`candidate.gap->>'workClass' = ${options.workClass}` : sql`candidate.gap->>'workClass' <> ${gapWorkClass.enum.member_hold}`}
      ${options.executableAgentOnly ? sql`AND candidate.gap->>'workClass' <> ${gapWorkClass.enum.agent_work}` : sql``}
      ${options.selectedCause?.reconciler ? sql`AND candidate.gap->>'feature' = ${options.selectedCause.reconciler}` : sql``}
      ${options.selectedCause?.gapKind ? sql`AND candidate.gap->>'kind' = ${options.selectedCause.gapKind}` : sql``}
      ${options.selectedCause?.workClass ? sql`AND candidate.gap->>'workClass' = ${options.selectedCause.workClass}` : sql``}
      ${options.entities ? sql`AND candidate.entity = ANY(${textArrayParam(options.entities)})` : sql``}
    `
        : sql``
    }
`;
}

/**
 * One row per cluster of public records with a member-supplied gap, oldest
 * first; each row is its oldest record with the cluster's key, size and first
 * records. No per-record reads.
 */
export async function readNeedsYou(
  db: Database,
  registry: KernelRegistry,
  options: NeedsYouOptions = {},
): Promise<NeedsYouPage> {
  const limit = Math.max(
    1,
    Math.min(100, Math.floor(options.limit ?? (options.summary ? 5 : 50))),
  );
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const actor = options.actor ?? "you";
  const workClass =
    actor === "you"
      ? "member_hold"
      : actor === "agent"
        ? "agent_work"
        : "evidence_wait";
  const additional = (options.additional ?? []).filter(
    (row) =>
      row.workClass === workClass &&
      (!options.entities || options.entities.includes(row.entity)),
  );
  const result = await repositoryQueries(db).execute<{
    items: unknown;
    count: number;
    clusterCount: number;
  }>(sql`
    WITH eligible AS MATERIALIZED (
      ${scopeGapRecordsSql(registry, { workClass, ...options, retryMemberPartyId: options.memberPartyId, excludeDirty: !!options.cluster })}
    ), candidates AS (
      SELECT *, 0::bigint AS ordinal FROM eligible
      UNION ALL
      SELECT extra.item->>'entity', extra.item->>${"shortcode"}, NULL::uuid,
        extra.item->>'reconciler', NULL::text, extra.item->>'since',
        ${actor === "you" ? 3 : 4},
        ${clusterKeySql(sql`extra.item->>'entity'`, sql`extra.item->>'reconciler'`, sql`detail.gap`)},
        extra.item->>'firstGap', detail.gap, extra.ordinal
      FROM jsonb_array_elements(${JSON.stringify(additional)}::jsonb)
        WITH ORDINALITY AS extra(item, ordinal)
      CROSS JOIN LATERAL (SELECT jsonb_build_object(
        'input', extra.item->>'firstGap', 'kind', extra.item->>'gapKind',
        'cohort', extra.item->>'cohort',
        'workClass', extra.item->>'workClass', 'holdKind', extra.item->>'holdKind',
        'actions', coalesce(extra.item->'actions', '[]'::jsonb)
      ) AS gap) detail
    ), combined AS (
      SELECT DISTINCT ON (entity, shortcode, cluster) * FROM candidates
      ORDER BY entity, shortcode, cluster, ordinal, since NULLS LAST
    ), clustered AS MATERIALIZED (
      SELECT combined.*,
        count(*) OVER (PARTITION BY cluster) AS cluster_count,
        row_number() OVER (PARTITION BY cluster
          ORDER BY (ordinal > 0), since NULLS LAST, entity, shortcode) AS cluster_rank
      FROM combined WHERE ${options.cluster ? sql`cluster = ${options.cluster}` : sql`true`}
        AND ${options.group ? sql`cluster = ${options.group.key}` : sql`true`}
    )
    ${
      options.summary
        ? sql`
    , grouped AS MATERIALIZED (
      SELECT cluster AS key, entity, (array_agg("firstGap" ORDER BY cluster_rank))[1] AS "firstGap", "scopeKind" AS reconciler,
        gap->>'kind' AS "gapKind", gap->>'workClass' AS "workClass", gap->>'holdKind' AS "holdKind",
        min(since) AS since, count(*)::int AS count
      FROM clustered GROUP BY cluster, entity, "scopeKind", "gapKind", "workClass", "holdKind"
    ), page AS (
      SELECT * FROM grouped ORDER BY since, entity, key LIMIT ${limit} OFFSET ${offset}
    )
    SELECT (SELECT coalesce(sum(count), 0)::int FROM grouped) AS count,
      (SELECT count(*)::int FROM grouped) AS "clusterCount", '[]'::jsonb AS items,
      coalesce(jsonb_agg(to_jsonb(page) ORDER BY since, entity, key), '[]'::jsonb) AS groups
    FROM page`
        : sql`, samples AS (
      SELECT cluster, jsonb_agg(shortcode ORDER BY cluster_rank) AS sample
      FROM clustered WHERE cluster_rank <= 5 GROUP BY cluster
    ), page AS MATERIALIZED (
      SELECT * FROM clustered WHERE ${options.cluster ? sql`true` : sql`cluster_rank = 1`}
        AND ${
          options.selected
            ? sql`(entity, shortcode) IN (
          SELECT s.entity, s.shortcode FROM jsonb_to_recordset(${JSON.stringify(options.selected)}::jsonb) s(entity text, shortcode text)
        )`
            : sql`true`
        }
      ORDER BY (ordinal > 0), since NULLS LAST, ordinal, entity, shortcode LIMIT ${limit} OFFSET ${offset}
    ), siblings AS (
      SELECT k."scopeKind", k."scopeKey", p.id
      FROM page p JOIN "RecordKey" k ON k.entity = p.entity AND k."entityId" = p.id
      WHERE k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
      UNION
      SELECT kind, p.entity || ':' || p.id::text, p.id
      FROM page p CROSS JOIN (VALUES ('fields'), ('quality')) builtins(kind)
      WHERE p.id IS NOT NULL
      UNION
      SELECT consumer.kind, p.id::text, p.id
      FROM page p
      JOIN jsonb_to_recordset(${JSON.stringify(machineryConsumers(registry))}::jsonb) consumer(entity text, kind text)
        ON consumer.entity = p.entity
      WHERE p.id IS NOT NULL
    ), sibling_severity AS (
      SELECT siblings.id, min(${severity}) AS severity
      FROM siblings JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
      WHERE s."mergedIntoKey" IS NULL AND s.stage IN (${STAGE.ended}, ${STAGE.stuck}, ${STAGE.working})
      GROUP BY siblings.id
    )
    SELECT (SELECT count(*)::int FROM clustered) AS count,
      (SELECT count(*)::int FROM clustered WHERE cluster_rank = 1) AS "clusterCount",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'entity', page.entity, ${"shortcode"}::text, page.shortcode, 'stage', CASE least(page.severity, sibling_severity.severity)
            WHEN 0 THEN ${STAGE.ended} WHEN 1 THEN ${STAGE.stuck} WHEN 2 THEN ${STAGE.working}
            WHEN 3 THEN ${STAGE.needsYou} WHEN 4 THEN ${STAGE.waiting} ELSE ${STAGE.done} END,
          'since', page.since,
          'firstGap', page."firstGap",
          'actions', page.gap->'actions',
          'descendantCount', CASE WHEN page.gap->'actions' @>
            jsonb_build_array(jsonb_build_object('field', ${GROUP_ANSWER_FIELD}::text))
            THEN page.cluster_count END,
          'reconciler', page."scopeKind", 'gapKind', page.gap->>'kind',
          'workClass', page.gap->>'workClass', 'holdKind', page.gap->>'holdKind',
          'cluster', jsonb_build_object('key', page.cluster, ${"count"}::text, page.cluster_count, 'sample', samples.sample)
        ) ORDER BY (page.ordinal > 0), page.since NULLS LAST, page.ordinal, page.entity, page.shortcode)
        FROM page LEFT JOIN sibling_severity USING (id)
        LEFT JOIN samples USING (cluster)
      ), '[]'::jsonb) AS items`
    }`);
  return needsYouPage.parse(result.rows[0]);
}

export type RunAskSummary = {
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  pending: number;
};

/**
 * One-statement ask counts for a Run, matching `readRunWork`'s exact state and
 * stage predicates without loading scopes, passes, or individual Ask rows.
 */
export async function readRunAskSummary(
  db: Database,
  runId: string,
): Promise<RunAskSummary> {
  const { rows } = await repositoryQueries(db).execute<{
    total: number;
    completed: number;
    failed: number;
    skipped: number;
  }>(sql`
    WITH wanted AS (
      SELECT "askId" AS id FROM "AskScope" WHERE "runId" = ${runId}::uuid
      UNION SELECT "askId" FROM "Answer" WHERE "runId" = ${runId}::uuid AND "askId" IS NOT NULL
    )
    SELECT
      count(*)::int AS total,
      count(*) FILTER (
        WHERE a."cancelledAt" IS NULL AND a.state = ${ASK.answered}
      )::int AS completed,
      count(*) FILTER (
        WHERE a."cancelledAt" IS NULL
          AND a.state <> ${ASK.answered}
          AND (${askRejectedSql(sql`a`)} OR a.state = ${ASK.unknown} OR a.attempts >= a."maxAttempts")
      )::int AS failed,
      count(*) FILTER (
        WHERE a."cancelledAt" IS NOT NULL
      )::int AS skipped
    FROM wanted w
    JOIN "Ask" a ON a.id = w.id`);
  const row = rows[0] ?? { total: 0, completed: 0, failed: 0, skipped: 0 };
  return {
    ...row,
    pending: row.total - row.completed - row.failed - row.skipped,
  };
}

/** Scopes tied through evidence or Ask waiters, asks, and Pass instances carrying one Run. */
export async function readRunWork(
  db: Database,
  registry: KernelRegistry,
  runId: string,
): Promise<RunWork> {
  return repositoryTransactionDatabase(
    db,
    async (tx) => {
      const q = repositoryQueries(tx);
      const sources = [...registry.evidence.values()].flatMap((evidence) => {
        const columns = getTableColumns(evidence.table);
        return columns.runId
          ? [
              sql`SELECT ${evidence.kind}::text AS kind, ${columns.id}::text AS id FROM ${evidence.table} WHERE ${columns.runId} = ${runId}::uuid`,
            ]
          : [];
      });
      const facts = sources.length
        ? sql.join(sources, sql` UNION ALL `)
        : sql`SELECT NULL::text AS kind, NULL::text AS id WHERE false`;
      const [scopes, asks, passes] = await Promise.all([
        q.execute<{
          kind: string;
          key: string;
          attempts: number;
          nextAt: string | null;
          durationMs: number | null;
          reconciledAt: string | null;
          lastError: string | null;
          stage: string;
          firstGap: string | null;
          costMicros: number;
        }>(sql`
        WITH facts AS (${facts}), wanted AS (
          SELECT DISTINCT d."scopeKind" AS kind, d."scopeKey" AS key
          FROM facts f JOIN "FactKey" k ON k."factKind" = f.kind AND k."factId" = f.id
          JOIN "ScopeDep" d ON d.key = k.key
          UNION SELECT "scopeKind", "scopeKey" FROM "AskScope" WHERE "runId" = ${runId}::uuid
          UNION SELECT 'fields', 'run:' || ${runId}::text
          UNION SELECT 'quality', 'run:' || ${runId}::text
        )
        SELECT w.kind, w.key,
          (SELECT jsonb_build_object('entity',e.kind,'id',e.shortcode) FROM "RecordKey" k
           JOIN "Entity" e ON e.id=k."entityId" AND e.kind=k.entity
           WHERE k."scopeKind"=w.kind AND k."scopeKey"=w.key AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
             AND ${notDeleted(publicEntity)} AND e."mergedIntoId" IS NULL ORDER BY e.shortcode LIMIT 1) AS record,
          coalesce(d.attempts,0) AS attempts, ${isoText(sql`d."availableAt"`)} AS "nextAt",
          s."durationMs", ${isoText(sql`s."reconciledAt"`)} AS "reconciledAt", coalesce(d."lastError", s.error) AS "lastError",
          CASE WHEN d."claimToken" IS NOT NULL AND d."claimDeadline" > now() THEN ${STAGE.working}
            ELSE coalesce(s.stage, ${STAGE.waiting}) END AS stage,
          s."firstGap", coalesce(cost.total, 0)::float8 AS "costMicros"
        FROM wanted w LEFT JOIN "ScopeState" s ON s."scopeKind" = w.kind AND s."scopeKey" = w.key
        LEFT JOIN "ScopeDirty" d ON d."scopeKind" = w.kind AND d."scopeKey" = w.key
        LEFT JOIN LATERAL (
          SELECT sum(r."costMicros") AS total FROM "Answer" r
          WHERE r."inputHash" IN (SELECT i->>'inputHash' FROM jsonb_array_elements(s.inputs) i)
        ) cost ON true
        WHERE s."scopeKind" IS NOT NULL OR d."scopeKind" IS NOT NULL ORDER BY w.kind, w.key`),
        q.execute<{
          inputHash: string;
          attempts: number;
          sentAt: string | null;
          answeredAt: string | null;
          lastError: string | null;
          feature: string;
          state: string;
          stage: string;
          waitCause: string | null;
          availableAt: string;
          costMicros: number;
        }>(sql`
        WITH wanted AS (
          SELECT "askId" AS id FROM "AskScope" WHERE "runId" = ${runId}::uuid
          UNION SELECT "askId" FROM "Answer" WHERE "runId" = ${runId}::uuid AND "askId" IS NOT NULL
        )
        SELECT a."inputHash", a.feature, a.attempts,
          (SELECT jsonb_build_object('entity',e.kind,'id',e.shortcode) FROM "AskScope" waiter
           JOIN "RecordKey" k ON k."scopeKind"=waiter."scopeKind" AND k."scopeKey"=waiter."scopeKey"
           JOIN "Entity" e ON e.id=k."entityId" AND e.kind=k.entity
           WHERE waiter."askId"=a.id AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
             AND ${notDeleted(publicEntity)} AND e."mergedIntoId" IS NULL ORDER BY e.shortcode LIMIT 1) AS record, ${isoText(sql`a."sentAt"`)} AS "sentAt", ${isoText(sql`a."answeredAt"`)} AS "answeredAt", a."lastError", CASE WHEN a."cancelledAt" IS NOT NULL THEN ${"abandoned"} ELSE a.state END AS state,
          CASE WHEN a."cancelledAt" IS NOT NULL THEN ${STAGE.ended}
            WHEN a.state = ${ASK.answered} THEN ${STAGE.done}
            WHEN ${askRejectedSql(sql`a`)} THEN ${STAGE.ended}
            WHEN a.state = ${ASK.unknown} OR a.attempts >= a."maxAttempts" THEN ${STAGE.stuck}
            WHEN a."claimToken" IS NOT NULL AND a."claimDeadline" > now() THEN ${STAGE.working}
            ELSE ${STAGE.waiting} END AS stage, a."waitCause", ${isoText(sql`a."availableAt"`)} AS "availableAt",
          coalesce(r."costMicros", 0)::float8 AS "costMicros"
        FROM wanted w JOIN "Ask" a ON a.id = w.id LEFT JOIN "Answer" r ON r."inputHash" = a."inputHash"
        ORDER BY a."createdAt", a.id`),
        loadRunPasses(q, runId),
      ]);
      return runWork.parse({
        scopes: scopes.rows.map((scope) => ({
          ...scope,
          lastError: machineryErrorText(scope.lastError),
          label: scope.firstGap ?? "Record reconciliation",
        })),
        asks: asks.rows.map((ask) => ({
          ...ask,
          lastError: machineryErrorText(ask.lastError),
          label: registry.asks.get(ask.feature)?.label ?? "Answer",
        })),
        passes,
        totalCostMicros: asks.rows.reduce(
          (sum, row) => sum + row.costMicros,
          0,
        ),
      });
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
