import {
  dataCheck,
  type DataQuality,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityRefKey } from "@cubby/schemas/entity";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { oneOrManyValues } from "@cubby/schemas/pagination";
import type { ProjectAttentionReport } from "@cubby/schemas/project";
import type { IncompleteWorkDiagnosticSource } from "@cubby/schemas/work-diagnostic-facts";
import {
  workExecutor,
  workQueueGapViews,
  workQueueInput,
  workQueueList,
  workQueueOutSchema,
  type WorkQueueGap,
  type WorkQueueInput,
  type WorkQueueOut,
  type WorkQueueRow,
} from "@cubby/schemas/work-queue";
import { workQueueGapChecks } from "@cubby/schemas/work-queue-policy";
import { parseShortcode } from "@cubby/shared";
import { and, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { resolvePublicEntityDisplayImageLists } from "~/server/entity-kernel/repo/entity-display-image";
import {
  loadDataQualities,
  loadPageDataQualities,
} from "~/server/generic/data-quality/repo/hydrate";
import { readSnapshotState } from "~/server/generic/derived/repo/snapshot-state";
import {
  compileDeclaredFilters,
  type DeclaredFilterSet,
} from "~/server/generic/list/repo/declared-filters";
import {
  listFilterValues,
  type ListFilterValues,
} from "~/server/generic/list/repo/field-compiler";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { isoText } from "~/server/kernel/sql-time";

import {
  emptyWorkCandidates,
  scopeAdmitsReasons,
  type WorkCte,
  type WorkScope,
  type WorkSource,
} from "./work-source";

/**
 * The composed queue: its sources, and predicates over the `work` relation
 * that defer rows before counts and paging (a planned Purchase).
 */
export interface WorkQueueComposition {
  readonly sources: readonly WorkSource[];
  readonly deferrals: readonly SQL[];
  readonly incompleteDiagnosticSources?: () => Promise<
    IncompleteWorkDiagnosticSource[]
  >;
  readonly incompleteProjectIds?: () => Promise<
    ProjectAttentionReport["incompleteProjectIds"]
  >;
}

interface WorkQueueRead {
  readonly input: WorkQueueInput;
  /** The signed-in member, for the member-only fence. */
  readonly memberPartyId: LedgerPartyId | null;
  /** Agents see shared work and work routed only to their member. */
  readonly memberOnly: boolean;
  readonly record?: WorkScope["record"];
}

type RecordRead = {
  entity: ShortcodeEntity;
  id: string;
  quality?: DataQuality;
};

const workQueueRowFields = workQueueOutSchema.shape.items.element.shape;
const memberWorkRecords = z
  .object({
    entity: workQueueRowFields.entity.unwrap(),
    id: workQueueRowFields.id.unwrap(),
    reason: workQueueRowFields.reason,
    family: workQueueRowFields.family,
    source: z.string(),
    since: z.iso.datetime().nullable(),
  })
  .array();
type MemberWorkRecord = Omit<
  z.output<typeof memberWorkRecords>[number],
  "family" | "source"
>;
type WorkQualityRow = Pick<WorkQueueRow, "entity" | "id" | "family" | "reason">;
type SetRowQuality<Row> = (
  row: Row,
  quality: DataQuality,
  gaps: WorkQueueGap[] | undefined,
) => void;
const rowGapView = (row: WorkQualityRow) =>
  workQueueGapViews.find(
    (view) => view.entity === row.entity && view.family === row.family,
  );

const column = (name: string): SQL => sql`${sql.identifier(name)}`;

/** The declared filters compiled over the routed relation's columns. */
const filterSet: DeclaredFilterSet = {
  label: "workQueue",
  descriptors: workQueueList.descriptors,
  column: (descriptor, key) => ({
    value: sql`${column(key)}`,
    kind: descriptor.stored?.array ? "text-array" : "text",
    nullable: true,
    reference: null,
  }),
};
const filterPredicate = (values: ListFilterValues): SQL | undefined =>
  and(...compileDeclaredFilters(filterSet, listFilterValues.parse(values)));

/** Prunes a source the request's filters would drop entirely. */
const admits = (
  source: WorkSource,
  input: z.output<typeof workQueueInput>,
  scope: WorkScope,
): boolean => {
  const pick = (
    include: string | string[] | undefined,
    exclude: string | string[] | undefined,
    value: string | null,
    presence?: WorkQueueInput["entityPresence"],
  ) => {
    if (value === null) return true;
    const included = oneOrManyValues(include);
    const excluded = oneOrManyValues(exclude);
    return (
      ((included === undefined && presence === undefined) ||
        (included?.includes(value) ?? false) ||
        presence === "has") &&
      !(excluded ?? []).includes(value)
    );
  };
  return (
    (!scope.record ||
      !source.entity ||
      source.entity === scope.record.entity) &&
    pick(input.family, input.familyExclude, source.family) &&
    pick(
      input.executor,
      input.executorExclude,
      source.executor === "dynamic" ? null : source.executor,
    ) &&
    pick(
      input.entity,
      input.entityExclude,
      source.entity,
      input.entityPresence,
    ) &&
    scopeAdmitsReasons(scope, source.reasons)
  );
};

/** Candidate reads run four at a time; each prepares its own evidence. */
async function boundedAll<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += 4)
    results.push(
      ...(await Promise.all(items.slice(start, start + 4).map(run))),
    );
  return results;
}

