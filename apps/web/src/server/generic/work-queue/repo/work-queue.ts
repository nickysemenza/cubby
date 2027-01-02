import { createHash } from "node:crypto";

import {
  dataCheck,
  dataCheckMessage,
  dataCheckEntity,
  dataCheckWeight,
  isWaitingQualityReason,
  type DataCheck,
  type DataQuality,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityRefKey, entitySchema } from "@cubby/schemas/entity";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { parseEntityId, type LedgerPartyId } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { oneOrManyValues } from "@cubby/schemas/pagination";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { IncompleteWorkDiagnosticSource } from "@cubby/schemas/work-diagnostic-facts";
import type { WorkLedgerInput } from "@cubby/schemas/work-ledger";
import { workPriorityMode } from "@cubby/schemas/work-priority";
import {
  workCause,
  workCauseQueueInput,
  workCauseQueueOutput,
  workExecutor,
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
  type WorkResearchInput,
  type WorkResearchRow,
} from "@cubby/schemas/work-queue";
import { PURCHASE_REPAIR_RECENT_DAYS } from "@cubby/schemas/work-queue-policy";
import { and, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql, textArrayParam } from "~/server/db/helpers/query";
import {
  interactiveStatementTimeoutMs,
  withOperationReadBudget,
} from "~/server/db/interactive-read-budget";
import { resolvePublicEntityDisplayImageLists } from "~/server/entity-kernel/repo/entity-display-image";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  loadDataQualities,
  loadPageDataQualities,
} from "~/server/generic/data-quality/repo/hydrate";
import {
  evaluateLiveQuality,
  type StoredEvaluation,
} from "~/server/generic/data-quality/repo/stored";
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

import { priorityScoreSql } from "./priority-score-sql";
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
type WorkQualityRow = Pick<
  WorkQueueRow,
  "entity" | "id" | "reason" | "reasonKeys" | "executor"
>;
type SetRowQuality<Row> = (
  row: Row,
  quality: DataQuality,
  gaps: WorkQueueGap[] | undefined,
) => void;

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

/** Bound on simultaneous database reads for one preparation stage. */
const PREPARATION_READS = 4;

