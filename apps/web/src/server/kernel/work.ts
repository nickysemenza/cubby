import { entitySchema } from "@cubby/schemas/entity";
/** Batched reads for Needs you and the work carrying a Run. */
import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import {
  passWork,
  type PassWork,
  type ScopeInputRef,
} from "@cubby/schemas/kernel/machinery";
import {
  GROUP_ANSWER_FIELD,
  gapWorkClass,
  kernelGap,
  kernelStage,
} from "@cubby/schemas/kernel/stage";
import {
  needsYouPage,
  runWork,
  type NeedsYouPage,
  type RunWork,
} from "@cubby/schemas/kernel/work";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { RESEARCH_EVIDENCE_ACTOR } from "@cubby/schemas/work-queue-policy";
import {
  and,
  getTableColumns,
  inArray,
  isNull,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";

import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { financialClaimGroupVisible } from "~/server/domains/financial-transaction/repo/work-facts";
import { preparedImportScopeSql } from "~/server/domains/run/repo/run-execution";
import { catalogResearchWaits } from "~/server/generic/data-quality/repo/sql";
import { askRejectedSql } from "~/server/kernel/ask-rejection";
import { isoText } from "~/server/kernel/sql-time";
import { clusterKeySql } from "~/server/kernel/work-item-projection";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";

import { memberAskRetryGaps } from "./ask-retry-publication";
import { MAX_SCOPE_ATTEMPTS } from "./claim";
import type { ColumnValues, Key, ReadIndex, Reconciler } from "./define";
import { scopesReadingSql } from "./dependents";
import { machineryErrorText } from "./error-presentation";
import { indexKey } from "./keys";
import type { KernelRegistry } from "./registry";
import { ASK, STAGE } from "./vocab";

const publicEntity = alias(entityIdentity, "e");

type Q = Pick<RepositoryQueryClient, "execute">;

type WorkItem = NeedsYouPage["items"][number];
type WorkAction = WorkItem["actions"][number];
export type NeedsYouSupplement = { cohort?: string } & Pick<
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

export async function loadRunPasses(_q: Q, runId: string): Promise<PassWork[]> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return [];
  let summary: ActiveRunSummary | null = null;
  try {
    summary = await retryDoCall(() => stub.getRun(runId), {
      maxAttempts: 2,
    });
  } catch {
    return [];
  }
  if (!summary) return [];
  const stage =
    summary.status === "completed"
      ? kernelStage.enum.done
      : summary.status === "cancelled" || summary.status === "cancelling"
        ? kernelStage.enum.ended
        : summary.status === "failed"
          ? kernelStage.enum.stuck
          : summary.status === "running"
            ? kernelStage.enum.working
            : kernelStage.enum.waiting;
  return [
    passWork.parse({
      name: summary.purpose,
      key: summary.runId,
      stage,
      availableAt: summary.retryAt,
      waitCause: summary.waitingCause,
      attempts: 0,
      maxAttempts: 1,
      lastError:
        summary.status === "failed"
          ? machineryErrorText(summary.waitingDetail)
          : null,
      doneAt: summary.status === "completed" ? summary.finishedAt : null,
      cancelledAt: summary.status === "cancelled" ? summary.finishedAt : null,
      updatedAt: summary.updatedAt,
      durationMs: null,
      costMicros: 0,
    }),
  ];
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

type ScopeGapRecordOptions = {
  workClass?: z.output<typeof gapWorkClass>;
  excludeDirty?: boolean;
  excludePublishedQuality?: boolean;
  selectedCause?: {
    reconciler?: string;
    gapKind?: string;
    workClass?: string;
  };
  retryMemberPartyId?: string | null;
  entities?: readonly string[];
  record?: { entity: string; shortcode: string };
  memberPartyId?: string | null;
};

function preparedImportBranchSql(
  options: ScopeGapRecordOptions,
  viewerPartyId: string | null,
  keysOnly = false,
): SQL {
  const eligible =
    (!options.selectedCause?.reconciler ||
      options.selectedCause.reconciler === PREPARED_IMPORT_SCOPE) &&
    viewerPartyId !== null &&
    (!options.entities || options.entities.includes(entitySchema.enum.run)) &&
    (!options.record || options.record.entity === entitySchema.enum.run);
  if (!eligible) return sql``;
  const columns = keysOnly
    ? sql`
      e.kind AS entity,
      e.shortcode,
      ${clusterKeySql(sql`e.kind`, sql`s."scopeKind"`, sql`stored.gap`)} AS cluster
    `
    : sql`
      e.kind AS entity,
      e.shortcode,
      e.id,
      s."scopeKind",
      s."scopeKey",
      NULL::int AS "gapIndex",
      coalesce(stored.gap->>'since', ${isoText(sql`e."createdAt"`)}) AS since,
      CASE WHEN s.stage IN (${STAGE.ended}, ${STAGE.stuck}, ${STAGE.working})
        THEN ${severity}
        ELSE CASE WHEN stored.gap->>'workClass' = ${gapWorkClass.enum.member_hold} THEN 3 ELSE 4 END
      END AS severity,
      ${clusterKeySql(sql`e.kind`, sql`s."scopeKind"`, sql`stored.gap`)} AS cluster,
      stored.gap->>${"input"} AS "firstGap",
      stored.gap->>'kind' AS "gapKind",
      stored.gap->>'workClass' AS "workClass",
      stored.gap->>'holdKind' AS "holdKind",
      stored.gap AS gap
    `;
  return sql`
    UNION ALL
    SELECT
      ${columns}
    FROM (${preparedImportScopeSql()}) s
    CROSS JOIN LATERAL jsonb_array_elements(s.gaps) stored(gap)
    JOIN "Entity" e ON e.id = s."scopeKey"::uuid AND e.kind = ${entitySchema.enum.run}
      AND ${notDeleted(publicEntity)} AND e."mergedIntoId" IS NULL AND e.shortcode IS NOT NULL
    JOIN "Run" r ON r.id = e.id AND ${notDeleted("r")}
      AND r."ledgerPartyId" = ${viewerPartyId}::uuid
      AND r."retiredAt" IS NULL AND r.status = ${"running"} AND r.purpose = ${"file_import"}
    JOIN "LedgerParty" member ON member.id = r."ledgerPartyId"
      AND member."userId" = r."actorUserId" AND ${notDeleted("member")}
    WHERE ${
      options.workClass
        ? sql`stored.gap->>'workClass' = ${options.workClass}`
        : sql`stored.gap->>'workClass' <> ${gapWorkClass.enum.member_hold}`
    }
      ${
        options.workClass === "member_hold"
          ? sql`AND stored.gap->>'actor' = 'you' AND stored.gap->>'holdKind' IS NOT NULL
            AND (jsonb_array_length(coalesce(stored.gap->'actions', '[]'::jsonb)) > 0
              OR stored.gap->>'holdKind' = ${"identity_ambiguity"})`
          : sql``
      }
      ${options.selectedCause?.gapKind ? sql`AND stored.gap->>'kind' = ${options.selectedCause.gapKind}` : sql``}
      ${options.selectedCause?.workClass ? sql`AND stored.gap->>'workClass' = ${options.selectedCause.workClass}` : sql``}
      ${
        options.excludeDirty
          ? sql`AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")`
          : sql``
      }
      ${options.record ? sql`AND e.shortcode = ${options.record.shortcode}` : sql``}
  `;
}

function catalogWaitsBranchSql(options: ScopeGapRecordOptions): SQL {
  const eligible =
    includeCatalogWaits(options) &&
    (!options.entities ||
      options.entities.some((e) => e === "product" || e === "vendor")) &&
    (!options.record ||
      options.record.entity === "product" ||
      options.record.entity === "vendor");
  if (!eligible) return sql``;
  return sql`
    UNION ALL
    SELECT
      e.kind AS entity,
      e.shortcode,
      e.id,
      'quality'::text AS "scopeKind",
      live."scopeKey",
      NULL::int AS "gapIndex",
      coalesce(${isoText(sql`live.at`)}, ${isoText(sql`e."createdAt"`)}) AS since,
      4 AS severity,
      ${clusterKeySql(sql`e.kind`, sql`'quality'::text`, sql`detail.gap`)} AS cluster,
      live.reason AS "firstGap",
      ${"evidence"}::text AS "gapKind",
      ${"evidence_wait"}::text AS "workClass",
      NULL::text AS "holdKind",
      detail.gap
    FROM (${catalogResearchWaits()}) live
    CROSS JOIN LATERAL (
      SELECT jsonb_build_object(
        'kind', ${"evidence"}::text,
        'workClass', ${"evidence_wait"}::text,
        'holdKind', NULL,
        'cause', ${"quality.catalog-research-wait"}::text,
        'roster', ${"stable"}::text,
        'input', live.reason,
        'actor', ${RESEARCH_EVIDENCE_ACTOR}::text,
        'actions', '[]'::jsonb
      ) AS gap
    ) detail
    JOIN "Entity" e
      ON e.kind = split_part(live."scopeKey", ':', 1)
      AND e.id = CASE WHEN pg_input_is_valid(split_part(live."scopeKey", ':', 2), ${"uuid"})
                      THEN split_part(live."scopeKey", ':', 2)::uuid END
      AND ${notDeleted(publicEntity)} AND e."mergedIntoId" IS NULL AND e.shortcode IS NOT NULL
    WHERE ${
      options.excludeDirty
        ? sql`NOT EXISTS (SELECT 1 FROM "ScopeDirty" d WHERE d."scopeKind" = 'quality' AND d."scopeKey" = live."scopeKey")`
        : sql`true`
    }
      ${options.entities ? sql`AND e.kind = ANY(${textArrayParam(options.entities)})` : sql``}
      ${options.record ? sql`AND e.kind = ${options.record.entity} AND e.shortcode = ${options.record.shortcode}` : sql``}
  `;
}

function isolatedFailuresBranchSql(
  registry: KernelRegistry,
  options: ScopeGapRecordOptions,
  viewerPartyId: string | null,
): SQL {
  const eligible =
    !options.excludeDirty &&
    (!options.workClass || options.workClass === "agent_work") &&
    (!options.selectedCause?.workClass ||
      options.selectedCause.workClass === "agent_work") &&
    (!options.selectedCause?.gapKind ||
      options.selectedCause.gapKind === "decision");
  if (!eligible) return sql``;
  return sql`
    UNION ALL
    SELECT subject.entity, subject.shortcode, subject.id, m."scopeKind", m."scopeKey",
      NULL::int AS "gapIndex",
      coalesce(m.since, ${isoText(sql`subject."createdAt"`)}) AS since,
      1 AS severity,
      ${clusterKeySql(sql`subject.entity`, sql`m."scopeKind"`, sql`m.gap`)} AS cluster,
      m.gap->>${"input"} AS "firstGap",
      ${kernelGap.shape.kind.enum.decision}::text AS "gapKind",
      ${gapWorkClass.enum.agent_work}::text AS "workClass",
      NULL::text AS "holdKind",
      m.gap
    FROM (
      SELECT d."scopeKind", d."scopeKey",
        jsonb_build_object(
          'kind', ${kernelGap.shape.kind.enum.decision}::text,
          'workClass', ${gapWorkClass.enum.agent_work}::text,
          'holdKind', NULL,
          'cause', ${"kernel.isolated-failure"}::text,
          'roster', ${"stable"}::text,
          'input', 'Investigate the isolated reconciliation failure',
          'actions', '[]'::jsonb
        ) AS gap,
        ${isoText(sql`d."updatedAt"`)} AS since
      FROM "ScopeDirty" d JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
      WHERE d.attempts > ${MAX_SCOPE_ATTEMPTS} AND s."errorClass" = 'isolated' AND s."mergedIntoKey" IS NULL
        AND (NOT starts_with(d."scopeKey", 'work:')
          OR (d."scopeKind" = 'bankEvent' AND starts_with(d."scopeKey", 'work:payment-notice:')))
        ${options.selectedCause?.reconciler ? sql`AND d."scopeKind" = ${options.selectedCause.reconciler}` : sql``}
    ) m
    JOIN LATERAL (
      SELECT e.id, e.kind AS entity, e.shortcode, e."createdAt"
      FROM (
        SELECT k."entityId" AS id, k.entity AS kind
        FROM "RecordKey" k
        WHERE k."scopeKind" = m."scopeKind" AND k."scopeKey" = m."scopeKey"
          AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
        UNION ALL
        SELECT CASE WHEN pg_input_is_valid(split_part(m."scopeKey", ':', 2), ${"uuid"})
                    THEN split_part(m."scopeKey", ':', 2)::uuid END,
          split_part(m."scopeKey", ':', 1)
        WHERE m."scopeKind" IN ('fields', 'quality')
          AND pg_input_is_valid(split_part(m."scopeKey", ':', 2), ${"uuid"})
          AND m."scopeKey" = split_part(m."scopeKey", ':', 1) || ':' || split_part(m."scopeKey", ':', 2)
        UNION ALL
        SELECT CASE WHEN pg_input_is_valid(m."scopeKey", ${"uuid"}) THEN m."scopeKey"::uuid END,
          consumer.entity
        FROM (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(machineryConsumers(registry))}::jsonb) c(entity text, kind text)
        ) consumer
        WHERE consumer.kind = m."scopeKind" AND pg_input_is_valid(m."scopeKey", ${"uuid"})
        UNION ALL
        SELECT CASE WHEN pg_input_is_valid(split_part(m."scopeKey", ':', 3), ${"uuid"})
                    THEN split_part(m."scopeKey", ':', 3)::uuid END,
          ${entitySchema.enum.email}
        WHERE m."scopeKind" = 'bankEvent' AND starts_with(m."scopeKey", 'work:payment-notice:')
      ) ref
      JOIN "Entity" e ON e.id = ref.id AND e.kind = ref.kind
        AND ${notDeleted(publicEntity)} AND e."mergedIntoId" IS NULL AND e.shortcode IS NOT NULL
      ORDER BY (e.kind = 'sourceTransactionRecord'), e.kind, e.shortcode
      LIMIT 1
    ) subject ON true
    WHERE (
      subject.entity <> ${entitySchema.enum.email}
      OR EXISTS (
        SELECT 1 FROM "Email" source WHERE source.id = subject.id AND ${notDeleted("source")}
          ${options.memberPartyId === undefined ? sql`` : sql`AND source."ledgerPartyId" = ${options.memberPartyId}::uuid`}
          AND (m."scopeKind" <> 'bankEvent'
            OR NOT starts_with(m."scopeKey", 'work:payment-notice:')
            OR source."ledgerPartyId" = ${viewerPartyId}::uuid)
      )
    )
    ${options.entities ? sql`AND subject.entity = ANY(${textArrayParam(options.entities)})` : sql``}
    ${options.record ? sql`AND subject.entity = ${options.record.entity} AND subject.shortcode = ${options.record.shortcode}` : sql``}
  `;
}

function askRetryBranchSql(
  options: ScopeGapRecordOptions,
  mode: "full" | "deferred" | "keys" = "full",
): SQL {
  if (options.retryMemberPartyId === undefined) return sql``;
  const columns =
    mode === "keys"
      ? sql`
        candidate.entity, candidate.shortcode,
        ${clusterKeySql(sql`candidate.entity`, sql`candidate.gap->>'feature'`, sql`candidate.gap`)} AS cluster
      `
      : mode === "deferred"
        ? sql`
        candidate.entity, candidate.shortcode, candidate.id, candidate.gap->>'feature', NULL::text,
        NULL::int, candidate.gap->>'since',
        CASE WHEN candidate.gap->>'workClass' = ${gapWorkClass.enum.member_hold} THEN 3 ELSE 4 END,
        ${clusterKeySql(sql`candidate.entity`, sql`candidate.gap->>'feature'`, sql`candidate.gap`)},
        candidate.gap->>'input',
        candidate.gap->>'kind',
        candidate.gap->>'workClass',
        candidate.gap->>'holdKind',
        candidate.gap
      `
        : sql`
        candidate.entity, candidate.shortcode, candidate.id, candidate.gap->>'feature', NULL::text, candidate.gap->>'since',
        CASE WHEN candidate.gap->>'workClass' = ${gapWorkClass.enum.member_hold} THEN 3 ELSE 4 END,
        ${clusterKeySql(sql`candidate.entity`, sql`candidate.gap->>'feature'`, sql`candidate.gap`)},
        candidate.gap->>'input', candidate.gap
      `;
  return sql`
    UNION ALL
    SELECT ${columns}
    FROM (${memberAskRetryGaps(options.retryMemberPartyId)}) candidate
    WHERE ${options.workClass ? sql`candidate.gap->>'workClass' = ${options.workClass}` : sql`candidate.gap->>'workClass' <> ${gapWorkClass.enum.member_hold}`}
      ${options.selectedCause?.reconciler ? sql`AND candidate.gap->>'feature' = ${options.selectedCause.reconciler}` : sql``}
      ${options.selectedCause?.gapKind ? sql`AND candidate.gap->>'kind' = ${options.selectedCause.gapKind}` : sql``}
      ${options.selectedCause?.workClass ? sql`AND candidate.gap->>'workClass' = ${options.selectedCause.workClass}` : sql``}
      ${options.entities ? sql`AND candidate.entity = ANY(${textArrayParam(options.entities)})` : sql``}
  `;
}

function workItemWhereSql(
  options: ScopeGapRecordOptions,
  viewerPartyId: string | null,
): SQL {
  return sql`
    ${
      options.workClass
        ? sql`w."workClass" = ${options.workClass}`
        : sql`w."workClass" <> ${gapWorkClass.enum.member_hold}`
    }
      ${
        options.workClass === "member_hold"
          ? sql`AND w.actor = 'you' AND w."holdKind" IS NOT NULL AND w."hasActions"`
          : sql`AND NOT w."isWorkKey"`
      }
      ${options.selectedCause?.reconciler ? sql`AND w."scopeKind" = ${options.selectedCause.reconciler}` : sql``}
      ${options.selectedCause?.gapKind ? sql`AND w."gapKind" = ${options.selectedCause.gapKind}` : sql``}
      ${options.selectedCause?.workClass ? sql`AND w."workClass" = ${options.selectedCause.workClass}` : sql``}
      ${options.excludePublishedQuality ? sql`AND NOT w."isPublishedQuality"` : sql``}
      ${
        options.memberPartyId === undefined
          ? sql``
          : sql`AND ${financialClaimGroupVisible(sql`w.gap`, sql`${options.memberPartyId}::uuid`)}
            AND (w.entity <> ${entitySchema.enum.email} OR w."memberPartyId" = ${options.memberPartyId}::uuid)`
      }
      AND (NOT w."memberScoped" OR w."memberPartyId" = ${viewerPartyId}::uuid)
      AND (
        w.entity <> ${entitySchema.enum.email}
        OR w."scopeKind" <> 'emailState'
        OR (w.gap->>'cohort' IS DISTINCT FROM 'email:import-gap' AND w."workClass" <> ${gapWorkClass.enum.member_hold})
        OR EXISTS (
          SELECT 1 FROM "Email" source
          WHERE source.id = w."entityId" AND ${notDeleted("source")}
            AND source.status = ${sqlEnumConstant(emailStatus, "unsettled")}
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM "ScopeDirty" d
        WHERE d."scopeKind" = w."scopeKind" AND d."scopeKey" = w."scopeKey"
          AND (${!!options.excludeDirty} OR w."isGroupAnswer")
      )
      ${options.entities ? sql`AND w.entity = ANY(${textArrayParam(options.entities)})` : sql``}
      ${options.record ? sql`AND w.entity = ${options.record.entity} AND w.shortcode = ${options.record.shortcode}` : sql``}
  `;
}

/**
 * Narrow `DISTINCT ON` over WorkItem PK + sort keys so the wide `w.gap` JSONB
 * never enters the deduplication sort buffer. Callers hydrate `WorkItem` rows
 * by PK `("scopeKind", "scopeKey", "gapIndex")` after deduplication/paging.
 */
function narrowScopeRecordsCteSql(
  registry: KernelRegistry,
  options: ScopeGapRecordOptions,
  includeWorkItemFirstGap: boolean,
): SQL {
  const viewerPartyId =
    options.memberPartyId ?? options.retryMemberPartyId ?? null;
  return sql`
    WITH scope_records AS (
      SELECT DISTINCT ON (entity, shortcode, cluster)
        entity, shortcode, id, "scopeKind", "scopeKey", "gapIndex",
        since, severity, cluster, "firstGap", "gapKind", "workClass", "holdKind", gap
      FROM (
        SELECT
          w.entity,
          w.shortcode,
          w."entityId" AS id,
          w."scopeKind",
          w."scopeKey",
          w."gapIndex",
          w.since,
          w.severity,
          w.cluster,
          ${includeWorkItemFirstGap ? sql`w."firstGap"` : sql`NULL::text AS "firstGap"`},
          w."gapKind",
          w."workClass",
          w."holdKind",
          NULL::jsonb AS gap
        FROM "WorkItem" w
        WHERE ${workItemWhereSql(options, viewerPartyId)}
        ${preparedImportBranchSql(options, viewerPartyId)}
        ${catalogWaitsBranchSql(options)}
        ${isolatedFailuresBranchSql(registry, options, viewerPartyId)}
      ) ranked
      ORDER BY entity, shortcode, cluster, since, "scopeKind", "scopeKey", "gapIndex" NULLS LAST
    )
  `;
}

export function scopeGapRecordsSql(
  registry: KernelRegistry,
  options: ScopeGapRecordOptions = {},
): SQL {
  return sql`
    ${narrowScopeRecordsCteSql(registry, options, false)}
    SELECT
      sr.entity,
      sr.shortcode,
      sr.id,
      sr."scopeKind",
      sr."scopeKey",
      sr.since,
      sr.severity,
      sr.cluster,
      coalesce(wi."firstGap", sr."firstGap") AS "firstGap",
      coalesce(wi.gap, sr.gap) AS gap
    FROM scope_records sr
    LEFT JOIN "WorkItem" wi
      ON sr."gapIndex" IS NOT NULL
      AND wi."scopeKind" = sr."scopeKind"
      AND wi."scopeKey" = sr."scopeKey"
      AND wi."gapIndex" = sr."gapIndex"
    ${askRetryBranchSql(options, "full")}
`;
}

/** Fast Needs-you total count for the sidebar / `workQueue.status` badge. */
export async function countNeedsYou(
  db: Database,
  _registry: KernelRegistry,
  options: Pick<
    NeedsYouOptions,
    "additional" | "entities" | "memberPartyId"
  > = {},
): Promise<number> {
  const additional = (options.additional ?? []).filter(
    (row) =>
      row.workClass === "member_hold" &&
      (!options.entities || options.entities.includes(row.entity)),
  );
  const queryOptions: ScopeGapRecordOptions = {
    workClass: "member_hold",
    entities: options.entities,
    memberPartyId: options.memberPartyId,
    retryMemberPartyId: options.memberPartyId,
  };
  const viewerPartyId = options.memberPartyId ?? null;
  const {
    rows: [row],
  } = await repositoryQueries(db).execute<{ count: number }>(sql`
    WITH candidates AS (
      SELECT w.entity, w.shortcode, w.cluster
      FROM "WorkItem" w
      WHERE ${workItemWhereSql(queryOptions, viewerPartyId)}
      ${preparedImportBranchSql(queryOptions, viewerPartyId, true)}
      ${askRetryBranchSql(queryOptions, "keys")}
      ${
        additional.length
          ? sql`
      UNION ALL
      SELECT extra.item->>'entity', extra.item->>${"shortcode"},
        ${clusterKeySql(sql`extra.item->>'entity'`, sql`extra.item->>'reconciler'`, sql`detail.gap`)}
      FROM jsonb_array_elements(${JSON.stringify(additional)}::jsonb) extra(item)
      CROSS JOIN LATERAL (SELECT jsonb_build_object(
        'input', extra.item->>'firstGap', 'kind', extra.item->>'gapKind',
        'cohort', extra.item->>'cohort',
        'workClass', extra.item->>'workClass', 'holdKind', extra.item->>'holdKind',
        'actions', coalesce(extra.item->'actions', '[]'::jsonb)
      ) AS gap) detail
      `
          : sql``
      }
    )
    SELECT count(*)::int AS count FROM (
      SELECT DISTINCT entity, shortcode, cluster FROM candidates
    ) deduped
  `);
  return row?.count ?? 0;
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
  const eligibleOptions: ScopeGapRecordOptions = {
    workClass,
    ...options,
    retryMemberPartyId: options.memberPartyId,
    excludeDirty: !!options.cluster,
  };
  const result = await repositoryQueries(db).execute<{
    items: unknown;
    count: number;
    clusterCount: number;
  }>(sql`
    WITH eligible AS MATERIALIZED (
      ${narrowScopeRecordsCteSql(registry, eligibleOptions, !!options.summary)}
      SELECT * FROM scope_records
      ${askRetryBranchSql(eligibleOptions, "deferred")}
    ), candidates AS (
      SELECT *, 0::bigint AS ordinal FROM eligible
      UNION ALL
      SELECT extra.item->>'entity', extra.item->>${"shortcode"}, NULL::uuid,
        extra.item->>'reconciler', NULL::text, NULL::int, extra.item->>'since',
        ${actor === "you" ? 3 : 4},
        ${clusterKeySql(sql`extra.item->>'entity'`, sql`extra.item->>'reconciler'`, sql`detail.gap`)},
        extra.item->>'firstGap',
        extra.item->>'gapKind',
        extra.item->>'workClass',
        extra.item->>'holdKind',
        detail.gap,
        extra.ordinal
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
        "gapKind", "workClass", "holdKind",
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
          'firstGap', coalesce(wi."firstGap", page."firstGap"),
          'actions', coalesce(wi.gap, page.gap)->'actions',
          'descendantCount', CASE WHEN coalesce(wi.gap, page.gap)->'actions' @>
            jsonb_build_array(jsonb_build_object('field', ${GROUP_ANSWER_FIELD}::text))
            THEN page.cluster_count END,
          'reconciler', page."scopeKind", 'gapKind', page."gapKind",
          'workClass', page."workClass", 'holdKind', page."holdKind",
          'cluster', jsonb_build_object('key', page.cluster, ${"count"}::text, page.cluster_count, 'sample', samples.sample)
        ) ORDER BY (page.ordinal > 0), page.since NULLS LAST, page.ordinal, page.entity, page.shortcode)
        FROM page
        LEFT JOIN "WorkItem" wi
          ON page."gapIndex" IS NOT NULL
          AND wi."scopeKind" = page."scopeKind"
          AND wi."scopeKey" = page."scopeKey"
          AND wi."gapIndex" = page."gapIndex"
        LEFT JOIN sibling_severity ON sibling_severity.id = page.id
        LEFT JOIN samples ON samples.cluster = page.cluster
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
          SELECT b."scopeKind" AS kind, b."scopeKey" AS key
          FROM facts f JOIN "EvidenceBinding" b ON (b."factKind", b."factId") = (f.kind, f.id)
          UNION SELECT s."scopeKind", s."scopeKey" FROM facts f JOIN "ScopeState" s
            ON s.inputs @> jsonb_build_array(jsonb_build_object(
              'kind', ${"evidence" satisfies ScopeInputRef["kind"]}::text,
              'fact', jsonb_build_object('kind', f.kind, 'id', f.id)))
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

