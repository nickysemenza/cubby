import { createHash } from "node:crypto";

import {
  dataCheck,
  type DataQuality,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityRefKey } from "@cubby/schemas/entity";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { parseEntityId, type LedgerPartyId } from "@cubby/schemas/identifiers";
import { gapWorkClass } from "@cubby/schemas/kernel/stage";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { oneOrManyValues } from "@cubby/schemas/pagination";
import type { ProjectAttentionReport } from "@cubby/schemas/project";
import type { IncompleteWorkDiagnosticSource } from "@cubby/schemas/work-diagnostic-facts";
import {
  workCause,
  workCauseQueueInput,
  workCauseQueueOutput,
  workExecutor,
  workQueueGapViews,
  workQueueInput,
  workQueueList,
  workQueueOutSchema,
  type WorkCauseQueueInput,
  type WorkCauseQueueOutput,
  type WorkExecutor,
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
import {
  remainingWorkReadMs,
  withWorkCauseBudget,
  workStatementsLeft,
} from "~/server/db/work-read-budget";
import { resolvePublicEntityDisplayImageLists } from "~/server/entity-kernel/repo/entity-display-image";
import {
  loadDataQualities,
  loadPageDataQualities,
} from "~/server/generic/data-quality/repo/hydrate";
import {
  compileDeclaredFilters,
  type DeclaredFilterSet,
} from "~/server/generic/list/repo/declared-filters";
import {
  listFilterValues,
  type ListFilterValues,
} from "~/server/generic/list/repo/field-compiler";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { workReadFailure } from "~/server/generic/work-queue/repo/work-read";
import { jsonCursor } from "~/server/lib/json-cursor";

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
  /** The signed-in member, for the member-only fence. */
  readonly memberPartyId: LedgerPartyId | null;
  /** Agents see shared work and work routed only to their member. */
  readonly memberOnly: boolean;
  /** Restrict record checks to sources that can produce member-workable items. */
  readonly memberWorkOnly?: boolean;
}

/** Sources whose rows can satisfy `memberCanWork`. */
const sourceCanProduceMemberWork = (source: WorkSource) =>
  source.executor === "agent" ||
  (source.executor === "dynamic" &&
    (!source.executors || source.executors.includes("agent"))) ||
  (source.family === "research" &&
    (source.entity === "product" || source.entity === "vendor"));

type RecordRead = {
  entity: ShortcodeEntity;
  id: string;
  quality?: DataQuality;
  entityId?: string;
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
  input: Pick<
    z.output<typeof workQueueInput>,
    | "family"
    | "familyExclude"
    | "executor"
    | "executorExclude"
    | "entity"
    | "entityExclude"
    | "entityPresence"
  >,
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
      source.mixedRecordSource ||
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

/** Bound simultaneous database reads for one preparation stage. */
async function boundedAll<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
  concurrency = 4,
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += concurrency)
    results.push(
      ...(await Promise.all(items.slice(start, start + concurrency).map(run))),
    );
  return results;
}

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

/** An empty roster is household work; an unresolved or foreign owner remains fenced. */
const memberWorkFence = (party: LedgerPartyId | null) =>
  sql`(shared OR ((exclusive_owner IS NULL OR exclusive_owner = ${party}::uuid)
    AND ((${party}::uuid IS NOT NULL AND executor = ${workExecutor.enum.agent} AND cardinality(owners) = 0) OR (
      ${resolvedOwners} AND NOT EXISTS (
        SELECT FROM unnest(owners) owner WHERE owner IS DISTINCT FROM ${party}::uuid
      )
    ))))`;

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

const MISSING_INPUTS_MESSAGE =
  "The derived-data pass still has inputs to publish.";