const optionLabel = (
  value: SQL,
  options: readonly { value: string; label: string }[],
): SQL =>
  options.length
    ? sql`CASE ${value} ${sql.join(
        options.map(({ value: key, label }) => sql`WHEN ${key} THEN ${label}`),
        sql` `,
      )} END`
    : sql`NULL::text`;

/** Every admitted source's candidates as one `work`-shaped union, plus its CTEs. */
async function candidateUnion(
  db: Database,
  admitted: readonly WorkSource[],
  scope: WorkScope,
  includeIncomplete: boolean,
) {
  const admittedScope: WorkScope = {
    ...scope,
    admittedSourceIds: new Set(admitted.map((source) => source.id)),
  };
  const prepared = (
    await boundedAll(admitted, async (source) => {
      const candidates = await source.candidates(db, admittedScope);
      return candidates ? { ...candidates, declaration: source } : null;
    })
  ).filter((candidates) => candidates !== null);
  const ctes = new Map<string, WorkCte>();
  for (const candidates of prepared)
    for (const cte of candidates.ctes ?? []) ctes.set(cte.name, cte);
  const relations = [
    ...new Map(
      prepared.map((candidate) => [
        candidate.relationKey ?? candidate.declaration.id,
        candidate,
      ]),
    ).values(),
  ];
  const queries: SQLWrapper[] = relations.length
    ? relations.flatMap((candidates) =>
        includeIncomplete && candidates.queryWithMissingInputs
          ? [sql`${candidates.queryWithMissingInputs}`]
          : [
              sql`SELECT candidate.*, false AS input_incomplete FROM (${candidates.query}) candidate`,
              ...(includeIncomplete && candidates.missingInputs
                ? [
                    sql`SELECT candidate.*, true AS input_incomplete FROM (${candidates.missingInputs}) candidate`,
                  ]
                : []),
            ],
      )
    : [
        sql`SELECT candidate.*, false AS input_incomplete FROM (${emptyWorkCandidates(db)}) candidate`,
      ];
  const union = sql.join(
    queries.map((query) => sql`(${query})`),
    sql` UNION ALL `,
  );
  const withCtes = sql.join(
    [...ctes.values()].map(
      (cte) => sql`${column(cte.name)} AS MATERIALIZED (${cte.sql}),`,
    ),
    sql` `,
  );
  return { prepared, withCtes, union };
}

/** Current members; routing and owner filters resolve shortcodes through it. */
const membersCte = sql`members AS (
      SELECT id, shortcode, name FROM "LedgerParty"
      WHERE kind = ${ledgerPartyKind.enum.member} AND ${notDeleted("LedgerParty")}
    )`;