/** Every admitted source's candidates as one `work`-shaped union, plus its CTEs. */
async function candidateUnion(
  db: Database,
  admitted: readonly WorkSource[],
  scope: WorkScope,
  preparationReads = PREPARATION_READS,
  sharedCtes: readonly WorkCte[] = [],
  fenceBranches = false,
) {
  const prepared = (
    await mapConcurrently(admitted, preparationReads, async (source) => {
      const candidates = await source.candidates(db, scope);
      return candidates ? { ...candidates, declaration: source } : null;
    })
  ).filter((candidates) => candidates !== null);
  const ctes = new Map(sharedCtes.map((cte) => [cte.name, cte]));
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
  const branchFence = fenceBranches ? sql` OFFSET 0` : sql``;
  const queries: SQLWrapper[] = relations.length
    ? relations.flatMap((candidates) =>
        candidates.queryWithMissingInputs
          ? [
              fenceBranches
                ? sql`SELECT candidate.* FROM (${candidates.queryWithMissingInputs}) candidate OFFSET 0`
                : sql`${candidates.queryWithMissingInputs}`,
            ]
          : [
              sql`SELECT candidate.*, false AS input_incomplete FROM (${candidates.query}) candidate${branchFence}`,
              ...(candidates.missingInputs
                ? [
                    sql`SELECT candidate.*, true AS input_incomplete FROM (${candidates.missingInputs}) candidate${branchFence}`,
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
const resolvedOwnersFor = (relation?: string) => {
  const owners = relation
    ? sql`${sql.identifier(relation)}.owners`
    : sql`owners`;
  return sql`cardinality(${owners}) > 0 AND NOT EXISTS (
    SELECT 1 FROM unnest(${owners}) owner
    WHERE owner IS NULL OR NOT EXISTS (SELECT 1 FROM members member WHERE member.id = owner))`;
};
const resolvedOwners = resolvedOwnersFor();

/** An empty roster is household work; an unresolved or foreign owner remains fenced. */
const memberWorkFence = (party: LedgerPartyId | null) =>
  party === null
    ? sql`shared`
    : sql`(shared OR ((exclusive_owner IS NULL OR exclusive_owner = ${party}::uuid)
        AND ((executor = ${workExecutor.enum.agent} AND cardinality(owners) = 0) OR (
          EXISTS (SELECT 1 FROM members member WHERE member.id = ${party}::uuid)
          AND cardinality(owners) > 0
          AND cardinality(array_remove(owners, ${party}::uuid)) = 0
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
        OFFSET 0
      ) routing`;

const ownerLabels = (relation: "work" | "page") => {
  // oxlint-disable-next-line cubby/sql-parameter-shape -- The array is the selected relation's owner_codes column.
  const matches = sql`member.shortcode = ANY(${sql.identifier(relation)}.owner_codes)`;
  return sql`coalesce((SELECT jsonb_agg(jsonb_build_object('id', member.shortcode, 'name', member.name)
    ORDER BY member.name, member.shortcode)
    FROM members member WHERE ${matches}), '[]'::jsonb)`;
};

const ledgerOwnerLabels = (relation: string) => {
  const rel = sql.identifier(relation);
  // oxlint-disable-next-line cubby/sql-parameter-shape -- The array is the selected relation's owners column.
  const matches = sql`member.id = ANY(${rel}.owners)`;
  return sql`CASE
    WHEN ${rel}.shared OR (${resolvedOwnersFor(relation)}) THEN coalesce((SELECT jsonb_agg(jsonb_build_object('id', member.shortcode, 'name', member.name)
      ORDER BY member.name, member.shortcode)
      FROM members member WHERE ${rel}.shared OR (${matches})), '[]'::jsonb)
    ELSE '[]'::jsonb
  END`;
};

const MISSING_INPUTS_MESSAGE =
  "The derived-data pass still has inputs to publish.";

/** The record ledger reads only this record's declared sources. */
async function queryRecordWork(
  db: Database,
  composition: WorkQueueComposition,
  record: RecordRead,
  read: WorkQueueRead,
): Promise<WorkQueueOut> {
  const scope: WorkScope = {
    record,
    memberPartyId: read.memberPartyId,
    memberOnly: read.memberOnly,
    memberWorkOnly: read.memberWorkOnly,
  };
  const sources = composition.sources.filter(
    (source) =>
      !source.onlyInProblems &&
      (!read.memberWorkOnly || sourceCanProduceMemberWork(source)) &&
      admits(source, {}, scope),
  );
  const candidates = await candidateUnion(db, sources, scope);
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
      ${ownerLabels("work")} AS owners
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
    return hydrateWorkRow(values, declared);
  });
  const preserved = new Set(
    items.filter(
      (item, index) =>
        (read.memberOnly &&
          (item.entity === "product" || item.entity === "vendor")) ||
        byId.get(String(complete[index]?.source))?.preserveReason,
    ),
  );
  await stateRowQualities(
    db,
    items.filter((item) => !preserved.has(item)),
    record,
    (item, quality, gaps) => {
      // The aggregate includes checks other sources may route to a different
      // member. Even the total alone can disclose a change in settlement.
      if (!read.memberOnly)
        item.dataQuality = {
          status: quality.status,
          score: quality.score,
          passed: quality.passed,
          missing: quality.missing,
          exempt: quality.exempt,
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
  E extends ScoredEntity,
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
    // Keep each source's own memberships. A specialist row and a quality
    // row on the same record need not represent the same checks.
    const relevantChecks = new Set(
      item.reasonKeys.filter((key) => dataCheck.safeParse(key).success),
    );
    if (!relevantChecks.size) {
      setQuality(item, quality, undefined);
      continue;
    }
    const gaps = new Map<string, WorkQueueGap>();
    for (const gap of [...quality.gaps, ...quality.relatedGaps]) {
      const check = dataCheck.safeParse(gap.check).data;
      if (check && relevantChecks.has(check) && !gaps.has(check))
        gaps.set(check, { check, message: gap.message });
    }
    const rowGaps = [...gaps.values()];
    // External sources explain why the record has to wait.
    if (rowGaps.length && item.executor !== workExecutor.enum.external) {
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
  await mapConcurrently(groups, 2, ({ entity, rows }) =>
    stateRowQuality(db, entity, rows, record, setQuality),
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
  read: WorkQueueRead & {
    id: string;
  },
) {
  return queryRecordWork(
    db,
    composition,
    await resolveRecordRead(db, read.id),
    read,
  );
}

async function resolveRecordRead(
  db: Database,
  id: string,
): Promise<RecordRead> {
  const parsed = parseShortcode(id);
  if (!parsed) throw new Error(`Work queue record ${id} is not a shortcode`);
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
  return record;
}

type CauseRead = WorkQueueRead & {
  input: WorkCauseQueueInput;
  recordsOnly?: boolean;
  pageSummary?: boolean;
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
  const [source, reconciler, gapKind] = input.cause?.split("/") ?? [];
  return {
    view: input.view,
    memberPartyId: read.memberPartyId,
    memberOnly: read.memberOnly,
    reasons: oneOrManyValues(input.reason),
    reasonExclude: oneOrManyValues(input.reasonExclude),
    ...(source ? { cause: { source, reconciler, gapKind } } : {}),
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
  automatic: "evidence_wait",
  agent: "agent_work",
  human: "member_hold",
  external: "evidence_wait",
} as const satisfies Record<
  WorkExecutor,
  "member_hold" | "evidence_wait" | "agent_work"
>;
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
    read.memberOnly ? memberWorkFence(read.memberPartyId) : undefined,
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
  where: { source?: WorkSource; filters?: SQL; matchingReasons?: SQL },
) {
  const admitted =
    and(
      where.source === undefined ? undefined : sql`source = ${where.source.id}`,
      where.filters,
    ) ?? sql`true`;
  // A dynamic quality source computes both the executor and owner roster.
  // Inlining repeats those correlated reads for each routing predicate,
  // even before gap admission. Compute them once per admitted candidate.
  const materialization =
    where.source?.setBased &&
    where.source.carriesGaps &&
    where.source.executor === "dynamic"
      ? sql`MATERIALIZED`
      : sql`NOT MATERIALIZED`;
  return sql`WITH ${candidates.withCtes}
    work AS ${materialization} (${candidates.union}),
    routed AS NOT MATERIALIZED (
      SELECT work.*, ${causeKey} AS cause_key, ${causeWorkClass} AS work_class
      FROM (${routedWork}) work
      WHERE ${admitted}
    )
    SELECT * FROM routed WHERE input_incomplete OR (${where.matchingReasons ?? sql`true`})`;
}

const researchRecord = z.object({
  entity: z.enum(scoredEntities),
  id: z.string(),
  name: z.string(),
  gaps: z.array(z.object({ code: dataCheck, executor: workExecutor })),
});

/** Group the same member-fenced Work facts before counting or paging. */
export async function readResearchPageWith(
  db: Database,
  composition: WorkQueueComposition,
  memberPartyId: LedgerPartyId,
  input: WorkResearchInput,
  history: SQL,
  blockedProducts: SQL,
) {
  const entityFilter = input.entity ? sql`entity = ${input.entity}` : undefined;
  const sources = composition.sources.filter(
    (source) =>
      !source.onlyInProblems &&
      (!input.entity ||
        source.entity === input.entity ||
        source.entity === null) &&
      source.reasons.some(({ check }) => check !== undefined),
  );
  const candidates = await candidateUnion(db, sources, {
    memberPartyId,
    memberOnly: true,
    researchPublishedOnly: input.view === "open",
  });
  const relation = workRelation(candidates, {
    filters: and(
      entityFilter,
      sql`id IS NOT NULL AND entity = ANY(${textArrayParam(scoredEntities)})`,
      memberWorkFence(memberPartyId),
    ),
  });
  const groups =
    input.view === "open"
      ? sql`SELECT entity, id, min(name) AS name,
        jsonb_agg(jsonb_build_object('code', code, 'executor', executor)
          ORDER BY priority, code) AS gaps,
        CASE WHEN entity = ${"product"} AND id IN (${blockedProducts})
          THEN -1 ELSE min(priority) END AS priority, NULL::timestamp AS last_attempt
      FROM distinct_gaps GROUP BY entity, id`
      : sql`SELECT history.entity, history.id, history.name, '[]'::jsonb AS gaps,
        0 AS priority, history.last_attempt
      FROM (${history}) history
      WHERE NOT EXISTS (SELECT FROM distinct_gaps open
        WHERE open.entity = history.entity AND open.id = history.id)`;
  const results = await getDb(db).execute(
    sql`
    WITH ${membersCte}, candidates AS (${relation}),
    ranked_gaps AS (
      SELECT entity, id, name, executor, code, CASE executor
        WHEN ${workExecutor.enum.human} THEN 0 WHEN ${workExecutor.enum.automatic} THEN 1
        WHEN ${workExecutor.enum.agent} THEN 2 ELSE 3 END AS priority
      FROM candidates CROSS JOIN LATERAL unnest(reason_keys) AS checks(code)
      WHERE code = ANY(${textArrayParam(dataCheck.options)})
    ),
    distinct_gaps AS MATERIALIZED (
      SELECT DISTINCT ON (entity, id, code) *
      FROM ranked_gaps ORDER BY entity, id, code, priority, name
    ),
    filtered AS MATERIALIZED (
      SELECT * FROM (${groups}) records
      WHERE ${entityFilter ?? sql`true`}
        ${input.query ? sql`AND concat_ws(' ', name, id) ILIKE ${ilikeContains(input.query)}` : sql``}
    ), page AS (
      SELECT * FROM filtered
      ORDER BY priority, last_attempt DESC NULLS LAST, name, entity, id
      LIMIT ${input.pageSize} OFFSET ${input.pageIndex * input.pageSize}
    )
    SELECT totals.count, page.entity, page.id, page.name, page.gaps
    FROM (SELECT count(*)::int AS count FROM filtered) totals
    LEFT JOIN page ON true
    ORDER BY page.priority, page.last_attempt DESC NULLS LAST, page.name, page.entity, page.id
  `,
    "objects",
  );
  const items = researchRecord
    .array()
    .parse(results.filter(({ id }) => id !== null));
  return {
    totalCount: z.int().nonnegative().parse(results[0]?.count),
    items: items.map(({ gaps, ...item }) => ({
      ...item,
      gaps: gaps.map((gap): WorkResearchRow["gaps"][number] => ({
        ...gap,
        message: dataCheckMessage[gap.code],
      })),
    })),
  };
}

const causeRelation = (prepared: PreparedCause, filters: CauseFilters) =>
  workRelation(prepared, {
    source: prepared.source,
    filters: filters.filters,
    matchingReasons: filters.matchingReasons,
  });

const missingCauseCount = workCause.omit({ label: true }).extend({
  count: z.number().int().nonnegative(),
});

const causeStats = z.object({
  groups: z.array(
    workCause.omit({ label: true }).extend({
      types: workCauseQueueOutput.shape.causes.element.shape.types,
    }),
  ),
  missingGroups: z.array(missingCauseCount),
});

function countSourceCauses(prepared: PreparedCause, filters: CauseFilters) {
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
    ), missing_groups AS (
      SELECT cause_key AS key, source, cause->>'reconciler' AS reconciler,
        cause->>'gapKind' AS "gapKind", work_class AS "workClass",
        count(DISTINCT key)::int AS count
      FROM records WHERE input_incomplete
      GROUP BY cause_key, source, reconciler, "gapKind", "workClass"
    )
    SELECT jsonb_build_object(
      'groups', coalesce((SELECT jsonb_agg(to_jsonb(groups)) FROM groups), '[]'::jsonb),
      'missingGroups', coalesce((SELECT jsonb_agg(to_jsonb(missing_groups)) FROM missing_groups), '[]'::jsonb)
    )
  )`;
}

type CauseDescriptor = z.infer<typeof workCause>;
type CauseCounts = z.infer<typeof causeStats>;

// Order source families by the warm plans and the cost of their preparation.
const summaryOrder = (source: WorkSource) => {
  if (source.id === "email:email") return 7;
  if (source.id === "research:product") return 6;
  if (
    source.id === "order-source-review" ||
    source.entity === "run" ||
    source.entity === "project"
  )
    return 4;
  if (source.entity === "image") return 3;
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

function sourceCauses(
  source: WorkSource,
  input: CauseInput,
): CauseDescriptor[] {
  const reconciler = source.causeIdentity?.reconciler ?? null;
  const gapKind = source.causeIdentity?.gapKind ?? null;
  return sourceClasses(source, input)
    .map((workClass): CauseDescriptor => ({
      key: [source.id, reconciler, gapKind, workClass].join("/"),
      source: source.id,
      reconciler,
      gapKind,
      workClass,
      label: causeLabel(source, reconciler, gapKind),
      count: null,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

async function readCauseCounts(
  db: Database,
  sources: readonly WorkSource[],
  scope: WorkScope,
  filters: CauseFilters,
): Promise<(CauseCounts | null)[]> {
  const prepared = await mapConcurrently(sources, PREPARATION_READS, (source) =>
    prepareCause(db, source, scope),
  );
  if (prepared.every((candidate) => candidate === null)) return prepared;
  const counts = prepared.map((candidate) =>
    candidate ? countSourceCauses(candidate, filters) : sql`NULL`,
  );
  const result = await getDb(db).execute(
    sql`WITH ${membersCte} SELECT jsonb_build_array(${sql.join(counts, sql`, `)}) AS counts`,
    "objects",
  );
  return z.object({ counts: z.array(causeStats.nullable()) }).parse(result[0])
    .counts;
}

type WorkCoverage = WorkCauseQueueOutput["coverage"];
type SummaryPage = Pick<
  WorkCauseQueueOutput,
  "causes" | "coverage" | "nextCursor" | "partialReason" | "totalCount"
>;
type CountedCause = WorkCauseQueueOutput["causes"][number];

async function acceptSourceCauses(
  composition: WorkQueueComposition,
  result: CauseCounts | null,
  source: WorkSource,
  input: CauseInput,
  causes: CountedCause[],
  incomplete: NonNullable<WorkCoverage["incompleteSources"]>,
) {
  if (!result) {
    const diagnostics = await composition.incompleteDiagnosticSources?.();
    if (diagnostics?.some((issue) => issue.key === source.id)) {
      const descriptors = sourceCauses(source, input);
      for (const descriptor of descriptors) {
        causes.push({
          ...descriptor,
          partialReason: "incomplete_sources",
          types: [],
          actions: [],
        });
      }
    }
    return;
  }
  const groupByKey = new Map(result.groups.map((group) => [group.key, group]));
  const missingByKey = new Map(
    result.missingGroups.map((entry) => [entry.key, entry]),
  );
  const descriptorsByKey = new Map<string, CauseDescriptor>();
  for (const entry of [...result.groups, ...result.missingGroups]) {
    if (descriptorsByKey.has(entry.key)) continue;
    descriptorsByKey.set(entry.key, {
      key: entry.key,
      source: source.id,
      reconciler: entry.reconciler,
      gapKind: entry.gapKind,
      workClass: entry.workClass,
      label: causeLabel(source, entry.reconciler, entry.gapKind),
      count: null,
    });
  }
  const descriptors = [...descriptorsByKey.values()].sort((a, b) =>
    a.key.localeCompare(b.key),
  );
  for (const descriptor of descriptors) {
    const group = groupByKey.get(descriptor.key);
    const missingCount = missingByKey.get(descriptor.key)?.count ?? 0;
    const missing = missingCount > 0;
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
    if (missing)
      incomplete.push({
        source: source.id,
        label: descriptor.label,
        count: missingCount,
        message: MISSING_INPUTS_MESSAGE,
      });
  }
}

const readFingerprint = (input: CauseInput, read: CauseRead) => {
  const { cursor: _cursor, limit: _limit, ...filter } = input;
  return createHash("sha256")
    .update(
      JSON.stringify([
        filter,
        read.memberOnly,
        read.memberPartyId,
        // Preserve cursor fingerprints issued before the unused flag was removed.
        false,
      ]),
    )
    .digest("base64url");
};

const summaryCursor = jsonCursor(
  z.object({ scope: z.string(), index: z.int().positive() }),
  {
    prefix: "sources.",
    invalid: "Invalid Work summary cursor.",
  },
);

// Each set-based batch costs one statement. Other sources can run separate
// diagnostics or savepoints. Resume between batches, even on empty pages.
function summaryBatches(
  sources: WorkSource[],
  input: CauseInput,
  read: CauseRead,
) {
  const ordered = [...sources].sort(
    (a, b) => summaryOrder(a) - summaryOrder(b) || a.id.localeCompare(b.id),
  );
  const setBased = ordered.filter((s) => s.setBased);
  const batches: WorkSource[][] = [];
  for (let i = 0; i < setBased.length; i += 8)
    batches.push(setBased.slice(i, i + 8));
  for (const source of ordered) if (!source.setBased) batches.push([source]);
  if (!read.pageSummary) return { batches, nextCursor: null };
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        readFingerprint(input, read),
        batches.map((batch) => batch.map((s) => s.id)),
      ]),
    )
    .digest("base64url");
  const after = input.cursor ? summaryCursor.decode(input.cursor) : null;
  if (after && (after.scope !== scope || after.index >= batches.length))
    throw new Error(
      "This cursor belongs to another Work summary. Restart the checks.",
    );
  const start = after?.index ?? 0;
  // Finish one group of declarative sources or at most three standalone reads.
  const end = start + (batches[start]?.[0]?.setBased ? 1 : 3);
  return {
    batches: batches.slice(start, end),
    nextCursor:
      end < batches.length ? summaryCursor.encode({ scope, index: end }) : null,
  };
}

async function readCauseSummary(
  db: Database,
  composition: WorkQueueComposition,
  sources: WorkSource[],
  filters: CauseFilters,
  input: CauseInput,
  read: CauseRead,
  scope: WorkScope,
): Promise<SummaryPage> {
  const { batches, nextCursor } = summaryBatches(sources, input, read);
  const causes: CountedCause[] = [];
  const incompleteSources: NonNullable<WorkCoverage["incompleteSources"]> = [];
  const readBatch = async (batch: readonly WorkSource[]) => {
    let results: (CauseCounts | null)[];
    try {
      results = await readCauseCounts(db, batch, scope, filters);
    } catch (error) {
      if (!(error instanceof Error) || !workReadFailure(error)) throw error;
      for (const source of batch) {
        for (const descriptor of sourceCauses(source, input)) {
          causes.push({
            ...descriptor,
            partialReason: "time_budget",
            types: [],
            actions: [],
          });
        }
      }
      return;
    }
    for (const [index, source] of batch.entries()) {
      await acceptSourceCauses(
        composition,
        results[index] ?? null,
        source,
        input,
        causes,
        incompleteSources,
      );
    }
  };
  for (const batch of batches) await readBatch(batch);
  const incompleteDiagnosticSources =
    await composition.incompleteDiagnosticSources?.();
  const partial =
    causes.some((cause) => cause.count === null) ||
    incompleteSources.length > 0 ||
    !!incompleteDiagnosticSources?.length;
  return {
    causes,
    coverage: {
      incompleteSources,
      incompleteDiagnosticSources,
    },
    nextCursor,
    ...(partial ? { partialReason: "incomplete_sources" as const } : {}),
    ...(!partial && !nextCursor && !input.cursor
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
    ${input.order === "newest" ? sql`coalesce(date '2000-01-01' - (${date})::date, 2147483647)` : sql`coalesce((${date})::date, 'infinity'::date)`}, ${key}::text
  )`;
  return {
    scope,
    position,
    seek: after
      ? sql`AND ${position(sql`amount`, sql`date`, sql`page_key`)} >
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
  const order = position(sql`amount`, sql`date`, sql`page_key`);
  // Some sources use internal UUIDs as tie-breakers. Use the same public key
  // for the row and cursor so decoding the cursor cannot expose the UUID.
  const pageKey = read.memberOnly
    ? sql`CASE WHEN key ~* ${"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"}
        THEN 'work:' || md5(key) ELSE key END`
    : sql`key`;
  // Combined sources compute both kinds of row in one pass. Separate
  // sources can prune the unused UNION branch for each reader.
  const recordsMode = prepared.candidate.queryWithMissingInputs
    ? sql`MATERIALIZED`
    : sql`NOT MATERIALIZED`;
  // Count only unpublished inputs in the same fenced relation, independently
  // of the cursor. Keep coverage even if no published row can fill the page.
  const result = await getDb(db).execute(
    sql`
    WITH ${membersCte}, records AS ${recordsMode} (
      SELECT key,entity,id,name,family,executor,reason,reason_keys,shared,amount,date,cause,
        owner_codes,input_incomplete,${pageKey} AS page_key FROM (${causeRelation(prepared, filters)}) candidates
      WHERE cause_key = ${input.cause}
    ),
    page AS MATERIALIZED (
      SELECT * FROM records
      WHERE NOT input_incomplete ${seek}
      ORDER BY ${order} LIMIT ${input.limit + 1}
    )
    SELECT coverage.missing,
      page_key AS key, entity, id, name, family, executor, reason, reason_keys AS "reasonKeys", shared, amount, date::text, cause,
      ${ownerLabels("page")} AS owners
    FROM (${
      prepared.candidate.queryWithMissingInputs ||
      prepared.candidate.missingInputs
        ? sql`SELECT count(DISTINCT key)::int AS missing FROM records WHERE input_incomplete`
        : sql`SELECT 0::int AS missing`
    }) coverage
    LEFT JOIN page ON true ORDER BY ${order}`,
    "objects",
  );
  const { missing } = z
    .object({ missing: z.number().int().nonnegative() })
    .parse(result[0]);
  const rows = causePageItem
    .array()
    .parse(result.filter((row) => row.key !== null));
  const items = rows.slice(0, input.limit);
  const last = items.at(-1);
  return {
    items,
    missing,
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

type WorkAssessment = NonNullable<WorkQueueRow["assessments"]>[number];

function explainAssessment(
  row: StoredEvaluation | undefined,
  check: DataCheck,
): WorkAssessment {
  const state = row?.checks[check];
  if (state === "pass") return { check, state: "passed" };
  if (state === "not_applicable") return { check, state };
  if (state === "gap") return { check, state: "unresolved" };
  const receipt =
    state === "waived" && row?.exceptions.find((item) => item.check === check);
  if (!receipt) return { check, state: "unknown" };
  const { reason, recordedAt } = receipt;
  return {
    check,
    reason,
    recordedAt,
    state: isWaitingQualityReason(reason, check)
      ? "waiting"
      : reason === "not_issued"
        ? "confirmed_absent"
        : reason === "not_applicable"
          ? "not_applicable"
          : "excepted",
  };
}

/** One bounded evaluator batch for an opened cause. The summary and unrelated
 * sources do not read records, and the client cannot supply check names. */
async function attachAssessments(
  db: Database,
  source: WorkSource,
  items: WorkQueueRow[],
) {
  const checks = source.assessmentChecks;
  const entity = scoredEntities.find((kind) => kind === source.entity);
  if (!entity || !checks?.length || !items.length) return;
  const ids = await resolveLiveShortcodes(
    db,
    items.flatMap((item) =>
      item.entity === entity && item.id ? [item.id] : [],
    ),
    entity,
  );
  const recordIds = [...ids.values()];
  const rows = await evaluateLiveQuality(db, storedEntryFor(entity), recordIds);
  const held = await source.assessmentHolds?.(db, recordIds);
  const byCode = new Map(rows.map((row) => [row.shortcode, row]));
  for (const item of items) {
    if (item.entity !== entity || !item.id) continue;
    const row = byCode.get(item.id);
    const visible = new Set(checks);
    for (const gap of item.gaps) visible.add(gap.check);
    const code = item.id;
    item.assessments = [...visible].map((check) => {
      const assessment = explainAssessment(row, check);
      return assessment.state === "unresolved" && held?.(code, check)
        ? { check, state: "waiting" as const }
        : assessment;
    });
  }
}

function hydrateWorkRow(
  row: z.output<typeof causePageItem>,
  source?: WorkSource,
): WorkQueueRow {
  return workQueueOutSchema.shape.items.element.parse({
    ...row,
    gaps: (source?.reasons ?? []).flatMap((reason) =>
      reason.check && row.reasonKeys.includes(reason.key)
        ? [{ check: reason.check, message: reason.label }]
        : [],
    ),
    dataQuality: null,
    displayImages: [],
    link: source?.link ?? { kind: "record" },
    actions: (source?.actions ?? []).filter(
      (action) => action.scope === "item",
    ),
  });
}

const ledgerSourcesPerBatch = 8;
// Includes the interactive budget's one-second reserve for returning coverage.
// Leaves time for enrichment within the 18-second MCP read budget.
const ledgerCandidateReadBudgetMs = 14_000;
const ledgerEnrichmentReserveMs = 3_000;
const ledgerDeadlineSources = [
  "task-overdue",
  "project-missed-end",
  "expense-past-due-plan",
];

type LedgerRead = Pick<WorkLedgerInput, "id" | "query"> & {
  memberPartyId: LedgerPartyId;
  priorities: SQL;
  day: string;
  limit: number;
  after?: { tier: number; score: number; key: string };
  productResearch?: {
    checks: readonly string[];
    ctes: readonly WorkCte[];
    acquisition: (productId: SQL) => SQL;
    observedAt: Date;
  };
};

const ledgerCandidateRow = causePageItem.extend({
  source: z.string(),
  urgent: z.boolean(),
  check: z.string(),
  createdDay: z.string().nullable(),
  tier: z.int(),
  score: z.number(),
  waitingDays: z.int().nonnegative(),
  ageDays: z.int().nonnegative().nullable(),
  fixableWeight: z.number().nonnegative(),
  historicalRepair: z.boolean(),
  productResearch: z.boolean(),
  itemizedDays: z.int().nonnegative().nullable(),
  rankAmount: z.number().nullable(),
});

const ledgerCheckWeights = JSON.stringify(
  Object.fromEntries(
    dataCheck.options.map((check) => [
      `${dataCheckEntity[check]}:${check}`,
      dataCheckWeight[check],
    ]),
  ),
);

function ledgerBatches(sources: readonly WorkSource[]) {
  // Keep a record type's declarations together so a specialist and the
  // corresponding quality or waiting row are deduplicated before paging.
  const byEntity = new Map<WorkSource["entity"], WorkSource[]>();
  for (const source of sources) {
    const group = byEntity.get(source.entity) ?? [];
    group.push(source);
    byEntity.set(source.entity, group);
  }
  const batches: WorkSource[][] = [];
  let batch: WorkSource[] = [];
  for (const group of byEntity.values()) {
    if (batch.length && batch.length + group.length > ledgerSourcesPerBatch) {
      batches.push(batch);
      batch = [];
    }
    batch.push(...group);
  }
  if (batch.length) batches.push(batch);
  // Read batches holding deadline sources first so urgent rows do not queue
  // behind slower non-deadline batches when concurrency slots saturate.
  const deadlineBatches: WorkSource[][] = [];
  const otherBatches: WorkSource[][] = [];
  for (const group of batches) {
    if (group.some((source) => ledgerDeadlineSources.includes(source.id)))
      deadlineBatches.push(group);
    else otherBatches.push(group);
  }
  return [...deadlineBatches, ...otherBatches];
}

const ledgerPriorityRow = z.object({
  shortcode: z.string(),
  check: z.string().nullable(),
  mode: z.string(),
});
type LedgerPriorityRow = z.output<typeof ledgerPriorityRow>;

async function readLedgerBatch(
  db: Database,
  composition: WorkQueueComposition,
  sources: readonly WorkSource[],
  scope: WorkScope,
  read: LedgerRead,
  resolvedPriorities?: readonly LedgerPriorityRow[],
) {
  const productResearch = sources.some(({ entity }) => entity === "product")
    ? read.productResearch
    : undefined;
  const prepared = await candidateUnion(
    db,
    sources,
    scope,
    1,
    productResearch?.ctes,
    true,
  );
  const bySource = new Map(sources.map((source) => [source.id, source]));
  const fencedWhere = and(
    sql`entity IS NOT NULL AND id IS NOT NULL`,
    scope.record
      ? sql`entity = ${scope.record.entity} AND id = ${scope.record.id}`
      : undefined,
    memberWorkFence(read.memberPartyId),
    read.query
      ? sql`concat_ws(' ', name, reason, id, entity, array_to_string(reason_keys, ' ')) ILIKE ${ilikeContains(read.query)}`
      : undefined,
  );
  const deferralWhere = and(
    ...composition.deferrals.map((deferral) => sql`NOT (${deferral})`),
  );
  // Fence each branch via OFFSET 0 so correlated owner/shared subqueries never
  // inline into member fencing, and isolate deferrals from the UNION ALL.
  const recordsQuery = sql`SELECT row_number() OVER () AS record_num, work.*
        FROM (
          SELECT source, key, entity, id, name, family, executor, reason, reason_keys,
            owners, shared, amount, cause, date, input_incomplete
          FROM (${prepared.union}) work
          WHERE ${fencedWhere}
          ${deferralWhere ? sql`OFFSET 0` : sql``}
        ) work
        WHERE ${deferralWhere ?? sql`true`}`;
  const aliases = Object.fromEntries(
    sources.flatMap((source) =>
      source.reasons.flatMap(({ key, check }) => {
        const canonical = source.outcomeCheck ?? check;
        return canonical && canonical !== key
          ? [[source.id + ":" + key, canonical]]
          : [];
      }),
    ),
  );
  const position = sql`(tier, -score, (id || ':' || outcome_check) COLLATE "C")`;
  const seek = read.after
    ? sql`WHERE ${position} > (${read.after.tier}::int, ${-read.after.score}::float8, ${read.after.key}::text COLLATE "C")`
    : sql``;
  const productResearchCheck = productResearch
    ? sql`entity = ${entitySchema.enum.product} AND outcome_check = ANY(${textArrayParam(productResearch.checks)})`
    : sql`false`;
  const hasPriorities =
    resolvedPriorities === undefined || resolvedPriorities.length > 0;
  const priorityModesCte =
    resolvedPriorities === undefined
      ? sql`priority_modes AS MATERIALIZED (${read.priorities}),`
      : resolvedPriorities.length > 0
        ? sql`priority_modes AS MATERIALIZED (
            SELECT shortcode, "check", mode
            FROM jsonb_to_recordset(${JSON.stringify(resolvedPriorities)}::jsonb)
              AS p(shortcode text, "check" text, mode text)
          ),`
        : sql``;
  const acquisitionCtes = productResearch
    ? sql`
      product_rank AS MATERIALIZED (
        SELECT target.id, acquisition.*
        FROM (
          SELECT DISTINCT o.id, ri.entity_id
          FROM outcomes o
          JOIN record_identities ri ON ri.id = o.id
          WHERE o.product_research
        ) target
        CROSS JOIN LATERAL (${productResearch.acquisition(sql`target.entity_id`)}) acquisition
      ),`
    : sql``;
  const elapsedDays = (since: SQL) =>
    productResearch
      ? sql`greatest(0, floor(extract(epoch FROM (
          (${productResearch.observedAt.toISOString()}::timestamptz AT TIME ZONE 'UTC') - ${since}
        )) / 86400)::int)`
      : sql`0`;
  // Each type returns enough results to fill the merged page. Keep ranking
  // rows narrow and resolve Entity timestamps by shortcode index rather than
  // scanning Entity or computing owner labels before the per-type LIMIT.
  const result = await getDb(db).execute(
    sql`WITH ${membersCte}, ${prepared.withCtes} records AS MATERIALIZED (${recordsQuery}),
    ${priorityModesCte}
    outcomes AS MATERIALIZED (
      SELECT DISTINCT ON (entity, id, outcome_check)
        record_num, entity, id, executor, amount, date, outcome_check,
        source = ANY(${textArrayParam(ledgerDeadlineSources)}) AS urgent,
        ${productResearchCheck} AS product_research
      FROM (
        SELECT record_num, entity, id, source, key, executor, amount, date,
          coalesce(${JSON.stringify(aliases)}::jsonb ->> (source || ':' || reason_key), reason_key) AS outcome_check
        FROM records CROSS JOIN LATERAL unnest(reason_keys) AS keys(reason_key)
        WHERE NOT input_incomplete
      ) expanded
      ORDER BY entity, id, outcome_check,
        (executor = ${workExecutor.enum.external}), source, key
    ),
    record_identities AS MATERIALIZED (
      SELECT e.id AS entity_id, e.shortcode AS id, e."createdAt"
      FROM "Entity" e
      WHERE e.shortcode = ANY(ARRAY(SELECT DISTINCT id FROM outcomes))
    ),
    ${acquisitionCtes}
    signals AS (
      SELECT outcomes.*, ${householdDaySql(sql`record_identity."createdAt"`)} AS created_day,
        ${hasPriorities ? sql`coalesce(direct.mode, inherited.mode)` : sql`NULL::text`} AS priority_mode,
        ${
          productResearch
            ? sql`acquisition."latestItemization" AS latest_itemization,
          CASE WHEN outcomes.product_research THEN coalesce(acquisition."latestItemization", record_identity."createdAt") END AS research_wait_since,
          acquisition."latestPurchaseDate" AS latest_purchase_date,
          acquisition."maxCostMinor"::float8 / 100 AS max_line_amount`
            : sql`NULL::timestamp AS latest_itemization, NULL::timestamp AS research_wait_since,
          NULL::date AS latest_purchase_date, NULL::float8 AS max_line_amount`
        }
      FROM outcomes
      LEFT JOIN record_identities record_identity ON record_identity.id = outcomes.id
      ${productResearch ? sql`LEFT JOIN product_rank acquisition ON acquisition.id = outcomes.id AND outcomes.product_research` : sql``}
      ${
        hasPriorities
          ? sql`LEFT JOIN priority_modes direct
              ON direct.shortcode = outcomes.id AND direct."check" = outcomes.outcome_check
            LEFT JOIN priority_modes inherited
              ON inherited.shortcode = outcomes.id AND inherited."check" IS NULL`
          : sql``
      }
    ),
    facts AS (
      SELECT signals.*,
        CASE WHEN product_research THEN ${elapsedDays(sql`research_wait_since`)}
             ELSE greatest(0, ${read.day}::date - CASE WHEN urgent THEN date ELSE created_day END) END AS waiting_days,
        CASE WHEN latest_itemization IS NOT NULL THEN ${elapsedDays(sql`latest_itemization`)} END AS itemized_days,
        CASE WHEN product_research AND latest_purchase_date IS NOT NULL
             THEN greatest(0, ${read.day}::date - latest_purchase_date)
             WHEN entity = ${entitySchema.enum.purchase} AND date IS NOT NULL
             THEN greatest(0, ${read.day}::date - date) END AS age_days,
        CASE WHEN product_research THEN max_line_amount ELSE amount END AS rank_amount,
        coalesce(entity = ${entitySchema.enum.purchase} AND outcome_check = ${dataCheck.enum.purchase_itemization}
          AND date < ${read.day}::date - ${PURCHASE_REPAIR_RECENT_DAYS}::int, false) AS historical_repair
      FROM signals
    ),
    components AS (
      SELECT facts.*,
        CASE WHEN outcome_check = ${dataCheck.enum.inventory_verified} THEN 3
             WHEN executor = ${workExecutor.enum.external} THEN 2
             WHEN historical_repair THEN 1 ELSE 0 END AS tier,
        CASE WHEN executor = ${workExecutor.enum.external}
               OR outcome_check = ${dataCheck.enum.inventory_verified} THEN 0
             ELSE coalesce((${ledgerCheckWeights}::jsonb ->> (entity || ':' || outcome_check))::int, 0)
        END AS fixable_weight
      FROM facts
    ),
    scored AS (
      SELECT components.*, ${priorityScoreSql({
        waitingDays: sql`waiting_days`,
        ageDays: sql`age_days`,
        amount: sql`rank_amount`,
        fixableWeight: sql`fixable_weight`,
        urgent: sql`urgent`,
        boosted: sql`priority_mode = ${workPriorityMode.enum.boost}`,
      })} AS score
      FROM components
    ),
    page AS MATERIALIZED (
      SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY entity ORDER BY ${position}) AS window_position
        FROM scored ${seek}
      ) ranked
      WHERE window_position <= ${read.limit}
    )
    SELECT
      ARRAY(SELECT DISTINCT source FROM records WHERE input_incomplete ORDER BY source) AS "missingSources",
      coalesce((SELECT jsonb_agg(to_jsonb(selected)) FROM (
        SELECT rec.source, rec.key, page.entity, page.id, rec.name, rec.family, page.executor,
          rec.reason, rec.reason_keys AS "reasonKeys", rec.shared, page.amount, page.date::text,
          rec.cause, page.urgent, page.created_day::text AS "createdDay",
          page.waiting_days AS "waitingDays", page.age_days AS "ageDays",
          page.fixable_weight AS "fixableWeight", page.tier, page.score,
          page.historical_repair AS "historicalRepair", page.product_research AS "productResearch",
          page.itemized_days AS "itemizedDays", page.rank_amount AS "rankAmount",
          page.outcome_check AS "check", ${ledgerOwnerLabels("rec")} AS owners
        FROM page
        JOIN records rec ON rec.record_num = page.record_num
      ) selected), '[]'::jsonb) AS candidates`,
    "objects",
  );
  const { candidates, missingSources } = z
    .object({
      candidates: z.array(ledgerCandidateRow),
      missingSources: z.array(z.string()),
    })
    .parse(result[0]);
  return {
    candidates: candidates.map(
      ({
        source,
        urgent,
        check,
        createdDay,
        tier,
        score,
        waitingDays,
        ageDays,
        fixableWeight,
        historicalRepair,
        productResearch,
        itemizedDays,
        rankAmount,
        ...row
      }) => ({
        item: hydrateWorkRow(row, bySource.get(source)),
        urgent,
        check,
        createdDay,
        tier,
        score,
        waitingDays,
        ageDays,
        fixableWeight,
        historicalRepair,
        productResearch,
        itemizedDays,
        rankAmount,
        preserveReason: bySource.get(source)?.preserveReason ?? false,
      }),
    ),
    partial: missingSources.map(
      (source) =>
        `${bySource.get(source)?.inputLabel ?? source}. ${MISSING_INPUTS_MESSAGE}`,
    ),
  };
}

/** Candidate reads reuse Work's evidence visibility, member routing and deferrals. */
export async function readLedgerCandidatesWith(
  db: Database,
  composition: WorkQueueComposition,
  read: LedgerRead,
) {
  const record = read.id ? await resolveRecordRead(db, read.id) : undefined;
  const scope: WorkScope = {
    record,
    memberOnly: true,
    memberPartyId: read.memberPartyId,
    ledger: !record,
  };
  const sources = composition.sources.filter(
    (source) =>
      !source.onlyInProblems &&
      !source.omitFromLedger &&
      (source.entity !== null || source.mixedRecordSource) &&
      admits(source, {}, scope),
  );
  const plannedBatches = ledgerBatches(sources);
  const timedOut = (unreadSources: readonly WorkSource[]) => ({
    candidates: [],
    partial: unreadSources.map(
      (source) => `${source.inputLabel ?? source.id} did not load in time.`,
    ),
  });
  const batches = plannedBatches.length
    ? await withOperationReadBudget(
        true,
        ledgerCandidateReadBudgetMs,
        async () => {
          let resolvedPriorities: LedgerPriorityRow[] | undefined;
          if (plannedBatches.length > 1) {
            if (interactiveStatementTimeoutMs() === 1) {
              return [timedOut(sources)];
            }
            try {
              resolvedPriorities = ledgerPriorityRow
                .array()
                .parse(
                  await getDb(db).execute(
                    sql`SELECT shortcode, "check", mode FROM (${read.priorities}) priorities`,
                    "objects",
                  ),
                );
            } catch (error) {
              if (!(error instanceof Error) || !workReadFailure(error))
                throw error;
              return [timedOut(sources)];
            }
          }
          return mapConcurrently(plannedBatches, 3, async (batch) => {
            // The statement timeout clamps expired deadlines to 1 ms.
            if (interactiveStatementTimeoutMs() !== 1) {
              try {
                return await readLedgerBatch(
                  db,
                  composition,
                  batch,
                  scope,
                  read,
                  resolvedPriorities,
                );
              } catch (error) {
                if (!(error instanceof Error) || !workReadFailure(error))
                  throw error;
              }
            }
            return timedOut(batch);
          });
        },
        ledgerEnrichmentReserveMs,
      )
    : [];
  const bySource = new Map(sources.map((source) => [source.id, source]));
  return {
    candidates: batches.flatMap((batch) => batch.candidates),
    partial: [
      ...batches.flatMap((batch) => batch.partial),
      ...((await composition.incompleteDiagnosticSources?.()) ?? [])
        .filter(({ key }) => bySource.has(key))
        .map(
          ({ key, state }) =>
            `${bySource.get(key)?.inputLabel ?? key}: ${state}.`,
        ),
    ],
  };
}

async function hydrateCausePage(
  db: Database,
  source: WorkSource,
  rows: z.output<typeof causePageItem>[],
  memberOnly: boolean,
) {
  const items = rows.map((row) => hydrateWorkRow(row, source));
  // Household assessments can include evidence outside the member's scope.
  // Catalog candidates already carry exactly the admitted check keys.
  if (
    memberOnly &&
    source.carriesGaps &&
    (source.entity === "product" || source.entity === "vendor")
  ) {
    for (const item of items)
      item.assessments = item.gaps.map(({ check }) => ({
        check,
        state: source.id.startsWith("waiting:") ? "waiting" : "unresolved",
      }));
  } else await attachAssessments(db, source, items);
  if (!memberOnly) await attachDisplayImages(db, items);
  return items;
}

const emptyCauseRead = (): WorkCauseQueueOutput => ({
  causes: [],
  items: [],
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
  // A reason-only diagnostic cannot produce a record. Running it here
  // can report an unrelated timeout as missing coverage for record checks.
  // Keep the SQL fence too: mixed sources can still emit non-record rows.
  const matching = composition.sources.filter(
    (source) =>
      (!read.recordsOnly ||
        source.entity !== null ||
        source.mixedRecordSource) &&
      admitCause(source, input, scope),
  );
  if (input.cause) {
    const [matched] = matching;
    if (!matched) return emptyCauseRead();
    const source = await prepareCause(db, matched, scope);
    if (!source) {
      const result = emptyCauseRead();
      const issues = (
        await composition.incompleteDiagnosticSources?.()
      )?.filter((issue) => issue.key === matched.id);
      if (issues?.length) {
        result.partialReason = "incomplete_sources";
        result.coverage.incompleteDiagnosticSources = issues;
      }
      return result;
    }
    const page = await selectCausePage(db, source, filters, input, read);
    const result = emptyCauseRead();
    if (page.missing) {
      result.partialReason = "incomplete_sources";
      result.coverage.incompleteSources = [
        {
          source: matched.id,
          label: causeLabel(
            matched,
            scope.cause?.reconciler || null,
            scope.cause?.gapKind || null,
          ),
          count: page.missing,
          message: MISSING_INPUTS_MESSAGE,
        },
      ];
    }
    return {
      ...result,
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
    ...(await readCauseSummary(
      db,
      composition,
      matching,
      filters,
      input,
      read,
      scope,
    )),
  };
}