/** Unique key-dependent groups resolved per statement. */
const DEPENDENT_COUNT_PAGE = 10;

function classifyIndexReconcilers(
  reconcilers: Iterable<Reconciler>,
  index: ReadIndex,
  allIndexKeys: readonly Key[],
): { broadcast: Reconciler[]; keyDependent: Reconciler[] } {
  const family = `index:${index.name}:`;
  const broadcast: Reconciler[] = [];
  const keyDependent: Reconciler[] = [];
  for (const reconciler of reconcilers) {
    const hasCustomRule = (reconciler.dependents?.rules ?? []).some(
      (rule) =>
        rule.family === family ||
        (rule.alsoFamilies?.includes(family) ?? false),
    );
    const hasDiscover = reconciler.discover?.(allIndexKeys) != null;
    if (hasCustomRule || hasDiscover) {
      keyDependent.push(reconciler);
      continue;
    }
    const usesBroadcastIndex = reconciler.reads.some(
      (source) =>
        source.type === "table" &&
        (source.indexes ?? []).some(
          (declared) =>
            declared.name === index.name &&
            (declared.sharedLookup || Boolean(declared.routesUntilAccepted)),
        ),
    );
    if (usesBroadcastIndex) broadcast.push(reconciler);
  }
  return { broadcast, keyDependent };
}

