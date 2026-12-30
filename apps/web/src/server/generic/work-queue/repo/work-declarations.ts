import {
  dataCheck,
  dataCheckMessage,
  dataChecksByEntity,
  type DataCheck,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import {
  problemActionId,
  problemActionsFor,
} from "@cubby/schemas/entity-definitions/problems/problem-actions";
import { problemQueryDeclarations } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { oneOrManyValues } from "@cubby/schemas/pagination";
import { PROBLEM_DECISION, type ProblemKey } from "@cubby/schemas/problems";
import {
  decisionExecutor,
  workQueueGapViews,
  type WorkAction,
  type WorkSourceActionId,
} from "@cubby/schemas/work-queue";
import { workQueueGapChecks } from "@cubby/schemas/work-queue-policy";
import { and, eq, getTableName, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias, type PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { qualitySnapshot } from "~/server/db/retained-tables";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { isWaitingQualityReason } from "~/server/generic/data-quality/repo/exception-reasons";
import {
  liveQualityGap,
  relatedGapCondition,
} from "~/server/generic/data-quality/repo/sql";
import { compileProblemFilters } from "~/server/generic/problems/repo/problem-filter-semantics";

import {
  admittedReasons,
  selectWorkCandidates,
  type WorkCandidateColumns,
  type WorkCandidates,
  type WorkScope,
  type WorkSource,
} from "./work-source";

type GapEntity = (typeof workQueueGapViews)[number]["entity"];
const gapView = (entity: GapEntity) => {
  const view = workQueueGapViews.find((view) => view.entity === entity);
  if (!view) throw new Error(`Work queue has no gap view for ${entity}`);
  return view;
};

/** `dynamic` sources route each row from its gaps (see `gapPublicationRead`). */
export const gapDeclaration = (
  entity: GapEntity,
  executor: "agent" | "external" | "dynamic" = "agent",
) => {
  const view = gapView(entity);
  const checks = workQueueGapChecks(view);
  return {
    id: `${view.family}:${entity}`,
    family: view.family,
    executor,
    entity,
    link: { kind: "record" as const },
    carriesGaps: true,
    inputLabel: `${entitySummary[entity].singular} quality checks`,
    assessmentChecks: checks,
    reasons: checks.map((check) => ({
      key: check,
      label: dataCheckMessage[check],
      check,
    })),
  };
};

/** A parked search stays incomplete but cannot be claimed again. */
export function waitingRecordChecks(scope: WorkScope) {
  const quality = scope.record?.quality;
  return new Set(
    quality?.exceptions
      .filter(
        (e) =>
          e.state === "active" &&
          isWaitingQualityReason(e.reason, e.check) &&
          quality.gaps.some((gap) => gap.check === e.check),
      )
      .map((e) => e.check),
  );
}

/** Narrow admission to requested checks, while retaining every row membership
 * for overlapping negative reason filters. Record reads use fresh verdicts. */
const gapFilters = (scope: WorkScope, entity: GapEntity) => {
  const view = gapView(entity);
  const saved = entitySummary[entity].list.savedViews.find(
    (saved) => saved.id === view.view,
  );
  if (!saved)
    throw new Error(`Work queue saved view ${entity}.${view.view} is missing`);
  const filters = compileProblemFilters(entity, saved.filters);
  const checks = new Set<string>(
    admittedReasons(scope, gapDeclaration(entity).reasons).map(
      (reason) => reason.key,
    ),
  );
  if (!checks.size) return null;
  if (scope.record?.quality && !scope.visiblePurchase) {
    const quality = scope.record.quality;
    const waiting = waitingRecordChecks(scope);
    return [...quality.gaps, ...quality.relatedGaps].some(
      (gap) => checks.has(gap.check) && !waiting.has(gap.check),
    )
      ? { ...filters, dataGap: undefined }
      : null;
  }
  return { ...filters, dataGap: [...checks] };
};

const gapColumns = (
  scope: WorkScope,
  entity: ScoredEntity,
  checks: readonly DataCheck[],
  ownGap: (check: DataCheck) => SQL,
  computed: ReadonlySet<DataCheck>,
  include?: (check: DataCheck) => SQL | undefined,
) => {
  const own = new Set<DataCheck>(dataChecksByEntity[entity].options);
  const waiting = waitingRecordChecks(scope);
  const verdict = (check: DataCheck): SQL => {
    if (scope.visiblePurchase && computed.has(check)) return ownGap(check);
    if (waiting.has(check)) return sql`false`;
    if (scope.record?.quality)
      return sql`${[...scope.record.quality.gaps, ...scope.record.quality.relatedGaps].some((gap) => gap.check === check)}`;
    return own.has(check) ? ownGap(check) : relatedGapCondition(entity, check);
  };
  // A routing condition must affect both admission and the reasons shown
  // on an otherwise actionable row, including live record reads.
  const failed = (check: DataCheck): SQL => {
    const condition = include?.(check);
    return condition
      ? sql`(${verdict(check)} AND ${condition})`
      : verdict(check);
  };
  const byMessage = new Map<string, SQL[]>();
  for (const check of [
    ...checks.filter((check) => own.has(check)),
    ...checks.filter((check) => !own.has(check)),
  ])
    byMessage.set(dataCheckMessage[check], [
      ...(byMessage.get(dataCheckMessage[check]) ?? []),
      failed(check),
    ]);
  return {
    failed,
    reason: sql`concat_ws(' ', ${sql.join(
      [...byMessage].map(
        ([message, conditions]) =>
          sql`CASE WHEN ${sql.join(conditions, sql` OR `)} THEN ${message}::text END`,
      ),
      sql`, `,
    )})`,
    reasonKeys: sql`array_remove(ARRAY[${sql.join(
      checks.map(
        (check) => sql`CASE WHEN ${failed(check)} THEN ${check}::text END`,
      ),
      sql`, `,
    )}]::text[], NULL)`,
  };
};

/** One publication supplies admission and complete reason membership. */
export const gapPublicationRead = ({
  scope,
  entity,
}: {
  scope: WorkScope;
  entity: GapEntity;
}) => {
  const filters = gapFilters(scope, entity);
  if (!filters) return null;
  const { dataGap, ...otherFilters } = filters;
  const admittedChecks = (oneOrManyValues(dataGap) ?? []).map((check) =>
    dataCheck.parse(check),
  );
  return {
    filters: otherFilters,
    ...qualityPublicationRead(
      scope,
      entity,
      workQueueGapChecks(gapView(entity)),
      admittedChecks,
    ),
  };
};

export function qualityPublicationRead(
  scope: WorkScope,
  entity: ScoredEntity,
  checks: readonly DataCheck[],
  admittedChecks: readonly DataCheck[] = checks,
  include?: (check: DataCheck) => SQL | undefined,
) {
  const publication = alias(qualitySnapshot, `work_${entity}_quality`);
  const table = storedEntryFor(entity).table;
  const useLiveRecord = scope.record && !scope.visiblePurchase;
  const computed = useLiveRecord
    ? []
    : checks.flatMap((check) => {
        const expression = liveQualityGap(
          entity,
          check,
          table,
          scope.visiblePurchase,
        );
        return expression ? [{ check, expression }] : [];
      });
  const computedChecks = new Set(computed.map(({ check }) => check));
  const live = computed.length
    ? sql`LATERAL (SELECT ${sql.join(
        computed.map(
          ({ check, expression }) =>
            sql`${expression} AS ${sql.identifier(check)}`,
        ),
        sql`, `,
      )} OFFSET 0) live_checks`
    : undefined;
  const ownGap = (check: DataCheck) =>
    computedChecks.has(check)
      ? sql`live_checks.${sql.identifier(check)}`
      : ((useLiveRecord
          ? liveQualityGap(entity, check, table, scope.visiblePurchase)
          : undefined) ??
        sql`coalesce(${publication.checks}->>${check} = ${entityQualityCheckState.enum.gap}, false)`);
  const { failed, ...columns } = gapColumns(
    scope,
    entity,
    checks,
    ownGap,
    computedChecks,
    include,
  );
  return {
    publication,
    live,
    publishedCandidate: scope.researchPublishedOnly
      ? sql`jsonb_path_exists(${publication.checks}, '$.* ? (@ == "gap")')`
      : undefined,
    match: and(
      eq(publication.entityId, table.id),
      eq(publication.kind, entity),
      eq(publication.rulesVersion, storedEntryFor(entity).rulesVersion),
    ),
    columns,
    /** Whether the row fails one check, for per-row executor routing. */
    failed,
    // Missing values cannot decide gap membership. Keep their routing and
    // possible reason text available for the queue's scoped completeness read.
    missingInputs:
      scope.record?.quality ||
      checks.every((check) =>
        useLiveRecord
          ? liveQualityGap(entity, check, table, scope.visiblePurchase)
          : computedChecks.has(check),
      )
        ? sql`false`
        : isNull(publication.checks),
    missingColumns: {
      reason: checks.map((check) => dataCheckMessage[check]).join(" "),
      reasonKeys: checks,
    },
    // Record detail has live evidence even while the publication is behind.
    admission: admittedChecks.length
      ? // oxlint-disable-next-line cubby/sql-parameter-shape -- admitted checks are declared work checks, not requested records.
        or(...admittedChecks.map(failed))
      : undefined,
  };
}

/** Share the publication join while allowing one record to meet both conditions. */
export const selectWorkGapCandidates = (
  db: Database,
  source: Pick<WorkSource, "id" | "family" | "executor">,
  {
    table,
    readGap,
    where,
    columns,
    ctes,
    reason,
  }: {
    table: PgTable;
    readGap: ReturnType<typeof qualityPublicationRead>;
    where: SQL | undefined;
    columns: Omit<WorkCandidateColumns, "reason" | "reasonKeys">;
    ctes?: WorkCandidates["ctes"];
    reason?: string | SQL;
  },
): WorkCandidates => {
  const {
    admission,
    columns: gaps,
    match,
    missingColumns,
    missingInputs,
    publication,
    live,
    publishedCandidate,
  } = readGap;
  const incomplete = sql<boolean>`gap_input.input_incomplete`;
  return {
    ctes,
    query: selectWorkCandidates(db, source, {
      ...columns,
      ...gaps,
      ...(reason && { reason }),
    })
      .from(table)
      .leftJoin(publication, match)
      .innerJoin(live ?? sql`(SELECT 1) AS live_checks`, sql`true`)
      .where(and(where, publishedCandidate, admission)),
    queryWithMissingInputs: selectWorkCandidates(
      db,
      source,
      {
        ...columns,
        reason: sql`CASE WHEN ${incomplete} THEN ${missingColumns.reason}::text ELSE ${reason ?? gaps.reason} END`,
        reasonKeys: sql`CASE WHEN ${incomplete} THEN ARRAY[${sql.join(
          missingColumns.reasonKeys.map((key) => sql`${key}`),
          sql`, `,
        )}]::text[] ELSE ${gaps.reasonKeys} END`,
      },
      incomplete,
    )
      .from(table)
      .leftJoin(publication, match)
      .innerJoin(live ?? sql`(SELECT 1) AS live_checks`, sql`true`)
      .innerJoin(
        sql`LATERAL (
          SELECT input_incomplete
          FROM (VALUES (false, (${admission ?? sql`true`})), (true, (${missingInputs})))
            gap_case(input_incomplete, eligible)
          WHERE eligible
        ) gap_input`,
        sql`true`,
      )
      .where(where),
  };
};

/**
 * Work admission drives from published `QualitySnapshot` gap rows through the
 * partial GIN index, so a quiet entity never scans every record.
 */
export const selectPublishedQualityWork = (
  db: Database,
  entity: "email",
  source: Pick<WorkSource, "id" | "family" | "executor">,
  table: PgTable,
  columns: Omit<WorkCandidateColumns, "reason" | "reasonKeys">,
  options: { reason?: string | SQL; eligible?: SQL } = {},
): WorkCandidates => {
  const name = sql.identifier(getTableName(table));
  const checks = workQueueGapChecks(gapView(entity));
  const version = storedEntryFor(entity).rulesVersion;
  const messages = JSON.stringify(
    Object.fromEntries(checks.map((check) => [check, dataCheckMessage[check]])),
  );
  const anyGap = sql.join(
    checks.map(
      (check) =>
        sql`q.checks @> ${JSON.stringify({ [check]: entityQualityCheckState.enum.gap })}::jsonb`,
    ),
    sql` OR `,
  );
  const projection = selectWorkCandidates(db, source, {
    ...columns,
    reason: options.reason ?? sql`published.reason`,
    reasonKeys: sql`published.keys`,
    executor:
      columns.executor ??
      (source.executor === "dynamic" ? "external" : source.executor),
  })
    .from(sql`"QualitySnapshot" q`)
    .innerJoin(
      sql`LATERAL (
      SELECT * FROM ${table} WHERE ${name}.id = q."entityId"
        AND ${notDeleted(getTableName(table))} OFFSET 0
    ) ${name}`,
      sql`true`,
    ).crossJoinLateral(sql`(
      SELECT string_agg(${messages}::jsonb ->> c.key, ' ' ORDER BY c.ord) AS reason,
        array_agg(c.key ORDER BY c.ord) AS keys
      FROM unnest(${textArrayParam(checks)}) WITH ORDINALITY c(key, ord)
      WHERE q.checks ->> c.key = ${entityQualityCheckState.enum.gap}
    ) published`).where(sql`q.kind = ${entity}
      AND q."rulesVersion"=${version}
      AND jsonb_path_exists(q.checks, '$.* ? (@ == "gap")')
      AND (${anyGap})
      AND (${options.eligible ?? sql`true`})
      AND published.keys IS NOT NULL`);
  const missingInputs = selectWorkCandidates(db, source, {
    ...columns,
    reason: checks.map((check) => dataCheckMessage[check]).join(" "),
    reasonKeys: checks,
    executor: source.executor === "dynamic" ? "external" : source.executor,
  })
    .from(table)
    .where(
      and(
        notDeleted(getTableName(table)),
        options.eligible,
        sql`NOT EXISTS (SELECT 1 FROM "QualitySnapshot" q WHERE q."entityId" = ${name}.id AND q.kind = ${entity} AND q."rulesVersion"=${version})`,
      ),
    );
  return { query: projection, missingInputs };
};

export const recordScope = (
  scope: WorkScope,
  shortcode: SQL,
): SQL | undefined =>
  scope.record ? sql`${shortcode}::text = ${scope.record.id}` : undefined;

export const workProblemActions = (
  key: Parameters<typeof problemActionsFor>[0],
): WorkAction[] =>
  problemActionsFor(key).map((action) => ({
    ...action,
    id: problemActionId(key, action.id),
  }));

/** Domain readers supply their published query; declaration metadata stays shared. */
export const entityProblemSources = (
  entity: ShortcodeEntity,
  published: Partial<
    Record<
      ProblemKey,
      (
        source: WorkSource,
        db: Database,
        scope: WorkScope,
      ) => ReturnType<WorkSource["candidates"]>
    >
  >,
): WorkSource[] =>
  problemQueryDeclarations().flatMap((definition) => {
    const { source: querySource } = definition;
    if (querySource.kind !== "entity" || querySource.entity !== entity)
      return [];
    const readPublished = published[definition.key];
    if (!readPublished) {
      throw new Error(
        `Entity Problem "${definition.key}" has no published work reader`,
      );
    }
    const source: WorkSource = {
      id: definition.key,
      family: "problem",
      executor: decisionExecutor(PROBLEM_DECISION[definition.key]),
      entity,
      link: { kind: "record" },
      reasons: [{ key: definition.key, label: definition.title }],
      inputLabel: definition.title,
      actions: [
        ...workProblemActions(definition.key),
        ...(definition.continuation.kind === "entity-list"
          ? [
              {
                id: "open-list" satisfies WorkSourceActionId,
                label: `Open in ${entitySummary[entity].plural} list`,
                scope: "group" as const,
                target: "guided-flow" as const,
              },
            ]
          : []),
      ],
      candidates: (db, scope) => readPublished(source, db, scope),
    };
    return [source];
  });