/** The record ledger reads only this record's declared sources. */
async function queryRecordWork(
  db: Database,
  composition: WorkQueueComposition,
  record: RecordRead,
  read: Pick<WorkQueueRead, "memberPartyId" | "memberOnly" | "memberWorkOnly">,
): Promise<WorkQueueOut> {
  const scope: WorkScope = {
    record,
    memberPartyId: read.memberPartyId,
    memberWorkOnly: read.memberWorkOnly,
  };
  const sources = composition.sources.filter(
    (source) =>
      !source.onlyInProblems &&
      (!read.memberWorkOnly || sourceCanProduceMemberWork(source)) &&
      admits(source, {}, scope),
  );
  const candidates = await candidateUnion(db, sources, scope, true);
  const memberFence = read.memberOnly
    ? memberWorkFence(read.memberPartyId)
    : undefined;
  const admitted = and(
    memberFence,
    ...composition.deferrals.map((deferral) => sql`NOT (${deferral})`),
  );
  const rows = await getDb(db).execute(
    sql`
    WITH ${membersCte}, records AS NOT MATERIALIZED (${workRelation(candidates, { filters: admitted })})
    SELECT source, key, entity, id, name, family, executor, reason, reason_keys AS "reasonKeys",
      shared, amount, date::text, cause, input_incomplete,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id', member.shortcode, 'name', member.name)
        ORDER BY member.name, member.shortcode)
        FROM members member WHERE member.shortcode = ANY(work.owner_codes)), '[]'::jsonb) AS owners
    FROM records work
    ORDER BY executor, name, key`,
    "objects",
  );
  const byId = new Map(sources.map((source) => [source.id, source]));
  const complete = rows.filter((row) => !row.input_incomplete);
  const items = complete.map((row) => {
    const { source, ...values } = causePageItem
      .extend({ source: z.string() })
      .parse(row);
    const declared = byId.get(source);
    return workQueueOutSchema.shape.items.element.parse({
      ...values,
      gaps: [],
      dataQuality: null,
      displayImages: [],
      link: declared?.link ?? { kind: "record" },
      actions: (declared?.actions ?? []).filter(
        (action) => action.scope === "item",
      ),
    });
  });
  const preserved = new Set(
    items.filter(
      (_, index) => byId.get(String(complete[index]?.source))?.preserveReason,
    ),
  );
  await stateRowQualities(
    db,
    items.filter((item) => !preserved.has(item)),
    record,
    (item, quality, gaps) => {
      item.dataQuality = {
        status: quality.status,
        score: null,
        gaps: quality.gaps,
      };
      if (gaps) {
        item.gaps = gaps;
        item.reasonKeys = gaps.map((gap) => gap.check);
      }
    },
  );
  const missing = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.input_incomplete) continue;
    const source = z.string().parse(row.source);
    if (
      read.memberWorkOnly &&
      row.executor !== workExecutor.enum.agent &&
      byId.get(source)?.family !== "research"
    )
      continue;
    const keys = missing.get(source) ?? new Set<string>();
    keys.add(z.string().parse(row.key));
    missing.set(source, keys);
  }
  return {
    items,
    meta: {
      incompleteProjectIds: await composition.incompleteProjectIds?.(),
      incompleteDiagnosticSources:
        await composition.incompleteDiagnosticSources?.(),
      incompleteSources: [...missing].map(([source, keys]) => ({
        source,
        count: keys.size,
        label: byId.get(source)?.inputLabel ?? source,
        message: MISSING_INPUTS_MESSAGE,
      })),
    },
  };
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
  record: RecordRead,
  setQuality: SetRowQuality<Row>,
) {
  const recordId =
    record.entity === entity && record.entityId
      ? parseEntityId(entity, record.entityId)
      : undefined;
  const ids = await resolveLiveShortcodes(
    db,
    rows.flatMap((item) =>
      item.id && !(recordId && item.id === record.id) ? [item.id] : [],
    ),
    entity,
  );
  if (recordId) ids.set(record.id, recordId);
  const requested = [...ids.values()].filter(
    (id) => !record.quality || id !== recordId,
  );
  const qualities = await loadPageDataQualities(db, entity, requested);
  if (recordId && record.quality) qualities.set(recordId, record.quality);
  for (const item of rows) {
    const id = item.id ? ids.get(item.id) : undefined;
    const quality = id ? qualities.get(id) : undefined;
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
  record: RecordRead,
  setQuality: SetRowQuality<Row>,
) {
  const groups = scoredEntities.flatMap((entity) => {
    const rows = items.filter((item) => item.entity === entity);
    return rows.length ? [{ entity, rows }] : [];
  });
  await boundedAll(
    groups,
    ({ entity, rows }) => stateRowQuality(db, entity, rows, record, setQuality),
    2,
  );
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

/** One record's rows of the same projection; each source scopes itself to
 * the record, so this never plans the whole queue. */
export async function readRecordWorkQueueWith(
  db: Database,
  composition: WorkQueueComposition,
  read: Pick<
    WorkQueueRead,
    "memberPartyId" | "memberOnly" | "memberWorkOnly"
  > & {
    id: string;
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
    if (entityId) {
      record.entityId = entityId;
      record.quality = (
        await loadDataQualities(db, entity, [entityId], "live")
      ).get(entityId);
    }
  }
  return queryRecordWork(db, composition, record, read);
}

type CauseRead = WorkQueueRead & {
  input: WorkCauseQueueInput;
  recordsOnly?: boolean;
  excludeUnlinkedAgentWork?: boolean;
};
type CauseInput = z.output<typeof workCauseQueueInput>;

const causeCursor = jsonCursor(
  z.object({
    scope: z.string(),
    key: z.string(),
    date: z.string().nullable(),
    amount: z.number().nullable(),
  }),
  { invalid: "Invalid Work cause cursor." },
);

function causeScope(input: CauseInput, read: CauseRead): WorkScope {
  const [source, reconciler, gapKind, workClass] =
    input.cause?.split("/") ?? [];
  return {
    view: input.view,
    summarize: !input.cause,
    memberPartyId: read.memberPartyId,
    reasons: oneOrManyValues(input.reason),
    reasonExclude: oneOrManyValues(input.reasonExclude),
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
    ...(source ? { cause: { source, reconciler, gapKind, workClass } } : {}),
  };
}

function admitCause(source: WorkSource, input: CauseInput, scope: WorkScope) {
  const executor = workExecutor.safeParse(input.view).data;
  const routings =
    source.executor === "dynamic" ? source.executors : [source.executor];
  return (
    (!scope.cause || scope.cause.source === source.id) &&
    (!executor || !routings || routings.includes(executor)) &&
    (!source.onlyInProblems ||
      input.view === "problems" ||
      (!input.view &&
        (oneOrManyValues(input.family)?.includes("problem") ?? false))) &&
    admits(source, input, scope)
  );
}

/** A row without a kernel cause takes its class from its executor. */
const executorWorkClass = {
  automatic: gapWorkClass.enum.evidence_wait,
  agent: gapWorkClass.enum.agent_work,
  human: gapWorkClass.enum.member_hold,
  external: gapWorkClass.enum.evidence_wait,
} as const satisfies Record<WorkExecutor, z.infer<typeof gapWorkClass>>;
const causeWorkClass = sql`coalesce(cause->>'workClass', CASE executor
  WHEN ${workExecutor.enum.agent} THEN ${executorWorkClass.agent}
  WHEN ${workExecutor.enum.human} THEN ${executorWorkClass.human}
  ELSE ${executorWorkClass.external} END)`;
const causeKey = sql`concat(source, '/', coalesce(cause->>'reconciler', ''),
  '/', coalesce(cause->>'gapKind', ''), '/', ${causeWorkClass})`;

function causeFilters(
  composition: WorkQueueComposition,
  read: CauseRead,
  input: CauseInput,
) {
  const {
    view,
    reason: _reason,
    reasonExclude: _reasonExclude,
    ...other
  } = input;
  const owners = oneOrManyValues(input.owner);
  const filters = and(
    ...composition.deferrals.map((deferral) => sql`NOT (${deferral})`),
    read.recordsOnly ? sql`entity IS NOT NULL AND id IS NOT NULL` : undefined,
    read.excludeUnlinkedAgentWork
      ? sql`(executor <> ${"agent"} OR (entity IS NOT NULL AND id IS NOT NULL))`
      : undefined,
    read.memberOnly ? memberWorkFence(read.memberPartyId) : undefined,
    !read.memberOnly
      ? sql`(source <> ${"kernel-gap"} OR shared OR NOT (${resolvedOwners})
        OR ${read.memberPartyId}::uuid = ANY(owners)
        OR EXISTS (SELECT FROM unnest(owners) owner WHERE owner IS DISTINCT FROM owners[1]))`
      : undefined,
    owners?.length && input.ownerPresence === undefined
      ? sql`(shared OR exclusive_owner IS NULL OR exclusive_owner IN (
          SELECT member.id FROM members member WHERE member.shortcode = ANY(${textArrayParam(owners)})))`
      : undefined,
    filterPredicate(other),
    view
      ? filterPredicate(
          workQueueList.views.find((choice) => choice.key === view)?.filters ??
            {},
        )
      : undefined,
    input.query
      ? sql`concat_ws(' ', name, reason, id) ILIKE ${ilikeContains(input.query)}`
      : undefined,
  );
  const matchingReasons = filterPredicate({
    reason: input.reason,
    reasonExclude: input.reasonExclude,
  });
  return { filters, matchingReasons };
}

type CauseFilters = ReturnType<typeof causeFilters>;
type PreparedCause = NonNullable<Awaited<ReturnType<typeof prepareCause>>>;

async function prepareCause(
  db: Database,
  source: WorkSource,
  scope: WorkScope,
) {
  const { prepared, withCtes, union } = await candidateUnion(
    db,
    [source],
    scope,
    true,
  );
  const [candidate] = prepared;
  return candidate ? { source, candidate, withCtes, union } : null;
}

/**
 * The one candidate → routed → filtered relation behind the record ledger,
 * cause summaries and cause pages. Reads `members` from the enclosing query.
 * Each caller passes its own filters: the ledger's member fence and deferrals
 * differ from a cause read's owner, family, executor and reason filters.
 */
function workRelation(
  candidates: { withCtes: SQL; union: SQL },
  where: { source?: string; filters?: SQL; matchingReasons?: SQL },
) {
  const admitted =
    and(
      where.source === undefined ? undefined : sql`source = ${where.source}`,
      where.filters,
    ) ?? sql`true`;
  return sql`WITH ${candidates.withCtes}
    work AS NOT MATERIALIZED (${candidates.union}),
    routed AS NOT MATERIALIZED (
      SELECT work.*, ${causeKey} AS cause_key, ${causeWorkClass} AS work_class
      FROM (${routedWork}) work
      WHERE ${admitted}
    )
    SELECT * FROM routed WHERE input_incomplete OR (${where.matchingReasons ?? sql`true`})`;
}

const causeRelation = (prepared: PreparedCause, filters: CauseFilters) =>
  workRelation(prepared, {
    source: prepared.source.id,
    filters: filters.filters,
    matchingReasons: filters.matchingReasons,
  });

const causeStats = z.object({
  groups: z.array(
    workCause.omit({ label: true }).extend({
      types: workCauseQueueOutput.shape.causes.element.shape.types,
    }),
  ),
  missing: z.number().int().nonnegative(),
  messages: z.array(z.string()),
});

function countOneCause(prepared: PreparedCause, filters: CauseFilters) {
  return sql`(
    WITH records AS MATERIALIZED (
      SELECT cause_key, source, cause, work_class, entity, key, input_incomplete
      FROM (${causeRelation(prepared, filters)}) candidates
    ),
    by_type AS (
      SELECT cause_key, source, cause->>'reconciler' AS reconciler,
        cause->>'gapKind' AS "gapKind", work_class AS "workClass",
        entity, count(DISTINCT key)::int AS count
      FROM records WHERE NOT input_incomplete
      GROUP BY cause_key, source, reconciler, "gapKind", "workClass", entity
    ), groups AS (
      SELECT cause_key AS key, source, reconciler, "gapKind", "workClass",
        sum(count)::int AS count, jsonb_agg(jsonb_build_object('entity', entity, 'count', count)) AS types
      FROM by_type GROUP BY cause_key, source, reconciler, "gapKind", "workClass"
    )
    SELECT jsonb_build_object(
      'groups', coalesce((SELECT jsonb_agg(to_jsonb(groups)) FROM groups), '[]'::jsonb),
      'missing', (SELECT count(DISTINCT key)::int FROM records WHERE input_incomplete),
      'messages', ${
        prepared.candidate.inputCoverage
          ? sql`coalesce((SELECT jsonb_agg(message) FROM (${prepared.candidate.inputCoverage}) issues), '[]'::jsonb)`
          : sql`'[]'::jsonb`
      }
    )
  )`;
}

const summaryCursor = jsonCursor(
  z.object({
    scope: z.string(),
    source: z.string(),
    after: z.string().optional(),
  }),
  { prefix: "summary.", invalid: "Invalid Work summary cursor." },
);

type CauseDescriptor = z.infer<typeof workCause>;
type CauseCounts = z.infer<typeof causeStats>;
// A single quality census can spend most of a warm slice checking publication.
const separatelyCountedSources = new Set(["email:email", "research:product"]);

// Order source families by the warm plans and the cost of their preparation.
const summaryOrder = (source: WorkSource) => {
  if (source.listCauses) return 8;
  if (source.id === "email:email") return 7;
  if (source.id === "research:product") return 6;
  if (
    source.id === "reported-evidence" ||
    source.id === "order-source-review" ||
    source.entity === "run" ||
    source.entity === "project"
  )
    return 4;
  if (source.id === "pending-suggestions" || source.entity === "image")
    return 3;
  if (source.family === "problem") return 2;
  return 1;
};
const causeLabel = (
  source: WorkSource,
  reconciler: string | null,
  kind: string | null,
) =>
  !reconciler || source.causeIdentity
    ? (source.inputLabel ?? source.reasons[0]?.label ?? source.id)
    : `${reconciler} · ${kind ?? "gap"}`;

function sourceClasses(source: WorkSource, input: CauseInput) {
  const requested = workExecutor.safeParse(input.view).data;
  const executors =
    source.executor === "dynamic"
      ? (source.executors ?? workExecutor.options)
      : [source.executor];
  return [
    ...new Set(
      executors
        .filter((executor) => !requested || executor === requested)
        .map((executor) => executorWorkClass[executor]),
    ),
  ];
}

async function sourceCauses(
  db: Database,
  source: WorkSource,
  input: CauseInput,
  read: CauseRead,
) {
  const identities = source.listCauses
    ? await withWorkCauseBudget(1800, () =>
        source.listCauses!(db, causeScope(input, read)),
      )
    : [source.causeIdentity];
  return identities
    .flatMap((identity) =>
      sourceClasses(source, input).map((workClass): CauseDescriptor => {
        const reconciler = identity?.reconciler ?? null;
        const gapKind = identity?.gapKind ?? null;
        return {
          key: [source.id, reconciler, gapKind, workClass].join("/"),
          source: source.id,
          reconciler,
          gapKind,
          workClass,
          label: causeLabel(source, reconciler, gapKind),
          count: null,
        };
      }),
    )
    .sort((a, b) => a.key.localeCompare(b.key));
}

async function readCauseCount(
  db: Database,
  source: WorkSource,
  descriptor: CauseDescriptor,
  input: CauseInput,
  read: CauseRead,
  filters: CauseFilters,
): Promise<CauseCounts | null> {
  return withWorkCauseBudget(1250, async () => {
    const scope = causeScope({ ...input, cause: descriptor.key }, read);
    const prepared = await prepareCause(db, source, {
      ...scope,
      summarize: true,
    });
    if (!prepared) return null;
    const result = await getDb(db).execute(
      sql`WITH ${membersCte} SELECT ${countOneCause(prepared, {
        ...filters,
        filters: and(filters.filters, sql`${causeKey} = ${descriptor.key}`),
      })} AS counts`,
      "objects",
    );
    return z.object({ counts: causeStats }).parse(result[0]).counts;
  });
}

type WorkCoverage = WorkCauseQueueOutput["coverage"];
type SummaryPage = Pick<
  WorkCauseQueueOutput,
  "causes" | "coverage" | "nextCursor" | "partialReason" | "totalCount"
>;
type CountedCause = WorkCauseQueueOutput["causes"][number];
const causeWorkAllowance = 350;

function timeoutCause(
  source: WorkSource,
  descriptor: CauseDescriptor | undefined,
  input: CauseInput,
  reason: "time_budget" | "statement_budget",
): CountedCause {
  // Discovery is an internal inventory. An unverified kernel result must not
  // disclose that a particular private reconciler has stored gaps.
  const value = source.listCauses ? undefined : descriptor;
  return {
    key: value?.key ?? source.id,
    source: source.id,
    reconciler: value?.reconciler ?? null,
    gapKind: value?.gapKind ?? null,
    workClass:
      value?.workClass ?? sourceClasses(source, input)[0] ?? "agent_work",
    label: value?.label ?? causeLabel(source, null, null),
    count: null,
    partialReason: reason,
    types: [],
    actions: [],
  };
}

async function acceptCause(
  composition: WorkQueueComposition,
  result: CauseCounts | null,
  source: WorkSource,
  descriptor: CauseDescriptor,
  causes: CountedCause[],
  incomplete: NonNullable<WorkCoverage["incompleteSources"]>,
) {
  if (!result) {
    const diagnostics = await composition.incompleteDiagnosticSources?.();
    if (diagnostics?.some((issue) => issue.key === source.id))
      causes.push({
        ...descriptor,
        partialReason: "incomplete_sources",
        types: [],
        actions: [],
      });
    return;
  }
  const missing = result.missing > 0 || result.messages.length > 0;
  const group = result.groups[0];
  if (group || missing)
    causes.push({
      ...descriptor,
      types: group?.types ?? [],
      count: missing ? null : (group?.count ?? 0),
      ...(missing ? { partialReason: "incomplete_sources" as const } : {}),
      actions: missing
        ? []
        : (source.actions ?? []).filter((action) => action.scope === "group"),
    });
  if (result.missing)
    incomplete.push({
      source: source.id,
      label: descriptor.label,
      count: result.missing,
      message: MISSING_INPUTS_MESSAGE,
    });
  for (const message of result.messages)
    incomplete.push({
      source: source.id,
      label: descriptor.label,
      count: null,
      message,
    });
}

const summarySliceFull = (attempted: number, exclusive: boolean) =>
  attempted > 0 &&
  (attempted >= (exclusive ? 1 : 4) ||
    (workStatementsLeft() ?? 6) < 1 ||
    (remainingWorkReadMs() ?? Infinity) < causeWorkAllowance);

const readFingerprint = (input: CauseInput, read: CauseRead) => {
  const { cursor: _cursor, limit: _limit, ...filter } = input;
  return createHash("sha256")
    .update(
      JSON.stringify([
        filter,
        read.memberOnly,
        read.memberPartyId,
        read.excludeUnlinkedAgentWork ?? false,
      ]),
    )
    .digest("base64url");
};

async function readCauseSummary(
  db: Database,
  composition: WorkQueueComposition,
  sources: WorkSource[],
  filters: CauseFilters,
  input: CauseInput,
  read: CauseRead,
): Promise<SummaryPage> {
  const ordered = [...sources].sort(
    (a, b) => summaryOrder(a) - summaryOrder(b) || a.id.localeCompare(b.id),
  );
  const scope = readFingerprint(input, read);
  const cursor = input.cursor ? summaryCursor.decode(input.cursor) : undefined;
  if (cursor && cursor.scope !== scope)
    throw new Error("This cursor belongs to another Work summary.");
  const start = cursor
    ? ordered.findIndex((source) => source.id === cursor.source)
    : 0;
  if (start < 0) throw new Error("This Work summary changed. Start it again.");
  const causes: CountedCause[] = [];
  const incompleteSources: NonNullable<WorkCoverage["incompleteSources"]> = [];
  let continuation: { source: string; after?: string } | undefined;
  let attempted = 0;
  let isolated = false;
  // One source at a time. A source's own preparation can use both strong
  // leases. Shared checkout, authority, and preparation count toward the cap.
  for (const source of ordered.slice(start)) {
    let after = source.id === cursor?.source ? cursor.after : undefined;
    const exclusive = separatelyCountedSources.has(source.id);
    if (summarySliceFull(attempted, isolated || exclusive)) {
      continuation = { source: source.id, after };
      break;
    }
    let descriptors: CauseDescriptor[];
    try {
      descriptors = await sourceCauses(db, source, input, read);
    } catch (error) {
      if (!(error instanceof Error) || !workReadFailure(error)) throw error;
      if (attempted && (workStatementsLeft() ?? 6) < 1) {
        continuation = { source: source.id, after };
        break;
      }
      causes.push(timeoutCause(source, undefined, input, "time_budget"));
      attempted += 1;
      continue;
    }
    for (const descriptor of descriptors) {
      if (after && descriptor.key.localeCompare(after) <= 0) continue;
      if (summarySliceFull(attempted, exclusive)) {
        continuation = { source: source.id, after };
        break;
      }
      try {
        const result = await readCauseCount(
          db,
          source,
          descriptor,
          input,
          read,
          filters,
        );
        await acceptCause(
          composition,
          result,
          source,
          descriptor,
          causes,
          incompleteSources,
        );
      } catch (error) {
        if (!(error instanceof Error) || !workReadFailure(error)) throw error;
        const statements = workReadFailure(error) === "statement_budget";
        if (attempted && statements) {
          continuation = { source: source.id, after };
          break;
        }
        const partial = timeoutCause(
          source,
          descriptor,
          input,
          statements ? "statement_budget" : "time_budget",
        );
        if (!causes.some((cause) => cause.key === partial.key))
          causes.push(partial);
      }
      attempted += 1;
      isolated ||= exclusive;
      after = descriptor.key;
    }
    if (continuation) break;
  }
  const incompleteProjectIds = await composition
    .incompleteProjectIds?.()
    .catch((error: unknown) => {
      if (!(error instanceof Error) || !workReadFailure(error)) throw error;
      return [];
    });
  const incompleteDiagnosticSources =
    await composition.incompleteDiagnosticSources?.();
  const partial =
    causes.some((cause) => cause.count === null) ||
    incompleteSources.length > 0 ||
    !!incompleteProjectIds?.length ||
    !!incompleteDiagnosticSources?.length;
  return {
    causes,
    coverage: {
      incompleteSources,
      incompleteProjectIds,
      incompleteDiagnosticSources,
    },
    nextCursor: continuation
      ? summaryCursor.encode({ scope, ...continuation })
      : null,
    ...(partial ? { partialReason: "incomplete_sources" as const } : {}),
    ...(!partial && !continuation && !cursor
      ? {
          totalCount: causes.reduce(
            (sum, cause) => sum + (cause.count ?? 0),
            0,
          ),
        }
      : {}),
  };
}

function causePosition(input: CauseInput, read: CauseRead) {
  const { cursor } = input;
  const scope = readFingerprint(input, read);
  const after = cursor ? causeCursor.decode(cursor) : null;
  if (cursor && (!after || after.scope !== scope))
    throw new Error("This cursor belongs to another Work cause or filter.");
  const position = (amount: SQL, date: SQL, key: SQL) => sql`(
    ${input.order === "valuable" ? sql`coalesce(-(${amount})::float8, 'Infinity'::float8),` : sql``}
    coalesce((${date})::date, 'infinity'::date), ${key}::text
  )`;
  return {
    scope,
    position,
    seek: after
      ? sql`AND ${position(sql`amount`, sql`date`, sql`key`)} >
          ${position(sql`${after.amount}`, sql`${after.date}`, sql`${after.key}`)}`
      : sql``,
  };
}

const causePageItem = z.object({
  key: z.string(),
  entity: z.string().nullable(),
  id: z.string().nullable(),
  name: z.string(),
  family: z.string(),
  executor: z.string(),
  reason: z.string(),
  reasonKeys: z.array(z.string()),
  shared: z.boolean(),
  amount: z.number().nullable(),
  date: z.string().nullable(),
  cause: workQueueRowFields.cause,
  owners: z.array(z.object({ id: z.string(), name: z.string() })),
});

async function selectCausePage(
  db: Database,
  prepared: PreparedCause,
  filters: CauseFilters,
  input: CauseInput,
  read: CauseRead,
) {
  const { scope, position, seek } = causePosition(input, read);
  const order = position(sql`amount`, sql`date`, sql`key`);
  const result = await getDb(db).execute(
    sql`
    WITH ${membersCte}, records AS NOT MATERIALIZED (${causeRelation(prepared, filters)}),
    page AS MATERIALIZED (
      SELECT * FROM records
      WHERE NOT input_incomplete ${input.cause ? sql`AND cause_key = ${input.cause}` : sql``} ${seek}
      ORDER BY ${order} LIMIT ${input.limit + 1}
    )
    SELECT
      key, entity, id, name, family, executor, reason, reason_keys AS "reasonKeys", shared, amount, date::text, cause,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id', member.shortcode, 'name', member.name)
        ORDER BY member.name, member.shortcode)
        FROM members member WHERE member.shortcode = ANY(page.owner_codes)), '[]'::jsonb) AS owners
    FROM page ORDER BY ${order}`,
    "objects",
  );
  const rows = causePageItem.array().parse(result);
  const items = rows.slice(0, input.limit);
  const last = items.at(-1);
  return {
    items,
    cursor:
      last && rows.length > input.limit
        ? causeCursor.encode({
            scope,
            key: last.key,
            amount: last.amount,
            date: last.date,
          })
        : null,
  };
}

async function hydrateCausePage(
  db: Database,
  source: WorkSource,
  rows: z.output<typeof causePageItem>[],
  memberOnly: boolean,
) {
  const items = rows.map((row) =>
    workQueueOutSchema.shape.items.element.parse({
      ...row,
      gaps: source.reasons.flatMap((reason) =>
        reason.check && row.reasonKeys.includes(reason.key)
          ? [{ check: reason.check, message: reason.label }]
          : [],
      ),
      dataQuality: null,
      displayImages: [],
      link: source.link,
      actions: (source.actions ?? []).filter(
        (action) => action.scope === "item",
      ),
    }),
  );
  if (!memberOnly) await attachDisplayImages(db, items);
  return items;
}

export const emptyCauseRead = (): WorkCauseQueueOutput => ({
  causes: [],
  items: [],
  reasons: [],
  nextCursor: null,
  coverage: {},
});

export async function readWorkCausesWith(
  db: Database,
  composition: WorkQueueComposition,
  read: CauseRead,
): Promise<WorkCauseQueueOutput> {
  const input = workCauseQueueInput.parse(read.input);
  const scope = causeScope(input, read);
  const filters = causeFilters(composition, read, input);
  const matching = composition.sources.filter((source) =>
    admitCause(source, input, scope),
  );
  const reasons = [
    ...new Map(
      composition.sources
        .flatMap((source) => source.reasons)
        .map(({ key, label }) => [key, { value: key, label }] as const),
    ).values(),
  ];
  if (input.cause) {
    const [matched] = matching;
    if (!matched) return { ...emptyCauseRead(), reasons };
    const source = await prepareCause(db, matched, scope);
    if (!source) return { ...emptyCauseRead(), reasons };
    const page = await selectCausePage(db, source, filters, input, read);
    return {
      ...emptyCauseRead(),
      reasons,
      items: await hydrateCausePage(
        db,
        source.source,
        page.items,
        read.memberOnly,
      ),
      nextCursor: page.cursor,
    };
  }
  return {
    ...emptyCauseRead(),
    reasons,
    ...(await readCauseSummary(
      db,
      composition,
      matching,
      filters,
      input,
      read,
    )),
  };
}
