import {
  dataCheck,
  dataCheckMessage,
  dataChecksByEntity,
  type DataCheck,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import {
  problemActionId,
  problemActionsFor,
} from "@cubby/schemas/entity-definitions/problems/problem-actions";
import type { FilterAssembly } from "@cubby/schemas/entity-definitions/problems/problem-query";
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
import {
  and,
  eq,
  getTableName,
  isNull,
  or,
  sql,
  type SQL,
  type AnyColumn,
} from "drizzle-orm";
import { alias, PgDialect, type PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import { qualitySnapshot } from "~/server/db/retained-tables";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  liveQualityGap,
  relatedGapCondition,
} from "~/server/generic/data-quality/repo/sql";
import type {
  ListFilterValues,
  ListPrepare,
} from "~/server/generic/list/repo/field-compiler";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";
import { compileProblemFilters } from "~/server/generic/problems/repo/problem-filter-semantics";

import {
  admittedReasons,
  selectWorkCandidates,
  scopeAdmitsReasons,
  type WorkCandidateColumns,
  type WorkCandidates,
  type WorkScope,
  type WorkSource,
} from "./work-source";

/** Bind values are part of identity; minor-unit money binds as bigint. */
const bindIdentity = (compiled: { sql: string; params: unknown[] }) =>
  JSON.stringify([compiled.sql, compiled.params], (_key, value: unknown) =>
    typeof value === "bigint" ? `${value}n` : value,
  );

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
) => ({
  id: `${gapView(entity).family}:${entity}`,
  family: gapView(entity).family,
  executor,
  entity,
  link: { kind: "record" as const },
  carriesGaps: true,
  inputLabel: `${entitySummary[entity].singular} quality checks`,
  reasons: workQueueGapChecks(gapView(entity)).map((check) => ({
    key: check,
    label: dataCheckMessage[check],
    check,
  })),
});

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
  if (scope.record?.quality) {
    const quality = scope.record.quality;
    return [...quality.gaps, ...quality.relatedGaps].some((gap) =>
      checks.has(gap.check),
    )
      ? { ...filters, dataGap: undefined }
      : null;
  }
  return { ...filters, dataGap: [...checks] };
};

