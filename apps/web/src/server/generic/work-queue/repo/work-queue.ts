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
import { parseEntityId, type LedgerPartyId } from "@cubby/schemas/identifiers";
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
import { checkWorkReadSlice } from "~/server/db/work-read-budget";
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
import { jsonCursor } from "~/server/lib/json-cursor";
import { sha256Text } from "~/server/lib/sha256-text";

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

const gapPosition = jsonCursor(
  z.object({
    scope: z.string(),
    partial: z.boolean(),
    amount: z.number().nullable(),
    date: z.iso.date().nullable(),
    entity: z.string(),
    key: z.string(),
  }),
  { prefix: "gaps1.", invalid: "Invalid record gaps cursor" },
);

interface WorkQueueRead {
  readonly summaryOnly?: boolean;
  readonly gapPage?: {
    order: "valuable" | "oldest";
    cursor?: string;
    scanSize?: number;
  };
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
) {
  const admittedScope: WorkScope = {
    ...scope,
    admittedSourceIds: new Set(admitted.map((source) => source.id)),
  };
  const prepared = [];
  for (const source of admitted) {
    const candidates = await source.candidates(db, admittedScope);
    if (candidates) prepared.push({ ...candidates, declaration: source });
  }
  const ctes = new Map<string, WorkCte>();
  const problemCtes = new Map<string, WorkCte>();
  for (const candidates of prepared) {
    for (const cte of candidates.ctes ?? []) ctes.set(cte.name, cte);
    for (const cte of candidates.problemCtes ?? [])
      problemCtes.set(cte.name, cte);
  }
  const relations = [
    ...new Map(
      prepared.map((candidate) => [
        candidate.relationKey ?? candidate.declaration.id,
        candidate,
      ]),
    ).values(),
  ];
  const renderUnion = (selected: typeof relations) => {
    const queries: SQLWrapper[] = selected.length
      ? selected.flatMap((candidates) =>
          candidates.queryWithMissingInputs
            ? [sql`${candidates.queryWithMissingInputs}`]
            : [
                sql`SELECT candidate.*, false AS input_incomplete FROM (${candidates.query}) candidate`,
                ...(candidates.missingInputs
                  ? [
                      sql`SELECT candidate.*, true AS input_incomplete FROM (${candidates.missingInputs}) candidate`,
                    ]
                  : []),
              ],
        )
      : [
          sql`SELECT candidate.*, false AS input_incomplete FROM (${emptyWorkCandidates(db)}) candidate`,
        ];
    return sql.join(
      queries.map((query) => sql`(${query})`),
      sql` UNION ALL `,
    );
  };
  const renderCtes = (parts: Iterable<WorkCte>) =>
    sql.join(
      [...parts].map(
        (cte) =>
          sql`${column(cte.name)} AS ${cte.inline ? sql`NOT MATERIALIZED` : sql`MATERIALIZED`} (${cte.sql}),`,
      ),
      sql` `,
    );
  const ordinary = renderUnion(
    relations.filter((candidate) => !candidate.problemCtes),
  );
  const hasWindowedProblems = problemCtes.size > 0;
  const union = hasWindowedProblems
    ? sql`(SELECT * FROM ordinary_work) UNION ALL ${renderUnion(relations.filter((candidate) => candidate.problemCtes))}`
    : ordinary;
  return {
    prepared,
    withCtes: renderCtes(ctes.values()),
    problemCtes: renderCtes(problemCtes.values()),
    ordinary,
    union,
    hasWindowedProblems,
  };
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

/** The seek tuple and its null ordering are shared by candidate selection and delivery. */
function gapWindow(
  read: WorkQueueRead,
  input: z.output<typeof workQueueInput>,
) {
  const page = read.gapPage;
  if (!page) return null;
  checkWorkReadSlice();
  const scope = sha256Text(
    JSON.stringify([
      read.memberPartyId,
      input.view,
      [...new Set(oneOrManyValues(input.entity) ?? [])].sort(),
      page.order,
    ]),
  );
  const after = page.cursor ? gapPosition.decode(page.cursor) : null;
  if (after && after.scope !== scope)
    throw new Error("Gap cursor belongs to another filter or member");
  const valuable = page.order === "valuable";
  const tuple = ({
    amount,
    date,
    entity,
    key,
  }: {
    amount: SQL;
    date: SQL;
    entity: SQL;
    key: SQL;
  }) =>
    sql`(${valuable ? sql`${amount} IS NULL, coalesce(-(${amount}), 0),` : sql``} ${date} IS NULL, coalesce(${date}, DATE '1970-01-01'), ${entity}, ${key})`;
  const order = tuple({
    amount: sql`amount`,
    date: sql`date`,
    entity: sql`entity`,
    key: sql`key`,
  });
  const position =
    after &&
    sql`(${valuable ? sql`${after.amount === null}::boolean, ${-(after.amount ?? 0)}::float8,` : sql``}
    ${after.date === null}::boolean, ${after.date ?? "1970-01-01"}::date, ${after.entity}::text, ${after.key}::text)`;
  const seek = position && sql`${order} > ${position}`;
  const problemWindow: NonNullable<WorkScope["problemWindow"]> = (source) => {
    const rank = tuple({
      amount: sql`(${source.amount ?? sql`NULL`})::float8`,
      date: sql`(${source.date ?? sql`NULL`})::date`,
      entity: sql`${source.entity}::text`,
      key: source.key,
    });
    const cutoff = tuple({
      amount: sql`edge.amount`,
      date: sql`edge.date`,
      entity: sql`edge.entity`,
      key: sql`edge.key`,
    });
    return sql`coalesce((SELECT ${rank} <= ${cutoff} FROM problem_cutoff edge), true)
      ${after?.partial ? sql`AND ${rank} > ${position}` : sql``}`;
  };
  return {
    scope,
    after,
    order,
    seek,
    problemWindow,
    size: page.scanSize ?? 100,
  };
}

const queuePosition = jsonCursor(
  z.object({
    scope: z.string(),
    values: z.array(z.string().nullable()).max(32),
    page: z.number().int().positive(),
  }),
  { prefix: "queue1.", invalid: "Invalid Work Queue cursor" },
);

function queueOrder(
  read: WorkQueueRead,
  input: z.output<typeof workQueueInput>,
  reasons: { value: string; label: string }[],
) {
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
  const terms: { value: SQL; desc?: boolean; cast?: SQL }[] = [];
  if (section && sectionLabel) {
    terms.push(
      { value: sql`(${section.key}) IS NULL`, cast: sql`boolean` },
      { value: sectionLabel },
      { value: section.key },
    );
  }
  for (const sort of workQueueList.sortsOf(input.sort, input.view)) {
    const expression =
      Object.entries(sortExpressions).find(
        ([key]) => key === sort.orderBy,
      )?.[1] ?? sql`name`;
    const types = { amount: sql`numeric`, date: sql`date`, executor: sql`int` };
    terms.push({
      value: expression,
      desc: sort.direction === "desc",
      cast: Object.entries(types).find(([key]) => key === sort.orderBy)?.[1],
    });
  }
  terms.push({ value: sql`name` }, { value: sql`key` });
  const orderBy = sql.join(
    terms.map(
      ({ value, desc }) =>
        sql`${value} ${desc ? sql`DESC` : sql`ASC`} NULLS LAST`,
    ),
    sql`, `,
  );
  const values = sql`jsonb_build_array(${sql.join(
    terms.map(({ value }) => sql`(${value})::text`),
    sql`, `,
  )})`;
  const after = (position: (string | null)[]) => {
    if (position.length !== terms.length)
      throw new Error("Work Queue cursor has a different sort");
    return terms.reduceRight<SQL>(
      (rest, { value, desc, cast }, index) => {
        const boundary = sql`${position[index]}::${cast ?? sql`text`}`;
        return sql`CASE WHEN ${value} IS NOT DISTINCT FROM ${boundary} THEN ${rest}
        WHEN ${boundary} IS NULL THEN false WHEN ${value} IS NULL THEN true
        ELSE ${value} ${desc ? sql`<` : sql`>`} ${boundary} END`;
      },
      sql`false`,
    );
  };
  const { cursor, pageIndex, pageSize: _pageSize, ...filters } = input;
  const selection = sha256Text(
    JSON.stringify([
      read.memberPartyId,
      read.memberOnly,
      read.record?.id,
      filters,
    ]),
  );
  const position = cursor ? queuePosition.decode(cursor) : null;
  if (position && position.scope !== selection)
    throw new Error("Work Queue cursor belongs to another selection");
  if (pageIndex && !position)
    throw new Error("Use the previous Work Queue page's continuation");

  const currentPage = position?.page ?? 0;
  return {
    choice,
    section,
    sectionLabel,
    orderBy,
    values,
    recordSeek: position ? after(position.values) : undefined,
    currentPage,
    continuation: (
      hasNext: boolean,
      sortValues?: (string | null)[] | null,
    ) => ({
      nextCursor:
        hasNext && sortValues
          ? queuePosition.encode({
              scope: selection,
              values: sortValues,
              page: currentPage + 1,
            })
          : null,
    }),
  };
}

const pageRow = z.object({
  entityId: z.string().nullable(),
  beyond: z.boolean().optional(),
  sortValues: z.array(z.string().nullable()).nullable(),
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
const queueResult = z.object({
  total: z.number(),
  summary: workQueueOutSchema.shape.meta.shape.summary.unwrap().nullable(),
  incompleteSources: workQueueOutSchema.shape.meta.shape.incompleteSources
    .unwrap()
    .element.omit({ label: true })
    .extend({ message: z.string().nullable() })
    .array(),
  viewCounts: z.record(z.string(), z.number()),
  groups: z
    .array(z.object({ key: z.string(), label: z.string(), count: z.number() }))
    .nullable(),
  items: z.array(pageRow),
});

async function validateGapWindow(
  db: Database,
  gap: ReturnType<typeof gapWindow>,
  sourceById: ReadonlyMap<string, WorkSource>,
  row: z.output<typeof queueResult>,
  pageSize: number,
) {
  const checkedQualities = new Map<string, DataQuality>();
  let gapContinuation: string | null = null;
  let partialGap = false;
  if (gap) {
    const moreCandidates = row.items.length > gap.size;
    if (moreCandidates) row.items.pop();
    const lastScanned = row.items.at(-1);
    const rejected = new Set(
      row.items
        .filter((candidate) => !candidate.entityId)
        .map((candidate) => candidate.key),
    );
    for (const entity of scoredEntities) {
      const candidates = row.items.filter(
        (row) =>
          row.entityId &&
          row.entity === entity &&
          sourceById.get(row.source)?.carriesGaps,
      );
      if (!candidates.length) continue;
      checkWorkReadSlice();
      const ids = candidates.map((row) => parseEntityId(entity, row.entityId));
      const qualities = await loadDataQualities(db, entity, ids, "live");
      for (const candidate of candidates) {
        const quality = qualities.get(
          parseEntityId(entity, candidate.entityId),
        );
        if (
          !quality ||
          !candidate.reasonKeys.some((check) =>
            [...quality.gaps, ...quality.relatedGaps].some(
              (gap) => gap.check === check,
            ),
          )
        )
          rejected.add(candidate.key);
        else if (candidate.id) checkedQualities.set(candidate.id, quality);
      }
    }
    const members = row.items.filter(
      (candidate) => !rejected.has(candidate.key),
    );
    row.total = members.length;
    row.items = members.filter((candidate) => candidate.beyond);
    const moreMembers = row.items.length > pageSize;
    row.items = row.items.slice(0, pageSize);
    partialGap = moreCandidates || !!gap.after?.partial;
    // A retry or a smaller requested page can shrink the census window behind
    // the previous cursor. Switch to seeking at that cursor without rewinding.
    const scanBoundary = lastScanned?.beyond ? lastScanned : gap.after;
    const last = moreMembers
      ? row.items.at(-1)
      : moreCandidates
        ? scanBoundary
        : undefined;
    if (last?.entity)
      gapContinuation = gapPosition.encode({
        scope: gap.scope,
        partial: partialGap,
        entity: last.entity,
        key: last.key,
        date: last.date,
        amount: last.amount,
      });
  }
  return { checkedQualities, partialGap, gapContinuation };
}

function usesOwnerLabels(input: z.output<typeof workQueueInput>) {
  return (
    input.owner !== undefined ||
    input.ownerExclude !== undefined ||
    input.ownerPresence !== undefined ||
    input.group === "owner" ||
    workQueueList
      .sortsOf(input.sort, input.view)
      .some((sort) => sort.orderBy === "owner")
  );
}

async function queueSources(
  db: Database,
  composition: WorkQueueComposition,
  read: WorkQueueRead,
  input: z.output<typeof workQueueInput>,
  gap: ReturnType<typeof gapWindow>,
) {
  const scope: WorkScope = {
    summaryProjection: compactSummary(input, read),
    recordRowsOnly: !!read.gapPage,
    problemWindow: gap?.problemWindow,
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
  const narrowedView =
    read.gapPage && workQueueList.views.find((view) => view.key === input.view);
  const admitted = composition.sources.filter(
    (source) =>
      (!source.onlyInProblems || (!read.record && !read.gapPage)) &&
      admits(source, input, scope) &&
      (!narrowedView ||
        admits(source, { ...input, ...narrowedView.filters }, scope)),
  );
  const optionalProblemIds = admitted
    .filter((source) => source.onlyInProblems)
    .map((source) => source.id);
  const actionableOnly = optionalProblemIds.length
    ? sql`source <> ALL(${textArrayParam(optionalProblemIds)})`
    : undefined;
  // Only an Owner filter, sort or group needs resolved labels before paging.
  const routeOwnersEarly = usesOwnerLabels(input);
  const pageMember = routeOwnersEarly
    ? sql`member.shortcode = ANY(page.owner_codes)`
    : sql`page.shared OR (${resolvedOwners} AND member.id = ANY(page.owners))`;
  const candidates = await candidateUnion(db, admitted, scope);
  const routed = sql`WITH work AS NOT MATERIALIZED (${candidates.union}) ${routeOwnersEarly ? routedWork : sql`SELECT work.* FROM work`}`;

  const reasons = [
    ...new Map(
      composition.sources
        .filter((source) => showsOptionalProblems || !source.onlyInProblems)
        .flatMap((source) => source.reasons)
        .map((reason) => [reason.key, reason] as const),
    ).values(),
  ].map(({ key, label }) => ({ value: key, label }));

  return {
    scope,
    actionableOnly,
    showsOptionalProblems,
    pageMember,
    ...candidates,
    routed,
    reasons,
  };
}

function compactSummary(
  input: z.output<typeof workQueueInput>,
  read: WorkQueueRead,
) {
  return (
    input.pageSize === 0 &&
    !read.record &&
    !input.group &&
    !usesOwnerLabels(input) &&
    !read.memberOnly &&
    !input.query
  );
}

function queuePopulation(
  read: WorkQueueRead,
  input: z.output<typeof workQueueInput>,
  composition: WorkQueueComposition,
) {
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
  return { population, incompletePopulation };
}

function inputCoverageSql(
  prepared: Awaited<ReturnType<typeof candidateUnion>>["prepared"],
  selectedView: SQL | undefined,
) {
  const coverage = prepared.flatMap((candidate) =>
    candidate.inputCoverage
      ? [
          sql`
    SELECT source, NULL::int AS count, message FROM (
      SELECT ${candidate.declaration.id}::text AS source,
        ${candidate.declaration.family}::text AS family,
        ${candidate.inputCoverage.executor}::text AS executor,
        ${candidate.inputCoverage.message}::text AS message
    ) work ${selectedView ? sql`WHERE ${selectedView}` : sql``}`,
        ]
      : [],
  );
  return coverage.length
    ? sql.join(coverage, sql` UNION ALL `)
    : sql`SELECT NULL::text AS source, NULL::int AS count, NULL::text AS message WHERE false`;
}

function problemWindowCtes(
  gap: ReturnType<typeof gapWindow>,
  candidates: Pick<
    Awaited<ReturnType<typeof candidateUnion>>,
    "ordinary" | "problemCtes" | "hasWindowedProblems"
  >,
  population: SQL | undefined,
  selectedView: SQL | undefined,
) {
  if (!gap || !candidates.hasWindowedProblems) return sql``;
  const cutoff = and(
    population,
    selectedView,
    gap.after?.partial ? (gap.seek ?? undefined) : undefined,
  );
  return sql`
    ordinary_work AS MATERIALIZED (${candidates.ordinary}),
    problem_cutoff AS MATERIALIZED (
      SELECT amount, date, entity, key FROM ordinary_work work
      WHERE NOT input_incomplete AND entity IS NOT NULL AND id IS NOT NULL
      ${cutoff ? sql`AND (${cutoff})` : sql``}
      ORDER BY ${gap.order} LIMIT 1 OFFSET ${gap.size}
    ),
    ${candidates.problemCtes}
  `;
}

async function queryWorkQueue(
  db: Database,
  composition: WorkQueueComposition,
  read: WorkQueueRead,
): Promise<WorkQueueOut> {
  const input = workQueueInput.parse(read.input);
  const gap = gapWindow(read, input);
  const {
    scope,
    actionableOnly,
    showsOptionalProblems,
    pageMember,
    prepared,
    withCtes,
    problemCtes,
    ordinary,
    hasWindowedProblems,
    routed,
    reasons,
  } = await queueSources(db, composition, read, input, gap);
  const { population, incompletePopulation } = queuePopulation(
    read,
    input,
    composition,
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
  const coverageUnion = inputCoverageSql(prepared, selectedView);

  const {
    choice,
    section,
    sectionLabel,
    orderBy,
    values,
    recordSeek,
    currentPage,
    continuation,
  } = queueOrder(read, input, reasons);
  // Share source routing between known work and incomplete inputs. Inlining
  // routing into both consumers duplicates the candidate plan.
  // Counts and paging share the materialized filtered population below.
  // Under an any-of Reason filter, summarize only the selected reason keys:
  // drilling into another membership would otherwise widen that population.
  // Unfiltered household totals need only membership and dates. This lets the
  // planner discard labels and owner lookups even when the routed rows are reused.
  const summaryProjection = compactSummary(input, read);
  const routedColumns = summaryProjection
    ? sql`work.entity, work.id, work.source, work.family, work.executor, work.input_incomplete, work.key, work.date, work.reason_keys`
    : sql`work.*`;
  const populationCtes = sql`
    WITH
    ${withCtes}
    ${membersCte},
    ${problemWindowCtes(gap, { ordinary, problemCtes, hasWindowedProblems }, population, selectedView)}
    routed AS MATERIALIZED (
      SELECT ${routedColumns}, reason_keys[1] AS primary_reason FROM (${routed}) work
    ),
    filtered AS MATERIALIZED (
      SELECT * FROM routed work WHERE NOT input_incomplete
      ${population ? sql`AND (${population})` : sql``}
    )`;
  const eligiblePredicate = and(
    selectedView,
    gap
      ? sql`filtered.entity IS NOT NULL AND filtered.id IS NOT NULL`
      : undefined,
  );
  const eligible = sql`SELECT * FROM filtered ${eligiblePredicate ? sql`WHERE ${eligiblePredicate}` : sql``}`;
  const pageSeek = gap ? (gap.after?.partial ? gap.seek : null) : recordSeek;
  const pageOrder = gap?.order ?? orderBy;
  const needsIdentity = !!gap || !read.summaryOnly;
  const result = await getDb(db).execute(
    sql`${populationCtes},
    incomplete AS (
      SELECT * FROM routed work WHERE input_incomplete
      ${incompletePopulation ? sql`AND (${incompletePopulation})` : sql``}
      ${selectedView ? sql`AND (${selectedView})` : sql``}
    ),
    eligible AS (${eligible}),
    page AS (${
      summaryProjection
        ? sql`SELECT * FROM eligible LIMIT 0`
        : sql`
      SELECT ordered.*, row_number() OVER (ORDER BY ${pageOrder}) AS position FROM (
        SELECT *, ${read.gapPage ? sql`NULL::jsonb` : values} AS sort_values
        FROM eligible ${pageSeek ? sql`WHERE ${pageSeek}` : sql``} ORDER BY ${pageOrder}
        LIMIT ${gap ? gap.size + 1 : input.pageSize > 0 ? input.pageSize + 1 : 0}
      ) ordered
    `
    } )
    SELECT
      ${gap ? sql`0` : sql`(SELECT count(*)::int FROM eligible)`} AS total,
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
      ${
        gap
          ? sql`'{}'::jsonb`
          : sql`(SELECT jsonb_build_object('all', count(*) ${actionableOnly ? sql`FILTER (WHERE ${actionableOnly})` : sql``}::int, ${sql.join(
              Object.entries(viewPredicates).flatMap(([view, predicate]) => [
                sql`${view}::text`,
                sql`count(*) FILTER (WHERE ${predicate})::int`,
              ]),
              sql`, `,
            )}) FROM filtered)`
      } AS "viewCounts",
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
      ${
        summaryProjection
          ? sql`'[]'::jsonb`
          : sql`coalesce((SELECT jsonb_agg((SELECT to_jsonb(visible) FROM (SELECT
        ${needsIdentity ? sql`live.entity_id` : sql`NULL::uuid`} AS "entityId",
        ${gap ? sql`${gap.seek ?? sql`true`} AS beyond,` : sql``}
        source, entity, id, name, key, family, executor, reason, reason_keys AS "reasonKeys", sort_values AS "sortValues",
        coalesce((SELECT jsonb_agg(jsonb_build_object('id', member.shortcode, 'name', member.name)
          ORDER BY member.name, member.shortcode) FROM members member WHERE ${pageMember}), '[]'::jsonb) AS owners,
        shared, amount, date, cause) visible) ORDER BY position) FROM page ${
          needsIdentity
            ? sql`LEFT JOIN LATERAL (SELECT subject.id AS entity_id FROM "Entity" subject WHERE subject.shortcode = page.id AND subject.kind = page.entity
          AND ${notDeleted("subject")} AND subject."mergedIntoId" IS NULL) live ON true`
            : sql``
        }), '[]'::jsonb)`
      } AS items
  `,
    "objects",
  );

  const row = queueResult.parse(result[0]);
  const sourceById = new Map(
    composition.sources.map((source) => [source.id, source]),
  );
  const { checkedQualities, partialGap, gapContinuation } =
    await validateGapWindow(db, gap, sourceById, row, input.pageSize);
  const preservedReasons = new Map(
    row.items.flatMap(({ source, key, reason, reasonKeys }) =>
      sourceById.get(source)?.preserveReason
        ? [[key, { reason, reasonKeys }] as const]
        : [],
    ),
  );
  const hasNext = row.items.length > input.pageSize;
  if (hasNext) row.items.pop();
  const lastItem = row.items.at(-1);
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
  if (!read.summaryOnly) {
    const ids = new Map(
      row.items.flatMap((item) =>
        item.id && item.entityId ? [[item.id, item.entityId] as const] : [],
      ),
    );
    if (read.record?.quality)
      checkedQualities.set(read.record.id, read.record.quality);
    await stateRowQualities(
      db,
      items,
      ids,
      (item, quality, gaps) => {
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
      },
      read.gapPage ? "live" : "stored",
      checkedQualities,
    );
  }
  // Member routing fences rows, not imagery borrowed through linked records,
  // so member reads carry none; neither does the record's own strip.
  if (!read.memberOnly && !read.record && !read.gapPage)
    await attachDisplayImages(db, items);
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
  return workQueueOutSchema.parse({
    items,
    meta: {
      ...(read.gapPage
        ? {
            nextCursor: gapContinuation,
            ...((partialGap ||
              row.incompleteSources.some(
                (source) => source.message !== null,
              )) && { partialReason: "validation_window" as const }),
          }
        : continuation(hasNext, lastItem?.sortValues)),
      pageIndex: currentPage,
      pageSize: input.pageSize,
      incompleteProjectIds: await composition.incompleteProjectIds?.(),
      incompleteDiagnosticSources:
        await composition.incompleteDiagnosticSources?.(),
      incompleteSources: await Promise.all(
        row.incompleteSources.map(async (input) => ({
          source: input.source,
          count: input.count,
          message: input.message ?? (await unpublishedInputs()),
          label: sourceById.get(input.source)?.inputLabel ?? input.source,
        })),
      ),
      totalCount: row.total,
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
    },
  });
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
  pageIds: ReadonlyMap<string, string>,
  setQuality: SetRowQuality<Row>,
  mode: "stored" | "live",
  checkedQualities: ReadonlyMap<string, DataQuality>,
) {
  const ids = new Map(
    rows.flatMap(({ id }) => {
      const uuid = id && pageIds.get(id);
      return id && uuid && !checkedQualities.has(id)
        ? [[id, parseEntityId(entity, uuid)] as const]
        : [];
    }),
  );
  const requested = [...ids.values()];
  const qualities =
    mode === "stored"
      ? await loadPageDataQualities(db, entity, requested)
      : await loadDataQualities(db, entity, requested, "live");
  for (const item of rows) {
    const id = item.id ? ids.get(item.id) : undefined;
    const quality =
      (item.id && checkedQualities.get(item.id)) || (id && qualities.get(id));
    if (!quality) continue;
    const gapView = rowGapView(item);
    if (!gapView) {
      setQuality(item, quality, undefined);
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
    setQuality(item, quality, rowGaps);
  }
}

async function stateRowQualities<Row extends WorkQualityRow>(
  db: Database,
  items: Row[],
  pageIds: ReadonlyMap<string, string>,
  setQuality: SetRowQuality<Row>,
  mode: "stored" | "live",
  checkedQualities: ReadonlyMap<string, DataQuality>,
) {
  for (const entity of scoredEntities) {
    const rows = items.filter((item) => item.entity === entity);
    if (rows.length > 0)
      await stateRowQuality(
        db,
        entity,
        rows,
        pageIds,
        setQuality,
        mode,
        checkedQualities,
      );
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

/** One record's rows of the same projection; each source scopes itself to
 * the record, so this never plans the whole queue. */
export async function readRecordWorkQueueWith(
  db: Database,
  composition: WorkQueueComposition,
  read: Pick<WorkQueueRead, "memberPartyId" | "memberOnly"> & {
    id: string;
    limit?: number;
    cursor?: string;
  },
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
    input: { pageSize: read.limit ?? 100, cursor: read.cursor },
    memberPartyId: read.memberPartyId,
    memberOnly: read.memberOnly,
    record,
  });
}