/** Every owner is a current member. */
const resolvedOwners = sql`cardinality(owners) > 0 AND NOT EXISTS (
    SELECT 1 FROM unnest(owners) owner
    WHERE owner IS NULL OR NOT EXISTS (SELECT 1 FROM members member WHERE member.id = owner))`;

/** Owner codes, section key and label for each `work` row. */
const routedWork = sql`SELECT work.*, routing.owner_codes,
        CASE WHEN shared THEN 'anyone' ELSE nullif(array_to_string(routing.owner_codes, ','), '') END AS owner_key,
        CASE WHEN shared THEN 'Anyone' ELSE (
          SELECT string_agg(member.name, ', ' ORDER BY member.name, member.shortcode)
          FROM members member WHERE member.shortcode = ANY(routing.owner_codes)
        ) END AS owner_label
      FROM work CROSS JOIN LATERAL (
        SELECT CASE
          WHEN shared THEN ARRAY(SELECT shortcode FROM members ORDER BY shortcode)
          WHEN ${resolvedOwners} THEN ARRAY(SELECT member.shortcode FROM members member WHERE member.id = ANY(owners) ORDER BY member.shortcode)
          ELSE ARRAY[]::text[] END AS owner_codes
      ) routing`;

async function queryWorkQueue(
  db: Database,
  composition: WorkQueueComposition,
  read: WorkQueueRead,
): Promise<WorkQueueOut>;
async function queryWorkQueue(
  db: Database,
  composition: WorkQueueComposition,
  read: WorkQueueRead,
  projection: "member-records",
): Promise<MemberWorkRecord[]>;
async function queryWorkQueue(
  db: Database,
  composition: WorkQueueComposition,
  read: WorkQueueRead,
  projection?: "member-records",
) {
  const input = workQueueInput.parse(read.input);
  const scope: WorkScope = {
    record: read.record,
    view: input.view,
    memberPartyId: read.memberPartyId,
    entityFilter: and(
      ...compileDeclaredFilters(
        {
          ...filterSet,
          descriptors: filterSet.descriptors.filter(
            (descriptor) => descriptor.columnId === "entity",
          ),
        },
        listFilterValues.parse(input),
      ),
    ),
    reasons: oneOrManyValues(input.reason),
    reasonExclude: oneOrManyValues(input.reasonExclude),
  };
  const showsOptionalProblems =
    !input.executor &&
    (input.view === "problems" ||
      (!input.view &&
        (oneOrManyValues(input.family)?.includes("problem") ?? false)));
  const admitted = composition.sources.filter(
    (source) =>
      (!source.onlyInProblems || (!read.record && projection === undefined)) &&
      admits(source, input, scope),
  );
  const optionalProblemIds = admitted
    .filter((source) => source.onlyInProblems)
    .map((source) => source.id);
  const actionableOnly = optionalProblemIds.length
    ? sql`source <> ALL(${textArrayParam(optionalProblemIds)})`
    : undefined;
  const { prepared, withCtes, routed } = await candidateUnion(
    db,
    admitted,
    scope,
    projection === undefined,
  ).then((live) => ({
    ...live,
    routed: sql`WITH work AS NOT MATERIALIZED (${live.union}) ${routedWork}`,
  }));

  const reasons = [
    ...new Map(
      composition.sources
        .filter((source) => showsOptionalProblems || !source.onlyInProblems)
        .flatMap((source) => source.reasons)
        .map((reason) => [reason.key, reason] as const),
    ).values(),
  ].map(({ key, label }) => ({ value: key, label }));

  const memberFence = read.memberOnly
    ? sql`(shared OR ((${resolvedOwners}) AND NOT EXISTS (
        SELECT 1 FROM unnest(owners) owner WHERE owner IS DISTINCT FROM ${read.memberPartyId}::uuid)))`
    : undefined;
  const ownerCodes = oneOrManyValues(input.owner);
  // Presence widens Owner inclusion with OR; only plain inclusion can narrow.
  const ownerAdmission = and(
    ownerCodes?.length && input.ownerPresence === undefined
      ? sql`(shared OR exclusive_owner IS NULL OR exclusive_owner = ANY(ARRAY(
          SELECT member.id FROM members member
          WHERE member.shortcode = ANY(${textArrayParam(ownerCodes)}))))`
      : undefined,
    read.memberOnly && read.memberPartyId !== null
      ? sql`(shared OR exclusive_owner IS NULL OR exclusive_owner = ${read.memberPartyId}::uuid)`
      : undefined,
  );
  const search = input.query
    ? sql`concat_ws(' ', name, reason, id) ILIKE ${ilikeContains(input.query)}`
    : undefined;
  const { view: _view, ...requested } = input;
  const deferrals = composition.deferrals;
  const population = and(
    ...deferrals.map((deferral) => sql`NOT (${deferral})`),
    ownerAdmission,
    memberFence,
    search,
    filterPredicate(requested),
  );
  // Missing inputs cannot establish positive or negative reason membership.
  // Source pruning still applies; routing, record facts and search remain fenced.
  const {
    reason: _reason,
    reasonExclude: _reasonExclude,
    ...inputFilters
  } = requested;
  const incompletePopulation = and(
    ...deferrals.map((deferral) => sql`NOT (${deferral})`),
    ownerAdmission,
    memberFence,
    search,
    filterPredicate(inputFilters),
  );
  const viewPredicates = Object.fromEntries(
    workQueueList.views.map((view) => [
      view.key,
      and(
        filterPredicate(view.filters),
        view.key === "problems" ? undefined : actionableOnly,
      ) ?? sql`true`,
    ]),
  );
  const selectedView = and(
    input.view ? viewPredicates[input.view] : undefined,
    showsOptionalProblems ? undefined : actionableOnly,
  );
  const coverage = prepared.flatMap((candidate) =>
    candidate.inputCoverage
      ? [
          sql`
    SELECT source, NULL::int AS count, message FROM (
      SELECT ${candidate.declaration.id}::text AS source,
        ${candidate.declaration.family}::text AS family,
        ${candidate.declaration.executor}::text AS executor, observed.message
      FROM (${candidate.inputCoverage}) observed
    ) work ${selectedView ? sql`WHERE ${selectedView}` : sql``}`,
        ]
      : [],
  );
  const coverageUnion = coverage.length
    ? sql.join(coverage, sql` UNION ALL `)
    : sql`SELECT NULL::text AS source, NULL::int AS count, NULL::text AS message WHERE false`;

  const sortExpressions = {
    executor: sql`array_position(ARRAY[${sql.join(
      workExecutor.options.map((value) => sql`${value}`),
      sql`, `,
    )}]::text[], executor)`,
    entity: sql`coalesce(${optionLabel(
      column("entity"),
      Object.entries(entitySummary).map(([value, summary]) => ({
        value,
        label: summary.singular,
      })),
    )}, 'Problem')`,
    ...Object.fromEntries(
      workQueueList.sorts.flatMap((sort) =>
        sort.key === "executor" || sort.key === "entity"
          ? []
          : [[sort.key, sql`${column(sort.column ?? sort.key)}`]],
      ),
    ),
  };
  const choice = input.group
    ? workQueueList.grouping.find((group) => group.key === input.group)
    : undefined;
  const section =
    choice?.value?.kind === "column"
      ? {
          key: sql`${column(choice.value.column)}`,
          label:
            choice.key === "reason"
              ? optionLabel(column(choice.value.column), reasons)
              : choice.key === "owner"
                ? sql`owner_label`
                : optionLabel(
                    column(choice.value.column),
                    choice.value.options ?? [],
                  ),
        }
      : undefined;
  const sectionLabel =
    section && sql`coalesce(nullif(${section.label}, ''), ${section.key})`;
  // Every sort places nulls last in both directions; name and key break ties.
  const orderBy = sql.join(
    [
      ...(section
        ? [
            sql`(${section.key}) IS NULL ASC`,
            sql`${sectionLabel} ASC`,
            sql`${section.key} ASC`,
          ]
        : []),
      ...workQueueList
        .sortsOf(input.sort, input.view)
        .map(
          (sort) =>
            sql`${Object.entries(sortExpressions).find(([key]) => key === sort.orderBy)?.[1] ?? sql`name`} ${sort.direction === "desc" ? sql`DESC` : sql`ASC`} NULLS LAST`,
        ),
      sql`name ASC`,
      sql`key ASC`,
    ],
    sql`, `,
  );

  // Share source routing between known work and incomplete inputs. Inlining
  // routing into both consumers duplicates the candidate plan.
  // Counts and paging share the materialized filtered population below.
  // Under an any-of Reason filter, summarize only the selected reason keys:
  // drilling into another membership would otherwise widen that population.
  const materialization =
    projection === "member-records" ? sql`NOT MATERIALIZED` : sql`MATERIALIZED`;
  const populationCtes = sql`
    WITH
    ${withCtes}
    ${membersCte},
    routed AS ${materialization} (
      SELECT work.*, reason_keys[1] AS primary_reason FROM (${routed}) work
    ),
    filtered AS ${materialization} (
      SELECT * FROM routed work WHERE NOT input_incomplete
      ${population ? sql`AND (${population})` : sql``}
    )`;
  const eligible = sql`SELECT * FROM filtered ${selectedView ? sql`WHERE ${selectedView}` : sql``}`;

  const sourceById = new Map(
    composition.sources.map((source) => [source.id, source]),
  );

  if (projection === "member-records") {
    const rows = await getDb(db).execute(
      sql`${populationCtes}
        SELECT records.*,
          coalesce(records.cause->>'since', ${isoText(sql`observed.at`)}) AS since
        FROM (${eligible}) records
        LEFT JOIN LATERAL (
          SELECT e."createdAt" AS at
          FROM "Entity" e
          WHERE e.shortcode = records.id AND e.kind = records.entity
        ) observed ON true
        WHERE records.entity IS NOT NULL AND records.id IS NOT NULL
        ORDER BY ${orderBy}`,
      "objects",
    );
    const distinct = new Map<
      string,
      z.output<typeof memberWorkRecords>[number]
    >();
    for (const record of memberWorkRecords.parse(rows)) {
      const key = entityRefKey(record.entity, record.id);
      if (!distinct.has(key)) distinct.set(key, record);
    }
    const records = [...distinct.values()];
    await stateRowQualities(
      db,
      records.filter(
        (row) => rowGapView(row) && !sourceById.get(row.source)?.preserveReason,
      ),
    );
    return records.map(({ entity, id, reason, since }) => ({
      entity,
      id,
      reason,
      since,
    }));
  }

  const result = await getDb(db).execute(
    sql`${populationCtes},
    incomplete AS (
      SELECT * FROM routed work WHERE input_incomplete
      ${incompletePopulation ? sql`AND (${incompletePopulation})` : sql``}
      ${selectedView ? sql`AND (${selectedView})` : sql``}
    ),
    eligible AS (${eligible}),
    page AS (
      SELECT *, row_number() OVER (ORDER BY ${orderBy}) AS position
      FROM eligible ORDER BY ${orderBy}
      LIMIT ${input.pageSize} OFFSET ${input.pageIndex * input.pageSize}
    )
    SELECT
      (SELECT count(*)::int FROM eligible) AS total,
      ${
        input.pageSize === 0
          ? sql`jsonb_build_object(
        'cells', coalesce((SELECT jsonb_agg(to_jsonb(cells) ORDER BY reason, entity) FROM (
          SELECT reasons.reason, entity, count(DISTINCT key)::int AS count, min(date) AS oldest
          FROM eligible CROSS JOIN LATERAL unnest(reason_keys) AS reasons(reason)
          ${
            scope.reasons?.length
              ? sql`WHERE reasons.reason = ANY(${textArrayParam(scope.reasons)})`
              : sql``
          }
          GROUP BY reasons.reason, entity
        ) cells), '[]'::jsonb),
        'types', coalesce((SELECT jsonb_agg(to_jsonb(types) ORDER BY entity) FROM (
          SELECT entity, count(*)::int AS count FROM eligible GROUP BY entity
        ) types), '[]'::jsonb)
      )`
          : sql`NULL::jsonb`
      } AS summary,
      coalesce((SELECT jsonb_agg(to_jsonb(missing) ORDER BY source) FROM (
        SELECT source, count(DISTINCT key)::int AS count, NULL::text AS message FROM incomplete GROUP BY source
        UNION ALL ${coverageUnion}
      ) missing), '[]'::jsonb) AS "incompleteSources",
      (SELECT jsonb_build_object('all', count(*) ${actionableOnly ? sql`FILTER (WHERE ${actionableOnly})` : sql``}::int, ${sql.join(
        Object.entries(viewPredicates).flatMap(([view, predicate]) => [
          sql`${view}::text`,
          sql`count(*) FILTER (WHERE ${predicate})::int`,
        ]),
        sql`, `,
      )}) FROM filtered) AS "viewCounts",
      ${
        section
          ? sql`(SELECT coalesce(jsonb_agg(to_jsonb(sections) ORDER BY sections.key = ${FILTER_NONE}, sections.label, sections.key), '[]'::jsonb) FROM (
              SELECT coalesce(section, ${FILTER_NONE}::text) AS key,
                coalesce(label, ${choice?.noValueLabel ?? "None"}::text) AS label, count(*)::int AS count
              FROM (SELECT ${section.key} AS section, ${sectionLabel} AS label FROM eligible) sectioned
              GROUP BY section, label
            ) sections)`
          : sql`NULL::jsonb`
      } AS groups,
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'source', source, 'entity', entity, 'id', id, 'name', name, 'key', key,
        'family', family, 'executor', executor, 'reason', reason, 'reasonKeys', reason_keys,
        'owners', coalesce((SELECT jsonb_agg(jsonb_build_object('id', member.shortcode, 'name', member.name)
          ORDER BY member.name, member.shortcode) FROM members member WHERE member.shortcode = ANY(page.owner_codes)), '[]'::jsonb),
        'shared', shared, 'amount', amount, 'date', date, 'cause', cause
      ) ORDER BY position) FROM page), '[]'::jsonb) AS items
  `,
    "objects",
  );

  const pageRow = z.object({
    source: z.string(),
    entity: z.string().nullable(),
    id: z.string().nullable(),
    name: z.string(),
    key: z.string(),
    family: z.string(),
    executor: z.string(),
    reason: z.string(),
    reasonKeys: z.array(z.string()),
    owners: z.array(z.object({ id: z.string(), name: z.string() })),
    shared: z.boolean(),
    amount: z.number().nullable(),
    date: z.string().nullable(),
    cause: workQueueRowFields.cause,
  });
  const row = z
    .object({
      total: z.number(),
      summary: workQueueOutSchema.shape.meta.shape.summary.unwrap().nullable(),
      incompleteSources: workQueueOutSchema.shape.meta.shape.incompleteSources
        .unwrap()
        .element.omit({ label: true })
        .extend({ message: z.string().nullable() })
        .array(),
      viewCounts: z.record(z.string(), z.number()),
      groups: z
        .array(
          z.object({ key: z.string(), label: z.string(), count: z.number() }),
        )
        .nullable(),
      items: z.array(pageRow),
    })
    .parse(result[0]);

  const preservedReasons = new Map(
    row.items.flatMap(({ source, key, reason, reasonKeys }) =>
      sourceById.get(source)?.preserveReason
        ? [[key, { reason, reasonKeys }] as const]
        : [],
    ),
  );
  const items: WorkQueueRow[] = row.items.map(({ source, ...item }) => {
    const declared = sourceById.get(source);
    return workQueueOutSchema.shape.items.element.parse({
      ...item,
      gaps: [],
      dataQuality: null,
      displayImages: [],
      link: declared?.link ?? { kind: "record" },
      actions: (declared?.actions ?? []).filter(
        (action) => action.scope === "item",
      ),
    });
  });
  await stateRowQualities(db, items, read.record, (item, quality, gaps) => {
    item.dataQuality = {
      status: quality.status,
      score: null,
      gaps: quality.gaps,
    };
    if (gaps) {
      item.gaps = gaps;
      if (gaps.length) {
        const preserved = preservedReasons.get(item.key);
        if (preserved) {
          item.reason = preserved.reason;
          item.reasonKeys = preserved.reasonKeys;
        } else {
          item.reasonKeys = gaps.map((gap) => gap.check);
        }
      }
    }
  });
  // Member routing fences rows, not imagery borrowed through linked records,
  // so member reads carry none; neither does the record's own strip.
  if (!read.memberOnly && !read.record) await attachDisplayImages(db, items);
  const groupActions = (key: string) =>
    choice?.key === "reason"
      ? (composition.sources
          .find((source) => source.reasons.some((reason) => reason.key === key))
          ?.actions?.filter((action) => action.scope === "group") ?? [])
      : [];
  // Missing-input candidates lack a publication of the derived-data pass:
  // quality checks or Problem facts. Name the pass's state as the reason.
  let unpublished: Promise<string> | undefined;
  // A running cycle has no finish of its own; its history keeps the last one.
  const unpublishedInputs = () =>
    (unpublished ??= readSnapshotState(db).then((state) => {
      const finished = state.finishedAt ?? state.history.at(-1)?.finishedAt;
      return state.error
        ? state.running
          ? `Their derived inputs are unpublished. The derived-data pass is unfinished. Latest diagnostic: ${state.error}`
          : `Their derived inputs are unpublished. The derived-data pass reported: ${state.error}`
        : `Their derived inputs are not published yet; the derived-data pass publishes them${finished ? ` (its last full pass finished ${finished})` : " (it has not finished a full pass)"}.`;
    }));
  const incompleteProjectIds = await composition.incompleteProjectIds?.();
  const incompleteDiagnosticSources =
    await composition.incompleteDiagnosticSources?.();
  return workQueueOutSchema.parse({
    items,
    meta: workQueueMeta({
      pageIndex: input.pageIndex,
      pageSize: input.pageSize,
      incompleteProjectIds,
      incompleteDiagnosticSources,
      incompleteSources: await Promise.all(
        row.incompleteSources.map(async (input) => ({
          source: input.source,
          count: input.count,
          message: input.message ?? (await unpublishedInputs()),
          label: sourceById.get(input.source)?.inputLabel ?? input.source,
        })),
      ),
      totalCount: row.total,
      hasNextPage: (input.pageIndex + 1) * input.pageSize < row.total,
      ...(row.summary ? { summary: row.summary } : {}),
      viewCounts: row.viewCounts,
      reasons,
      ...(row.groups
        ? {
            groups: row.groups.map((group) => ({
              ...group,
              actions: groupActions(group.key),
            })),
          }
        : {}),
    }),
  });
}