/**
 * How many scopes read each indexed key, per record holding it: each record
 * of the `indexes` tables, with the scopes its memberships reach resolved
 * from current rows, largest dependents first.
 */
export async function readDependentScopeCounts(
  db: Database,
  registry: KernelRegistry,
  input: { indexes: readonly ReadIndex[]; limit: number },
): Promise<{ shortcode: string; label: string; affectedCount: number }[]> {
  const q = repositoryQueries(db);
  const counts: { shortcode: string; label: string; affectedCount: number }[] =
    [];

  for (const index of input.indexes) {
    const rows: ColumnValues[] = await q.select().from(index.table);
    const keyedRows: { id: string; keys: Key[] }[] = [];
    for (const row of rows) {
      const keys = index
        .values(row)
        .map((value) => indexKey(index.name, value));
      if (keys.length) keyedRows.push({ id: String(row.id), keys });
    }
    if (!keyedRows.length) continue;

    const entities = await q
      .select({ id: entityIdentity.id, shortcode: entityIdentity.shortcode })
      .from(entityIdentity)
      .where(
        and(
          inArray(
            entityIdentity.id,
            keyedRows.map((row) => row.id),
          ),
          isNull(entityIdentity.deletedAt),
        ),
      );
    const shortcodes = new Map(
      entities.flatMap(({ id, shortcode }) =>
        shortcode ? [[id, shortcode] as const] : [],
      ),
    );
    const indexEntries: {
      shortcode: string;
      label: string;
      keys: Key[];
      signature: string;
    }[] = [];
    for (const row of keyedRows) {
      const shortcode = shortcodes.get(row.id);
      if (!shortcode) continue;
      const uniqueKeys = [...new Set(row.keys)].sort();
      indexEntries.push({
        shortcode,
        label: index.name,
        keys: uniqueKeys,
        signature: uniqueKeys.join("\0"),
      });
    }
    if (!indexEntries.length) continue;

    const allIndexKeys = [
      ...new Set(indexEntries.flatMap((entry) => entry.keys)),
    ];
    const { broadcast, keyDependent } = classifyIndexReconcilers(
      registry.reconcilers.values(),
      index,
      allIndexKeys,
    );

    // Key-independent broadcast rules (sharedLookup / routesUntilAccepted) return
    // the exact same scope set for every record of this index — resolve them
    // once instead of repeating `ScopeDirty UNION ScopeState` per record.
    let broadcastCount = 0;
    if (broadcast.length) {
      const { rows: broadcastRows } = await q.execute<{
        affectedCount: number;
      }>(
        sql`SELECT count(DISTINCT (kind, key))::int AS "affectedCount"
          FROM (${scopesReadingSql(broadcast, indexEntries[0]!.keys)}) reader
          WHERE key IS NOT NULL`,
      );
      broadcastCount = broadcastRows[0]?.affectedCount ?? 0;
    }

    if (!keyDependent.length) {
      if (broadcastCount > 0) {
        for (const { shortcode, label } of indexEntries) {
          counts.push({ shortcode, label, affectedCount: broadcastCount });
        }
      }
      continue;
    }

    // Deduplicate entries that share an identical key set before querying
    // key-dependent reconcilers in small bounded batches.
    const uniqueGroups = [
      ...new Map(
        indexEntries.map((entry) => [entry.signature, entry.keys]),
      ).entries(),
    ].map(([signature, keys]) => ({ signature, keys }));
    const groupCounts = new Map<string, number>();

    for (
      let start = 0;
      start < uniqueGroups.length;
      start += DEPENDENT_COUNT_PAGE
    ) {
      const page = uniqueGroups.slice(start, start + DEPENDENT_COUNT_PAGE);
      const { rows: pageRows } = await q.execute<{
        entry: number;
        affectedCount: number;
      }>(
        sql`SELECT entry, count(DISTINCT (kind, key))::int AS "affectedCount" FROM (${sql.join(
          page.map(
            (group, offset) =>
              sql`SELECT ${offset}::int AS entry, reader.kind, reader.key FROM (${scopesReadingSql(keyDependent, group.keys)}) reader`,
          ),
          sql` UNION ALL `,
        )}) readers WHERE key IS NOT NULL GROUP BY entry`,
      );
      for (const { entry, affectedCount } of pageRows) {
        const group = page[entry];
        if (group) groupCounts.set(group.signature, affectedCount);
      }
    }

    // Broadcast and key-dependent reconciler sets have disjoint `scopeKind`s,
    // so their distinct `(kind, key)` counts add without overlap.
    for (const entry of indexEntries) {
      const affectedCount =
        broadcastCount + (groupCounts.get(entry.signature) ?? 0);
      if (affectedCount > 0) {
        counts.push({
          shortcode: entry.shortcode,
          label: entry.label,
          affectedCount,
        });
      }
    }
  }

  return counts
    .sort(
      (a, b) =>
        b.affectedCount - a.affectedCount ||
        (a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0) ||
        (a.label < b.label ? -1 : a.label > b.label ? 1 : 0),
    )
    .slice(0, input.limit);
}