const gapColumns = (
  scope: WorkScope,
  entity: GapEntity,
  ownGap: (check: DataCheck) => SQL,
) => {
  const checks = workQueueGapChecks(gapView(entity));
  const own = new Set<DataCheck>(dataChecksByEntity[entity].options);
  const failed = (check: DataCheck): SQL => {
    if (scope.record?.quality)
      return sql`${[...scope.record.quality.gaps, ...scope.record.quality.relatedGaps].some((gap) => gap.check === check)}`;
    return own.has(check) ? ownGap(check) : relatedGapCondition(entity, check);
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
  const publication = alias(qualitySnapshot, `work_${entity}_quality`);
  const own = new Set<DataCheck>(dataChecksByEntity[entity].options);
  const table = storedEntryFor(entity).table;
  const computed = scope.record
    ? []
    : workQueueGapChecks(gapView(entity)).flatMap((check) => {
        const expression = liveQualityGap(entity, check, table);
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
      : (liveQualityGap(entity, check, table) ??
        sql`coalesce(${publication.checks}->>${check} = ${entityQualityCheckState.enum.gap}, false)`);
  const admittedChecks = (oneOrManyValues(dataGap) ?? []).map((check) =>
    dataCheck.parse(check),
  );
  const { failed, ...columns } = gapColumns(scope, entity, ownGap);
  return {
    filters: otherFilters,
    publication,
    live,
    match: eq(publication.entityId, table.id),
    columns,
    /** Whether the row fails one check, for per-row executor routing. */
    failed,
    // Missing values cannot decide gap membership. Keep their routing and
    // possible reason text available for the queue's scoped completeness read.
    missingInputs:
      scope.record?.quality ||
      workQueueGapChecks(gapView(entity)).every((check) =>
        liveQualityGap(entity, check, table),
      )
        ? sql`false`
        : isNull(publication.checks),
    missingColumns: {
      reason: workQueueGapChecks(gapView(entity))
        .map((check) => dataCheckMessage[check])
        .join(" "),
      reasonKeys: workQueueGapChecks(gapView(entity)),
    },
    admission: admittedChecks.length
      ? or(
          ...admittedChecks.map((check) =>
            own.has(check) ? ownGap(check) : relatedGapCondition(entity, check),
          ),
        )
      : undefined,
  };
};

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
    readGap: NonNullable<ReturnType<typeof gapPublicationRead>>;
    where: SQL | undefined;
    columns: Omit<WorkCandidateColumns, "reason" | "reasonKeys">;
    ctes?: WorkCandidates["ctes"];
    reason?: string;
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
      .where(and(where, admission)),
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

/** Work admission starts from the quality publisher's indexed open scopes. */
export const selectPublishedQualityWork = (
  db: Database,
  entity: "email",
  source: Pick<WorkSource, "id" | "family" | "executor">,
  table: PgTable,
  columns: Omit<WorkCandidateColumns, "reason" | "reasonKeys">,
  options: { reason?: string; eligible?: SQL; agentCheck?: DataCheck } = {},
): WorkCandidates => {
  const name = sql.identifier(getTableName(table));
  const checks = workQueueGapChecks(gapView(entity));
  const projection = selectWorkCandidates(db, source, {
    ...columns,
    reason: options.reason ?? sql`published.reason`,
    reasonKeys: sql`published.keys`,
    executor:
      columns.executor ??
      (source.executor === "dynamic" ? "external" : source.executor),
  })
    .from(sql`"ScopeState" state`)
    .innerJoin(
      sql`LATERAL (
      SELECT * FROM ${table} WHERE ${name}.id = CASE
        WHEN pg_input_is_valid(split_part(state."scopeKey", ':', 2), ${"uuid"})
        THEN split_part(state."scopeKey", ':', 2)::uuid END
        AND ${notDeleted(getTableName(table))} OFFSET 0
    ) ${name}`,
      sql`true`,
    ).crossJoinLateral(sql`(
      SELECT string_agg(item->>'input', ' ' ORDER BY pos) AS reason,
        array_agg(item->>'cohort' ORDER BY pos) AS keys
      FROM jsonb_array_elements(state.gaps) WITH ORDINALITY g(item,pos)
      WHERE item->>'cohort' = ANY(${textArrayParam(checks)})
    ) published`)
    .where(sql`state."scopeKind" = 'quality' AND state.rules = 'derived-work'
      AND starts_with(state."scopeKey", ${entity + ":"})
      ${
        options.agentCheck
          ? sql`AND state.gaps @> ${JSON.stringify([{ cohort: options.agentCheck }])}::jsonb`
          : sql``
      }
      AND (${options.eligible ?? sql`true`})
      AND published.keys IS NOT NULL
      AND ${openScopeWorkWhere(sql`state.gaps`, sql`state."mergedIntoKey"`)}`);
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
        sql`NOT EXISTS (SELECT 1 FROM "QualitySnapshot" q WHERE q."entityId" = ${name}.id AND q.kind = ${entity})`,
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

/** Domain readers supply their own query; declaration metadata stays shared. */
// These are gaps in a particular source, with no proven write for a coordinator.
const problemEvidenceWaits = new Map<ProblemKey, string>([
  [
    "ingredientsWithoutProduct",
    "Waiting for a confirmed Product link for this Ingredient.",
  ],
  [
    "productsWithoutMappings",
    "Waiting for a source-backed package conversion.",
  ],
  [
    "productsMissingPrice",
    "Waiting for a Purchase line with a usable unit price.",
  ],
  [
    "unvaluedBucketProducts",
    "Waiting for a priced Purchase line for this Product.",
  ],
  [
    "inventoryWithoutPricePath",
    "Waiting for a priced Purchase line and a conversion to the stocked unit.",
  ],
  [
    "understatedCostMeals",
    "Waiting for the missing Ingredient price or conversion used by this meal.",
  ],
  [
    "unclassifiedExpenses",
    "Waiting for a supported spending category from the linked charge or Purchase.",
  ],
  [
    "unlinkedExitExpenses",
    "Waiting for retained sale or disposal evidence identifying the stock exit.",
  ],
]);

export const entityProblemSources = (
  entity: ShortcodeEntity,
  read: {
    table: PgTable & { shortcode: AnyColumn };
    onlyInProblems?: readonly ProblemKey[];
    ctes?: WorkCandidates["ctes"];
    columns:
      | Omit<WorkCandidateColumns, "entity" | "id" | "reason" | "reasonKeys">
      | ((source: WorkSource) => Omit<WorkCandidateColumns, "entity" | "id">);
    scaffold: Pick<EntityListScaffold, "context" | "plan" | "hasResultFilters">;
    parseFilters: (values: ListFilterValues) => object;
    published?: Partial<
      Record<
        ProblemKey,
        (
          source: WorkSource,
          db: Database,
          scope: WorkScope,
        ) => ReturnType<WorkSource["candidates"]>
      >
    >;
    prepare?: (
      db: Database,
      scope: WorkScope,
      filters: FilterAssembly,
    ) => Promise<ReadonlyArray<readonly [ListPrepare<unknown>, unknown]>>;
  },
): WorkSource[] => {
  const definitions = problemQueryDeclarations().flatMap((definition) => {
    const { source } = definition;
    return source.kind === "entity" && source.entity === entity
      ? [{ definition, filters: source.filters }]
      : [];
  });
  // The scope object belongs to one queue request. Share one preparation and
  // materialized relation across its admitted Problems, never across requests.
  const prepared = new WeakMap<WorkScope, ReturnType<typeof prepare>>();
  const baseName = `work_problem_${entity}`;
  const prepare = async (db: Database, scope: WorkScope) => {
    const admitted = definitions.flatMap((plan, index) => {
      const source = sources[index];
      return source &&
        !read.published?.[plan.definition.key] &&
        (scope.admittedSourceIds?.has(source.id) ??
          scopeAdmitsReasons(scope, source.reasons))
        ? [{ ...plan, source, index }]
        : [];
    });
    const routes = new Map<string, string>();
    const columns: Record<string, SQL> = {};
    const facts: Record<string, SQL> = {};
    const expressions = new Map<string, string>();
    const dialect = new PgDialect();
    const factName = `${baseName}_facts`;
    // Bind values are part of identity: prepared contexts can differ by Problem.
    const project = (value: SQL): SQL => {
      const compiled = dialect.sqlToQuery(value);
      const key = bindIdentity(compiled);
      let name = expressions.get(key);
      if (!name) {
        name = `fact_${expressions.size}`;
        expressions.set(key, name);
        facts[name] = value;
      }
      return sql`${sql.identifier(factName)}.${sql.identifier(name)}`;
    };
    for (const { index, filters: problemFilters } of admitted) {
      const filters = read.parseFilters(
        compileProblemFilters(entity, problemFilters),
      );
      const seeded = (await read.prepare?.(db, scope, problemFilters)) ?? [];
      const context = await read.scaffold.context(
        db,
        { filters, readIntent: "count" },
        seeded,
      );
      columns[`match_${index}`] =
        read.scaffold.plan(filters, {
          context,
          membership: "certain",
          project,
        }).where ?? sql`true`;
      columns[`missing_${index}`] = read.scaffold.hasResultFilters(filters)
        ? (read.scaffold.plan(filters, {
            context,
            membership: "possible",
            project,
          }).where ?? sql`true`)
        : sql`false`;
    }
    // Labels and routing are evaluated after the membership predicates.
    const routedColumns: Record<string, SQL> = {};
    const routedNames = new Map<string, string>();
    if (typeof read.columns === "function")
      for (const { index, source } of admitted) {
        for (const [key, value] of Object.entries(read.columns(source))) {
          const expression = Array.isArray(value)
            ? sql`ARRAY[${sql.join(
                value.map((item) => sql`${item}`),
                sql`, `,
              )}]::text[]`
            : sql`${value}`;
          const compiled = dialect.sqlToQuery(expression);
          const identity = bindIdentity(compiled);
          let name = routedNames.get(identity);
          if (!name) {
            name = `route_${routedNames.size}`;
            routedNames.set(identity, name);
            routedColumns[name] = expression;
          }
          routes.set(`${index}:${key}`, name);
        }
      }
    // Materialize facts before testing membership so PostgreSQL cannot inline
    // their expressions into both the filter and the projected columns.
    const factRows = getDb(db)
      .select({
        code: sql`${read.table.shortcode}`.as("code"),
        ...Object.fromEntries(
          Object.entries(facts).map(([key, value]) => [key, value.as(key)]),
        ),
      })
      .from(read.table)
      .where(
        and(
          recordScope(scope, sql`${read.table.shortcode}`),
          notDeleted(getTableName(read.table)),
        ),
      );
    const root = getDb(db)
      .select({
        code: sql`${read.table.shortcode}`.as("code"),
        ...(typeof read.columns === "function"
          ? {}
          : Object.fromEntries(
              Object.entries(read.columns).map(([key, value]) => [
                key,
                sql`${value}`.as(key),
              ]),
            )),
        ...Object.fromEntries(
          Object.entries(routedColumns).map(([key, value]) => [
            key,
            value.as(key),
          ]),
        ),
        ...Object.fromEntries(
          Object.entries(columns).map(([key, value]) => [
            key,
            sql`(${value}) IS TRUE`.as(key),
          ]),
        ),
      })
      .from(read.table)
      .innerJoin(
        sql`${sql.identifier(factName)}`,
        sql`${sql.identifier(factName)}.code = ${read.table.shortcode}`,
      )
      // Only possible candidates need labels and routing. Keep unresolved
      // matches so missing publications still contribute coverage warnings.
      .where(
        and(
          recordScope(scope, sql`${read.table.shortcode}`),
          or(...Object.values(columns)),
        ),
      );
    return {
      admitted,
      routes,
      ctes: [
        ...(read.ctes ?? []),
        { name: factName, sql: sql`${factRows}` },
        { name: baseName, sql: sql`${root}` },
      ],
    };
  };
  const sources: WorkSource[] = definitions.map(({ definition }, index) => {
    const evidenceWait = problemEvidenceWaits.get(definition.key);
    const source: WorkSource = {
      id: definition.key,
      family: "problem",
      ...(read.onlyInProblems?.includes(definition.key)
        ? { onlyInProblems: true }
        : {}),
      executor: evidenceWait
        ? "external"
        : decisionExecutor(PROBLEM_DECISION[definition.key]),
      ...(evidenceWait && { preserveReason: true }),
      entity,
      link: { kind: "record" },
      reasons: [{ key: definition.key, label: definition.title }],
      inputLabel: definition.title,
      actions: [
        ...workProblemActions(definition.key),
        // The reason group continues in the entity list with the Problem's
        // own filters; the client resolves them from the Problem key.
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
      candidates: async (db, scope) => {
        const published = read.published?.[definition.key];
        if (published) return published(source, db, scope);
        let pending = prepared.get(scope);
        if (!pending) {
          pending = prepare(db, scope);
          prepared.set(scope, pending);
        }
        const { admitted, routes, ctes } = await pending;
        if (typeof read.columns !== "function") {
          const columns = Object.fromEntries(
            Object.keys(read.columns).map((key) => [
              key,
              sql`base.${sql.identifier(key)}`,
            ]),
          );
          const reasons = admitted.map(
            ({ definition, source, index }) =>
              sql`(${source.id}::text, ${problemEvidenceWaits.get(definition.key) ?? definition.title}::text, ${source.executor}::text, base.${sql.identifier(`match_${index}`)}, (base.${sql.identifier(`missing_${index}`)} AND NOT base.${sql.identifier(`match_${index}`)}))`,
          );
          const candidates = (missing: boolean) =>
            selectWorkCandidates(db, source, {
              entity,
              id: sql`base.code`,
              name: sql`base.name`,
              owners: sql`base.owners`,
              ...columns,
              executor: sql`reason.executor`,
              source: sql`reason.source`,
              key: sql`reason.source || ':' || base.code`,
              reason: sql`reason.label`,
              reasonKeys: sql`ARRAY[reason.source]`,
            })
              .from(sql`${sql.identifier(baseName)} base`)
              .innerJoin(
                sql`LATERAL (VALUES ${sql.join(reasons, sql`, `)}) reason(source, label, executor, matched, missing)`,
                sql`true`,
              )
              .where(missing ? sql`reason.missing` : sql`reason.matched`);
          return {
            query: candidates(false),
            missingInputs: candidates(true),
            relationKey: baseName,
            ctes,
          };
        }
        const sourceKeys = Object.keys(read.columns(source));
        const routed = (key: string) => {
          const name = routes.get(`${index}:${key}`);
          if (!name)
            throw new Error(`Unrouted ${entity} Problem column ${key}`);
          return sql`base.${sql.identifier(name)}`;
        };
        const candidates = (unresolved: boolean) =>
          selectWorkCandidates(db, source, {
            entity,
            id: sql`base.code`,
            reason: evidenceWait ?? definition.title,
            reasonKeys: [definition.key],
            name: routed("name"),
            owners: routed("owners"),
            ...Object.fromEntries(sourceKeys.map((key) => [key, routed(key)])),
          })
            .from(sql`${sql.identifier(baseName)} base`)
            .where(
              unresolved
                ? sql`base.${sql.identifier(`missing_${index}`)} AND NOT base.${sql.identifier(`match_${index}`)}`
                : sql`base.${sql.identifier(`match_${index}`)}`,
            );
        return {
          query: candidates(false),
          missingInputs: candidates(true),
          ctes,
        };
      },
    };
    return source;
  });
  return sources;
};