function workQueueMeta(meta: WorkQueueOut["meta"]): WorkQueueOut["meta"] {
  const page = { ...meta, hasNextPage: meta.pageSize > 0 && meta.hasNextPage };
  if (
    !(
      page.incompleteProjectIds?.length ||
      page.incompleteDiagnosticSources?.length ||
      page.incompleteSources?.length
    )
  )
    return page;
  const {
    totalCount: _total,
    summary: _summary,
    groups: _groups,
    ...available
  } = page;
  return { ...available, viewCounts: {} };
}

/** Each row carries its record's quality score, and a gap row states its own
 * gaps (an Email's missing original) as check ids with messages. */
async function stateRowQuality<
  E extends ScoredEntity & ShortcodeEntity,
  Row extends WorkQualityRow,
>(
  db: Database,
  entity: E,
  rows: Row[],
  record?: WorkScope["record"],
  setQuality?: SetRowQuality<Row>,
) {
  const ids = await resolveLiveShortcodes(
    db,
    rows.flatMap((item) => (item.id ? [item.id] : [])),
    entity,
  );
  const liveId =
    record?.entity === entity && record.quality
      ? ids.get(record.id)
      : undefined;
  const requested = [...ids.values()].filter((id) => id !== liveId);
  const qualities = setQuality
    ? await loadPageDataQualities(db, entity, requested)
    : await loadDataQualities(db, entity, requested, "stored");
  if (liveId && record?.quality) qualities.set(liveId, record.quality);
  for (const item of rows) {
    const id = item.id ? ids.get(item.id) : undefined;
    const quality = id ? qualities.get(id) : undefined;
    if (!quality) continue;
    const gapView = rowGapView(item);
    if (!gapView) {
      setQuality?.(item, quality, undefined);
      continue;
    }
    const relevantChecks = new Set(workQueueGapChecks(gapView));
    const gaps = new Map<string, WorkQueueGap>();
    for (const gap of [...quality.gaps, ...quality.relatedGaps]) {
      const check = dataCheck.safeParse(gap.check).data;
      if (check && relevantChecks.has(check) && !gaps.has(check))
        gaps.set(check, { check, message: gap.message });
    }
    const rowGaps = [...gaps.values()];
    if (rowGaps.length) {
      // Messages are sentences, so the plain-text reason reads as prose.
      item.reason = [...new Set(rowGaps.map((gap) => gap.message))].join(" ");
    }
    setQuality?.(item, quality, rowGaps);
  }
}

async function stateRowQualities<Row extends WorkQualityRow>(
  db: Database,
  items: Row[],
  record?: WorkScope["record"],
  setQuality?: SetRowQuality<Row>,
) {
  for (const entity of scoredEntities) {
    const rows = items.filter((item) => item.entity === entity);
    if (rows.length > 0)
      await stateRowQuality(db, entity, rows, record, setQuality);
  }
}

async function attachDisplayImages(db: Database, items: WorkQueueRow[]) {
  const images = await resolvePublicEntityDisplayImageLists(
    db,
    items.flatMap((item) =>
      item.entity && item.id
        ? [{ entityKind: item.entity, entityId: item.id }]
        : [],
    ),
  );
  for (const item of items)
    if (item.entity && item.id)
      item.displayImages = images.get(entityRefKey(item.entity, item.id)) ?? [];
}

/** The household or member queue over the composed sources, or over their
 * current composed sources. */
export const readWorkQueueWith = (
  db: Database,
  composition: WorkQueueComposition,
  read: Omit<WorkQueueRead, "record">,
) => queryWorkQueue(db, composition, read);

/** The first human Work reason for each distinct record, in queue order. */
export const readMemberWorkRecordsWith = (
  db: Database,
  composition: WorkQueueComposition,
  memberPartyId: LedgerPartyId | null,
): Promise<MemberWorkRecord[]> =>
  queryWorkQueue(
    db,
    composition,
    {
      input: { view: "human" },
      memberPartyId,
      memberOnly: true,
    },
    "member-records",
  );

/** One record's rows of the same projection; each source scopes itself to
 * the record, so this never plans the whole queue. */
export async function readRecordWorkQueueWith(
  db: Database,
  composition: WorkQueueComposition,
  read: Pick<WorkQueueRead, "memberPartyId" | "memberOnly"> & { id: string },
) {
  const parsed = parseShortcode(read.id);
  if (!parsed)
    throw new Error(`Work queue record ${read.id} is not a shortcode`);
  const record: RecordRead = { entity: parsed.type, id: parsed.shortcode };
  const entity = scoredEntities.find((kind) => kind === parsed.type);
  if (entity) {
    const entityId = (
      await resolveLiveShortcodes(db, [parsed.shortcode], entity)
    ).get(parsed.shortcode);
    if (entityId)
      record.quality = (
        await loadDataQualities(db, entity, [entityId], "live")
      ).get(entityId);
  }
  return queryWorkQueue(db, composition, {
    input: { pageSize: 100 },
    memberPartyId: read.memberPartyId,
    memberOnly: read.memberOnly,
    record,
  });
}
