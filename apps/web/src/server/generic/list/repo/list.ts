/**
 * The one list module every repository composes: the declared stored-filter
 * predicates (`declaredFilterPredicates`) and the per-entity list scaffold
 * (`listScaffold`) that binds them with the data-quality filters, audit
 * dates, lexical search, the generated sort roster and paging.
 */
import { scoredEntities } from "@cubby/schemas/data-quality";
import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { PHASE_GROUPING_KEY } from "@cubby/schemas/entity-definitions/definition-constants";
import {
  buildFiltersFromManifest,
  filterGetterFromColumnFilters,
} from "@cubby/schemas/entity-definitions/list-filters";
import type { DetailBreadcrumb } from "@cubby/schemas/entity-detail-summary";
import {
  generatedEntityListFields,
  type GeneratedListScopeKey,
  type GeneratedListScopeTarget,
  type GeneratedRowSet,
} from "@cubby/schemas/entity-list-fields";
import {
  entityManifest,
  entityMembership,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import type {
  GeneratedGroupChoice,
  GeneratedPhase,
} from "@cubby/schemas/entity-projection-types";
import { generatedEntitySort } from "@cubby/schemas/entity-sort";
import { entitySummary } from "@cubby/schemas/entity-summary";
import type {
  FilterOptionItem,
  FilterOptionsInput,
} from "@cubby/schemas/filter-options";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  buildTakeSkip,
  type ListBatch,
  listGroupByDimensionsSchema,
  type ListGroupFold,
  type ListGroupMargin,
  type ListGroupMetric,
  type ListGroupMembership,
  type ListGroupSummary,
  type ListGroupBy,
  type ListNesting,
  listNestingSchema,
  listResultMembership,
  type PaginationParams,
  presenceFilter,
  type SortParams,
} from "@cubby/schemas/pagination";
import { searchableEntities } from "@cubby/schemas/search";
import { minorToMoney } from "@cubby/schemas/values/money";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import {
  type AnyColumn,
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  getTableName,
  inArray,
  type InferSelectModel,
  isNull,
  or,
  SQL,
  sql,
} from "drizzle-orm";
import type { PgColumn, PgAsyncSelect, PgTable } from "drizzle-orm/pg-core";
import { chunk, uniq } from "es-toolkit";
import { z } from "zod";

import type { ListFacet } from "~/contracts/entity-list.contract";
import { generatedEntityFilterCodecs } from "~/entity/generated/entity-filter-codecs.gen";
import { listEntities } from "~/entity/generated/entity-read-keys.gen";
import type { ListEntity } from "~/entity/model/list-contracts";
import type { ListReadRow } from "~/entity/model/list-read-fields";
import type { Database, DrizzleTransaction } from "~/server/db";
import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditDateWhereConditions,
  buildOrderBy,
  buildSearchConditions,
  countWhere,
  countWhereQuery,
  executeListQueryWithCount,
  householdDaySql,
  type ListReadIntent,
  shortcodeSetCondition,
  executeListQueryWithoutCount,
} from "~/server/db/helpers/query";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { createAppError } from "~/server/errors/app-error";
import { parseInput } from "~/server/errors/parse-input";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import type { QualityReadContext } from "~/server/generic/data-quality/repo/registry";
import {
  dataQualityFilterPredicates,
  dataQualitySortResolver,
} from "~/server/generic/data-quality/repo/sql";
import {
  loadStoredDerived,
  storedFieldAvailableSql,
  type PageStoredMeta,
} from "~/server/generic/derived/repo/read";
import type {
  FieldReadContext,
  PageFieldReadContexts,
} from "~/server/generic/derived/repo/read-context";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";
import { relatedWhereConditions } from "~/server/generic/entity-links/repo/related-view";
import type { EvidenceLoader } from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import type { ListProjection } from "~/server/generic/list/repo/list-contracts";
import type { RepositoryReadSchema } from "~/server/generic/list/repo/list-read-schema";
import { withPageFields } from "~/server/generic/list/repo/page-fields";
import { compileReadDemand } from "~/server/generic/list/repo/read-demand";
import {
  lexicalEligibility,
  lexicalRelevance,
} from "~/server/generic/search/repo/search-lexical";
import type { SearchReadPort } from "~/server/generic/search/repo/search-read-port";
import {
  traceListPageWithCount,
  withListReadTracing,
} from "~/server/observability/list-read-tracing";

import {
  type DeclaredFilterDescriptor,
  descriptorValueKeys,
  type FilterColumn,
  isHierarchyEntity,
} from "./declared-filters";
import { compileEvidenceMetrics } from "./evidence-metrics";
import {
  type DerivedSqlArg,
  type AnyDerivedSql,
  derivedFieldsOf,
  derivedOrderBy,
  projectedReferenceColumn,
  derivedPrepare,
  derivedValueMatch,
  declaredRollup,
  declaredRollupTotalJoin,
  declaredInheritanceSources,
  declaredRollups,
  type RollupTotalJoin,
  declaredResultProjections,
  derivedSelectSql,
  derivedProjectedByBinding,
  derivedValueSql,
  derivedSetGroupSql,
  groupSql,
  type ListGroupSql,
  listComposedValue,
  listMetricSql,
  storedFieldValueSql,
  listFilterValues,
  type ListFilterValues,
  ListContext,
  ListPreparationScope,
  type ListPrepare,
  listPrepare,
  type ListReader,
  relatedExistsSql,
  type AnyRowsSql,
  rowSetSql,
  rowsPrepare,
  type RowsSqlArg,
} from "./field-compiler";
import { groupOrderBy, readGroupedQuery } from "./grouped-query";
import { listBatchSummary } from "./list-batch-summary";
import {
  listReadPlan,
  selectedListProjection,
  type ListPagePrefetch,
  type ListReadOptions,
} from "./list-projection";
import {
  descriptorsFor,
  fieldModelFor,
  storedColumn,
  descriptorResultKey,
  descriptorAvailabilitySql,
  declaredFilterPredicates,
  prepareReferenceFilters,
} from "./predicate-compiler";
const totalFlagsSchema = z.record(
  z.string(),
  z.union([z.number(), z.boolean(), z.null()]),
);
const FACET_ROW_RANGE = 0;
const FACET_ROW_VALUE = 1;
const FACET_ROW_UNRESOLVED = 2;
const facetUnionRowSchema = z.object({
  position: z.coerce.number().int(),
  rowKind: z.coerce.number().int(),
  value: z.string().nullable(),
  count: z.coerce.number().int().nullable(),
  minVal: z.string().nullable(),
  maxVal: z.string().nullable(),
});

type PlannedFacet = {
  position: number;
  descriptorId: string;
  descriptor: DeclaredFilterDescriptor;
  kind: "range" | "values";
  hasUnknown: boolean;
};

function assembleFacetResults(
  planned: readonly PlannedFacet[],
  parsedRows: readonly z.infer<typeof facetUnionRowSchema>[],
): ListFacet[] {
  const rangesByPos = new Map<
    number,
    { min: string | null; max: string | null }
  >();
  const valuesByPos = new Map<
    number,
    Array<{ value: string | null; count: number }>
  >();
  const unresolvedByPos = new Map<number, number>();
  for (const row of parsedRows) {
    if (row.rowKind === FACET_ROW_RANGE) {
      rangesByPos.set(row.position, {
        min: row.minVal,
        max: row.maxVal,
      });
    } else if (row.rowKind === FACET_ROW_UNRESOLVED) {
      unresolvedByPos.set(row.position, row.count ?? 0);
    } else {
      const list = valuesByPos.get(row.position);
      const entry = { value: row.value, count: row.count ?? 0 };
      if (list) list.push(entry);
      else valuesByPos.set(row.position, [entry]);
    }
  }
  return planned.map((entry): ListFacet => {
    const unresolvedCount = entry.hasUnknown
      ? (unresolvedByPos.get(entry.position) ?? 0)
      : undefined;
    if (entry.kind === "range") {
      const bounds = rangesByPos.get(entry.position);
      return {
        id: entry.descriptorId,
        kind: "range",
        min: bounds?.min ?? null,
        max: bounds?.max ?? null,
        ...(unresolvedCount === undefined ? {} : { unresolvedCount }),
      };
    }
    const rows = valuesByPos.get(entry.position) ?? [];
    return {
      id: entry.descriptorId,
      kind: "values",
      ...(unresolvedCount === undefined ? {} : { unresolvedCount }),
      options: rows.flatMap(({ value: key, count }) =>
        key !== null
          ? [{ value: key, count }]
          : entry.descriptor.nullable
            ? [{ value: FILTER_NONE, count }]
            : [],
      ),
    };
  });
}

export {
  declaredFilterPredicates,
  rowSetFilterKeys,
} from "./predicate-compiler";

/**
 * The three boilerplate calls every entity list where-builder repeats —
 * `buildSearchConditions` + `declaredFilterPredicates`, `buildOrderBy` off the
 * generated sort roster, and `buildTakeSkip` — composed once per entity.
 *
 * A repository (`defineRepository`) keeps its own joins, cross-entity
 * subqueries, `readIntent` branches and row mappers, and only swaps in these
 * three calls. Every filter predicate is declared; `where` takes none by hand.
 */
/** Entities with a declared sort roster — the only ones `orderBy` can serve. */
type SortableEntity = keyof typeof generatedEntitySort;

/**
 * A list's ORDER BY options. Field order compiles from the declaration (stored
 * columns, `model.derived`, `related:<view>`, the quality score), so a
 * repository supplies only a group and its domain tie-breaker.
 */
interface ListOrderByOpts {
  tieBreaker?: SQL;
}

/** The already-built clauses a list's row query applies. */
export interface ListPage {
  where: SQL | undefined;
  orderBy: SQL[];
  limit: number;
  offset: number;
}

interface ListRequest<Filters extends object> {
  filters: Filters;
  sorts: SortParams[];
  pagination: PaginationParams;
  /** Existing callers retain exact counts; browser rosters may select one extra row. */
  includeCount?: boolean;
  /** Internal narrow readers can omit list-level contributor summaries. */
  includeMetrics?: boolean;
  /** Whole-filtered-set totals (`totalSummary`); opt-in, defaults to false. */
  includeTotals?: boolean;
  readIntent?: ListReadIntent;
  projection?: ListProjection;
  /** Who reads and the clients loaders may call (`context.reader`). */
  reader?: ListReader;
}

/** What a list request reads, so `scaffold.context` prepares only that. */
export interface ListContextRequest<Filters extends object> {
  includeMetrics?: boolean;
  includeTotals?: boolean;
  preparation?: ListPreparationScope;
  filters: Filters;
  sorts?: readonly SortParams[];
  readIntent?: ListReadIntent;
  projection?: ListProjection;
}

interface ListHydration<Row, Out> {
  /** Public envelope facts to load alongside the row value bindings. */
  envelopeFields?: ListProjection;
  physicalColumns?: ReadonlySet<string>;
  storedKeys?: readonly string[];
  hydrate: (
    rows: Row[],
    projection: ListProjection,
    context: ListContext,
    prefetched?: ListPagePrefetch,
  ) => Promise<Out[]> | Out[];
  /** Start the page's id-only hydration loads; see `listReadPlan.prefetch`. */
  prefetch?: (
    ids: readonly string[],
    projection: ListProjection,
    stored?: Promise<PageStoredMeta>,
  ) => ListPagePrefetch;
  /** A context the repository already built for its own where-builder. */
  context?: ListContext;
  where?: SQL | undefined;
  tieBreaker?: SQL;
  orderBy?: SQL[];
  /** Joined lists can share a count/footer aggregate over their own FROM. */
  count?: () => Promise<number>;
  /**
   * The joins `where` reads beyond the root table, for the group summary
   * query; required with `count` when the list can group.
   */
  joins?: (query: PgAsyncSelect) => PgAsyncSelect;
}

type ListSpec<Row, Out> = ListHydration<Row, Out> & ListSelection<Row>;
type ListSelection<Row> =
  | {
      /**
       * A plain-select projection with the same root FROM as count. Omit for
       * stored columns. Relational queries belong in `load`, never here.
       */
      select?: (page: ListPage, projection: ListProjection) => Promise<Row[]>;
      /** Internal: embeds `countExpr` into the same statement as `select`. */
      selectWithCount?: (
        page: ListPage,
        projection: ListProjection,
        countExpr: SQL<number>,
      ) => Promise<{ rows: Row[]; total: number | undefined }>;
      /** Internal: true when `select` was built by `readRows` and honors `page.limit`/`page.offset`. */
      scaffoldPagination?: true;
      load?: never;
    }
  | {
      select?: never;
      selectWithCount?: never;
      scaffoldPagination?: never;
      /**
       * Enrich only the selected IDs. The scaffold owns filtering, sorting and
       * pagination in a plain FROM context, and restores page order afterward.
       */
      load: (
        where: SQL,
        projection: ListProjection,
      ) => Promise<Array<Row & { id: string }>>;
    };

const isSearchableEntity = entityMembership(searchableEntities).has;
const isScoredEntity = entityMembership(scoredEntities).has;
const listSearchSchema = z
  .object({ searchQuery: z.string().trim().min(1).max(100).optional() })
  .passthrough();
const listIdsSchema = z
  .object({ ids: z.array(z.string()).optional() })
  .passthrough();
/** Shared by scaffold lists and repositories with a custom WHERE builder. */
const listIdsCondition = (shortcode: AnyColumn, filters: unknown) =>
  shortcodeSetCondition(sql`${shortcode}`, listIdsSchema.parse(filters).ids);

const listNestingCarrier = z
  .object({ nesting: listNestingSchema.optional() })
  .passthrough();
/**
 * The kernel's `filters.nesting` scope (`parseNesting`), carried beside the
 * entity's own filters like `ids`. Where-builders ignore it; `list` applies it.
 */
const listNestingFromFilters = (filters: unknown): ListNesting =>
  listNestingCarrier.parse(filters).nesting ?? { scope: "flat" };

const listFoldCarrier = z
  .object({
    foldGroups: z.boolean().optional(),
    foldGroupLeaderId: z.string().min(1).optional(),
  })
  .passthrough();
const listFoldFromFilters = (filters: unknown) =>
  listFoldCarrier.parse(filters);

/**
 * Opt-in sibling folding supplied by an entity's own repository (Product
 * groups). Flat reads never invoke this.
 */
export interface ListFoldConfig {
  /** Join the catalog/maker tables needed to compute fold keys and facts. */
  joins: (query: PgAsyncSelect, alias: string) => PgAsyncSelect;
  partitionBrand: (alias: string) => SQL;
  partitionKey: (alias: string) => SQL;
  sizeDiffFields: (alias: string) => readonly SQL[];
  nonSizeDiffFields: (alias: string) => readonly SQL[];
  /** Restrict a flat read to the live members of the group led by `leaderCode`. */
  membersWhere: (
    db: Database | DrizzleTransaction,
    leaderCode: string,
  ) => Promise<SQL | null>;
  /** Short differing fact labels for a group's expanded member rows. */
  memberDiffs: (
    db: Database | DrizzleTransaction,
    ids: readonly string[],
  ) => Promise<ReadonlyMap<string, string>>;
}

const foldedLeaderRowSchema = z.object({
  id: z.string(),
  memberCount: z.number().int().positive(),
  isSizesOnly: z.boolean(),
  total: z.number().int().nonnegative().nullable(),
});
const listTreeBatchSchema = z
  .object({
    by: z.string(),
    when: z.array(
      z.object({
        id: z.string(),
        value: z.union([z.string(), z.array(z.string())]),
      }),
    ),
  })
  .nullable();
type ListTreeBatch = NonNullable<z.infer<typeof listTreeBatchSchema>>;
const listBatchRowSchema = z.object({
  value: z.string(),
  phase: z.string().nullable(),
  state: z.string().nullable(),
  count: z.number().int(),
  latest: z.string().nullable(),
});
const listResultMembershipCarrier = z
  .object({ resultMembership: listResultMembership.optional() })
  .passthrough();
const listRowIdSchema = z.object({ id: z.string() });
const selectionCursorSchema = z
  .object({
    after: z.string().min(1),
    fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
  })
  .strict();
const selectionPageSchema = z.object({
  ids: z.array(z.string()),
  totalCount: z.number().int().nonnegative(),
  fingerprint: z.string(),
});

const listGroupByCarrier = z
  .object({ groupBy: listGroupByDimensionsSchema.optional() })
  .passthrough();
const listGroupByFromFilters = (filters: unknown): ListGroupBy[] =>
  listGroupByCarrier.parse(filters).groupBy ?? [];

/** Carries the validated ordered dimensions beside the entity filters. */
export const withListGroupBy = <Filters extends object>(
  filters: Filters,
  groupBy: readonly ListGroupBy[] | undefined,
): Filters =>
  groupBy === undefined ? filters : Object.assign({}, filters, { groupBy });

/** Prepared row sets must materialize dimensions read by grouping too. */
export const rowSetIsGrouped = (
  entity: Entity,
  filters: ListFilterValues,
  rows: string,
  terminal: string,
): boolean => {
  const choices: readonly GeneratedGroupChoice[] =
    generatedEntityListFields[entity].grouping;
  return listGroupByFromFilters(filters).some(({ key }) => {
    const value = choices.find((choice) => choice.key === key)?.value;
    return (
      value?.kind === "rowRecord" &&
      value.rows === rows &&
      value.path === `${rows}.${terminal}`
    );
  });
};

const searchQueryFromFilters = <Filters extends object>(
  filters: Filters | undefined,
) => listSearchSchema.parse(filters ?? {}).searchQuery;

/**
 * The list a related scope (`presentation.list.scopes`) nests: its prepared
 * data for the nested filter record, and the live records that record
 * selects.
 */
export interface NestedListScaffold<T extends Entity> {
  readonly entity: T;
  context(
    db: Database | DrizzleTransaction,
    request: ListContextRequest<ListFilterValues>,
  ): Promise<ListContext>;
  matchingIds(
    filters: ListFilterValues,
    options: { context: ListContext; membership?: "certain" | "possible" },
  ): SQL;
  hasResultFilters(filters: ListFilterValues): boolean;
}

/**
 * The target list of every related scope the entity declares, read when a
 * request first sets the scope: the target's repository may import this
 * one's, so its scaffold need not exist yet when this one is built.
 */
type ScopesArg<E extends Entity> = {
  readonly [K in GeneratedListScopeKey<E>]: () => NestedListScaffold<
    GeneratedListScopeTarget<E, K>
  >;
};

/**
 * SQL for every declared `model.derived` value and predicate, the relation
 * of every repository row set (`model.rows`), and the target list of every
 * related scope; each key is required exactly when the entity declares one.
 */
type ListScaffoldOptions<E extends Entity, Row> = ([
  keyof DerivedSqlArg<E>,
] extends [never]
  ? { derived?: DerivedSqlArg<E> }
  : { derived: DerivedSqlArg<E> }) &
  ([keyof RowsSqlArg<E>] extends [never]
    ? { rows?: RowsSqlArg<E> }
    : { rows: RowsSqlArg<E> }) &
  ([GeneratedListScopeKey<E>] extends [never]
    ? { scopes?: ScopesArg<E> }
    : { scopes: ScopesArg<E> }) & {
    readSchema: RepositoryReadSchema & { readonly entity: E };
    /** Join-implied population constraints shared by rows, facets, and identity reads. */
    population?: <Filters extends object>(filters: Filters) => SQL | undefined;
    /** Request options consumed by population rather than tested against each row. */
    populationFilters?: readonly (keyof DerivedSqlArg<E>)[];
    /** How a page and a single record read their rows; see {@link ListReadDeclaration}. */
    read?: ListReadDeclaration<Row>;
    /** Opt-in group folding (Products list on web and Apple). */
    fold?: ListFoldConfig;
    /** Request-scoped group choices supplied by a repository. */
    dynamicGrouping?: {
      matches: (key: string) => boolean;
      prepare: ListPrepare<ReadonlyMap<string, ListGroupSql>>;
    };
  };

/** One value of a picker option's detail line, rendered by `format` when set. */
type OptionDetailPart = {
  value: PgColumn | SQL;
  format?: (value: string) => string;
};

/**
 * The entity's read, stated once: list pages, selected projections and the
 * single-record read all select through it. Stored columns and every
 * declared derived value with one expression are selected without restating
 * them; `columns` adds the read keys that are neither, and the helper
 * columns a binding reads.
 */
type ListReadDeclaration<Row> = ListReadOptions<Row> & {
  title?: SQL;
  optionCount?: string;
  optionKind?: PgColumn;
  /** Text a picker option is searched and ordered by, in place of the title. */
  optionSearch?: SQL;
  /** Secondary picker text for each request source, joined with " · ". */
  optionDetail?: Partial<
    Record<"kind" | "entity", readonly OptionDetailPart[]>
  >;
  /** Use the declared rail money field for the activity amount in minor units. */
  activityRailAmount?: true;
  /** Filters for an allocation-scoped spend chart on this record. */
  monthlySpendScope?: (shortcode: string) => object;
  /** Computed read columns captured by the suggestion input fence. */
  fencedSuggestionInputs?: readonly string[];
  breadcrumb?: {
    reference?: (db: Database, shortcode: string) => Promise<DetailBreadcrumb>;
    value?: (db: Database, value: unknown) => Promise<DetailBreadcrumb>;
  };
  /** Public graph metadata keys over the selected record's columns. */
  graphMetadata?: (
    column: (name: string) => SQL,
  ) => Readonly<Record<string, SQL>>;
  /** Each option shortcode's date window, for the `dates` projection. */
  optionDates?: (
    db: Database,
    request: Pick<
      Extract<FilterOptionsInput, { source: "entity" }>,
      "excludeExpenseId"
    >,
  ) => Promise<
    ReadonlyMap<string, NonNullable<FilterOptionItem["dateWindow"]>>
  >;
  evidence?: Readonly<Record<string, EvidenceLoader>>;
  search?: SearchReadPort;
  /** Private storage with no list or detail bindings. */
  omitStoredColumns?: readonly string[];
  /** Helpers outside the read schema are selected only for bindings that consume the repository row. */
  columns?: Readonly<
    Record<string, SQL | PgColumn | ((context: ListContext) => SQL)>
  >;
  /**
   * Rows by id for joined or relation-loaded reads. The scaffold selects,
   * orders and pages the ids; `where` restricts to them. Closed physical reads bypass this
   * enrichment and keep the scaffold's single-query projection.
   */
  load?: (
    db: Database | DrizzleTransaction,
    where: SQL,
    projection: ListProjection,
    context: ListContext,
  ) => Promise<Array<Row & { id: string }>>;
  /** A domain tie-breaker ahead of the shortcode for explicit sorts. */
  tieBreaker?: SQL;
  /**
   * An order the request's filters impose over any sort (an image Run's
   * capture order); undefined leaves the declared sorts in charge.
   */
  orderBy?: (filters: ListFilterValues) => SQL[] | undefined;
};

/** `options` is required exactly when the entity declares SQL it reads. */
type ListScaffoldArgs<E extends Entity, Row> = [
  options: ListScaffoldOptions<E, Row>,
];

type CompiledDerivedSql = {
  -readonly [Key in keyof AnyDerivedSql]: AnyDerivedSql[Key];
};

interface ListFilterPlan {
  where: SQL | undefined;
  joins: ((query: PgAsyncSelect) => PgAsyncSelect) | undefined;
  order: (sorts: SortParams[], opts?: ListOrderByOpts) => SQL[];
}

const scopeValue = listFilterValues.optional();

/**
 * Static SQL for an explicitly opted-in repository reference connection,
 * read from the entity's own scaffold (its repository port).
 */
export const repositoryConnectionRows = (
  scaffold: { entity: Entity; repositoryRows(key: string): SQL },
  key: string,
  column: string,
): SQL => {
  const { entity } = scaffold;
  const rowSet: GeneratedRowSet | undefined = Object.entries(
    generatedEntityListFields[entity].rows,
  ).find(([name]) => name === key)?.[1];
  if (
    rowSet?.storage.kind !== "repository" ||
    !rowSet.storage.columns[column] ||
    !rowSet.storage.connections.includes(column)
  )
    throw new Error(
      `${entity}.model.rows.${key}.${column} is not a declared repository reference with connection: true`,
    );
  return scaffold.repositoryRows(key);
};

/** The canonical list read schema's entity, or null for a non-list entity. */
const listEntityOf = (entity: Entity): ListEntity | null =>
  listEntities.find((key) => key === entity) ?? null;

/**
 * Upper bound on ids sent to one `scaffold.get` / `getByIds` / `fieldReads`
 * query so bulk internal reads never issue giant `IN (...)` clauses or overload
 * relation/external-id/stock loaders.
 */
const SCAFFOLD_GET_CHUNK_SIZE = 100;

type ScaffoldGetOptions = {
  /**
   * Hydrate per-row field-authority contexts (`fieldReads`) for envelope
   * rendering (`publicFieldEnvelopeRows`). Opt-in so `.data`-only callers never
   * pay for `FieldAssertion` / stored-derived envelope reads.
   */
  includeFieldReads?: boolean;
  /**
   * Data-quality source when `dataQuality` is in the projection. Defaults to
   * `"live"` for single-record detail reads and `"stored"` for multi-record
   * batch reads so bulk callers never trip `loadDataQualities`'s 3s live
   * statement budget.
   */
  qualitySource?: "live" | "stored";
};

async function resolveListFoldRequest(
  db: Database | DrizzleTransaction,
  entity: Entity,
  filters: unknown,
  foldConfig: ListFoldConfig | undefined,
): Promise<{
  fold: ListFoldConfig | undefined;
  foldGroupLeaderId: string | undefined;
  memberScopeWhere: SQL | undefined;
}> {
  const { foldGroups, foldGroupLeaderId } = listFoldFromFilters(filters);
  const fold = foldGroups === true ? foldConfig : undefined;
  if (foldGroups === true && !fold) {
    throw createAppError(
      "INVALID_LIST_INPUT",
      `${entity} does not support folded group reads`,
    );
  }
  if (foldGroupLeaderId !== undefined && !foldConfig) {
    throw createAppError(
      "INVALID_LIST_INPUT",
      `${entity} does not support folded group member reads`,
    );
  }
  const memberScopeWhere =
    foldGroupLeaderId !== undefined && foldConfig
      ? ((await foldConfig.membersWhere(db, foldGroupLeaderId)) ?? sql`false`)
      : undefined;
  return { fold, foldGroupLeaderId, memberScopeWhere };
}

function attachFoldMetadata<Row, Out>(
  data: readonly Row[],
  hydrated: Out[],
  foldMap: ReadonlyMap<string, NonNullable<ListGroupFold>>,
  diffMap: ReadonlyMap<string, string>,
): Out[] {
  if (foldMap.size === 0 && diffMap.size === 0) return hydrated;
  return hydrated.map((row, index) => {
    const raw = data[index];
    const id = raw ? listRowIdSchema.parse(raw).id : null;
    const groupFold = id ? foldMap.get(id) : undefined;
    const groupDiff = id ? diffMap.get(id) : undefined;
    if (groupFold === undefined && groupDiff === undefined) return row;
    return Object.assign(
      {},
      row as object,
      groupFold === undefined ? {} : { groupFold },
      groupDiff === undefined ? {} : { groupDiff },
    ) as Out;
  });
}

/**
 * `entity`/`table` scope the helpers to one entity's list. Build once per
 * repository and hand it to `defineRepository` as the `scaffold` port; no
 * generic module reaches a scaffold any other way.
 */
export function listScaffold<
  E extends SortableEntity,
  T extends PgTable & {
    id: AnyColumn;
    deletedAt?: AnyColumn;
    createdAt: AnyColumn;
    updatedAt?: AnyColumn;
    shortcode: AnyColumn;
  },
  Row = InferSelectModel<T> & ListReadRow,
>(entity: E, table: T, ...[options]: ListScaffoldArgs<E, Row>) {
  // Declared rollups compile from the manifest; a repository supplies only
  // the remaining value and predicate SQL.
  const rollups = declaredRollups(entity, table);
  const projections = declaredResultProjections(entity, table.id);
  const derivedSql: CompiledDerivedSql = {
    ...rollups,
    ...declaredInheritanceSources(entity, table),
  };
  // Kernel scope stages are retired (ADR 0036): no record has one.
  const repositoryDerived: AnyDerivedSql = {
    ...options?.derived,
    ...(options.readSchema.schema.shape.machinery
      ? {
          machineryStage: sql`NULL::text`,
          machineryActor: sql`NULL::text`,
        }
      : {}),
  };
  for (const [key, value] of Object.entries(projections)) {
    if (key in derivedSql)
      throw new Error(`${entity}.${key}: conflicting rollup and stored SQL`);
    derivedSql[key] = value;
  }
  for (const [key, value] of Object.entries(repositoryDerived)) {
    if (key in derivedSql) {
      const field = fieldModelFor(entity)?.fields.find(
        (field) => field.key === key,
      );
      // Explicit contextual projections own their SQL, with the declared stored
      // result retaining availability and provenance. A storedPath alone does not.
      if (!(
        key in projections &&
        field &&
        "storedProjection" in field &&
        field.storedProjection
      ))
        throw new Error(
          `${entity}.${key}: conflicting declared and repository SQL`,
        );
    }
    derivedSql[key] = value;
  }
  const rowsSql: AnyRowsSql = options?.rows ?? {};
  const derivedFields = derivedFieldsOf(entity);
  const listFields = generatedEntityListFields[entity];
  // Canonical titles are prepared only for requested record dimensions that
  // cannot read a physical title column. Existing prepares own request reuse.
  const referenceFilters = prepareReferenceFilters(entity);
  const groupTitlesPrepare = listPrepare(async (_db, filters) => {
    const choices: readonly GeneratedGroupChoice[] = listFields.grouping;
    const targets = new Set(
      listGroupByFromFilters(filters).flatMap(({ key }) => {
        const value = choices.find((choice) => choice.key === key)?.value;
        return (value?.kind === "record" ||
          value?.kind === "projectedRecord" ||
          value?.kind === "rowRecord" ||
          value?.kind === "relatedRecord") &&
          value.titleColumn === null
          ? [value.target]
          : [];
      }),
    );
    return new Map(
      await Promise.all(
        [...targets].map(
          async (target) =>
            [target, await labelSql(target, "__list_record")] as const,
        ),
      ),
    );
  });
  // Immutable observations expose their latest annotation time through the declared projection.
  const updatedAtSql = (context: ListContext) =>
    derivedFields.updatedAt
      ? derivedValueSql(entity, derivedSql, "updatedAt", context)
      : (table.updatedAt ?? table.createdAt);
  // The static scope: declared columns pinned to NULL on every read.
  const tableColumns: AnyColumn[] = Object.values(getTableColumns(table));
  const staticScope = listFields.scope.map((name) => {
    const column = tableColumns.find((candidate) => candidate.name === name);
    if (column === undefined)
      throw new Error(`${entity}.presentation.list.scope: no column ${name}`);
    return isNull(column);
  });
  const nestedScaffolds: Readonly<
    Record<string, () => NestedListScaffold<Entity>>
  > = options?.scopes ?? {};
  /** Each related scope the request sets, with its nested filter record. */
  const requestedScopes = (values: ListFilterValues) =>
    Object.entries(listFields.scopes).flatMap(([key, scope]) => {
      const value = scopeValue.parse(values[key]);
      if (value === undefined) return [];
      const nested = nestedScaffolds[key]?.();
      if (nested === undefined || nested.entity !== scope.filters)
        throw new Error(
          `${entity}.presentation.list.scopes.${key} needs the ${scope.filters} list scaffold in listScaffold's scopes argument`,
        );
      return [{ via: scope.via, nested, value }];
    });
  const fieldModel = fieldModelFor(entity);
  /** A declared key's row SQL: its derived value, else its stored column. */
  const scalarSql = (key: string, context: ListContext): SQL => {
    if (key in derivedSql)
      return derivedValueSql(entity, derivedSql, key, context);
    const stored = fieldModel?.storage.find((field) => field.key === key);
    if (stored === undefined) throw new Error(`${entity}.${key} has no SQL`);
    return storedFieldValueSql(
      entity,
      `"${getTableName(table)}"`,
      stored.column,
    );
  };
  /** A single-valued field's group key: the value its section and filter read. */
  const groupKeySql = (key: string, context: ListContext): SQL =>
    groupSql(entity, { key }, derivedSql, table, context).key;
  const phaseField = derivedFields[PHASE_GROUPING_KEY];
  const phase: GeneratedPhase | null =
    phaseField?.shape === "value" ? (phaseField.phase ?? null) : null;
  // Inputs the phase reads; a request that reads the phase prepares them too.
  const phaseInputs = phase
    ? [phase.state, phase.stalled, phase.recentBy].filter(
        (key): key is string => key !== null && key in derivedFields,
      )
    : [];
  if (phase !== null) {
    if (PHASE_GROUPING_KEY in derivedSql)
      throw new Error(
        `${entity}.${PHASE_GROUPING_KEY}: the kernel owns its SQL`,
      );
    const among = (value: SQL, values: readonly string[]) =>
      sql`(${value})::text = ANY(${textArrayParam(values)})`;
    derivedSql[PHASE_GROUPING_KEY] = listComposedValue((context) => {
      const state = groupKeySql(phase.state, context);
      const recentBy =
        phase.recentBy === null || phase.recentDays === null
          ? null
          : scalarSql(phase.recentBy, context);
      const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
      const recentCutoff = sql`${minute.toISOString()}::timestamp - make_interval(days => ${phase.recentDays}::int)`;
      const stalled =
        phase.stalled === null ? null : scalarSql(phase.stalled, context);
      const stateMatch = (options: readonly string[]) =>
        derivedValueMatch(entity, derivedSql, phase.state, context, {
          options,
        }) ?? among(state, options);
      const value = sql`(CASE${phase.needs.length ? sql` WHEN ${among(state, phase.needs)} THEN ${"needs"}::text` : sql``}${
        stalled === null
          ? sql``
          : sql` WHEN (${stalled}) IS TRUE THEN ${"needs"}::text`
      }${phase.active.length ? sql` WHEN ${among(state, phase.active)} THEN ${"active"}::text` : sql``}${
        recentBy === null
          ? sql``
          : sql` WHEN ${recentBy} < ${recentCutoff} THEN ${"older"}::text`
      } ELSE ${"finished"}::text END)`;
      return {
        sql: value,
        match: (selection) => {
          if (!("options" in selection)) return undefined;
          if (
            selection.options.every(
              (option) => option === "active" || option === "needs",
            )
          ) {
            const needs = selection.options.includes("needs");
            const active = selection.options.includes("active");
            // Needs wins over Active for both overlapping states and stalled rows.
            const options = [
              ...(needs ? phase.needs : []),
              ...(active
                ? phase.active.filter(
                    (state) => needs || !phase.needs.includes(state),
                  )
                : []),
            ];
            const matches = stateMatch(options);
            if (!stalled || (!active && !needs)) return matches;
            return needs
              ? sql`((${matches}) OR (${stalled}) IS TRUE)`
              : sql`((${matches}) AND (${stalled}) IS NOT TRUE)`;
          }
          // The opening phase filter accepts every recent row. For older
          // rows, only an active state, a needs state or a stall can admit it.
          if (
            recentBy &&
            ["active", "needs", "finished"].every((option) =>
              selection.options.includes(option),
            ) &&
            !selection.options.includes("older")
          ) {
            const options = [...phase.needs, ...phase.active];
            const ongoing = stateMatch(options);
            return sql`(${recentBy} IS NULL OR ${recentBy} >= ${recentCutoff}
              OR (${ongoing}) IS TRUE ${stalled ? sql`OR (${stalled}) IS TRUE` : sql``})`;
          }
          return undefined;
        },
      };
    });
  }
  const readDeclaration: ListReadDeclaration<Row> = options?.read ?? {};
  const listEntity = listEntityOf(entity);
  let plan: ReturnType<typeof listReadPlan<Row>> | undefined;
  // Built on first use: repository modules are evaluated while the generated
  // read schemas may still be initializing.
  const readPlan = () => {
    if (!listEntity) throw new Error(`No canonical list schema: ${entity}`);
    if (plan) return plan;
    plan = listReadPlan<Row>(options.readSchema, readDeclaration);
    // A read-schema key that no column, derived value, declared column or
    // binding loads would parse as absent on every read; refuse the plan.
    const missing = plan.unloaded(
      readDeclaration.load
        ? undefined
        : new Set([
            ...Object.keys(getTableColumns(table)),
            ...Object.keys(derivedFields).filter(
              (key) => !derivedProjectedByBinding(derivedSql, key),
            ),
            ...Object.keys(readDeclaration.columns ?? {}),
          ]),
    );
    if (missing.length)
      throw new Error(
        `${entity} read schema keys nothing loads: ${missing.join(", ")}`,
      );
    return plan;
  };
  /** The keys a page loads unless a projection names others. */
  const pageFields = (): ListProjection =>
    listEntity ? readPlan().fields.list : [];
  // Internal filter-only rows can require tokens absent from an ordinary page.
  const projects = (key: string, projection: ListProjection): boolean =>
    fieldModel?.fields.some((field) => field.key === key) === true &&
    !derivedProjectedByBinding(derivedSql, key) &&
    projection.includes(key);
  // A closed physical read has no binding or field-fact input to hydrate.
  const closedPhysicalRead = (
    projection: ListProjection,
    scope: "list" | "detail" = "list",
  ): boolean =>
    listEntity !== null &&
    !readPlan().hasRowBindings(projection, scope) &&
    compileReadDemand(entity, projection).facts === null &&
    projection.every((key) => Object.hasOwn(getTableColumns(table), key));
  /** Stored columns, declared derived values and declared columns a projection reads. */
  const readColumns = (
    projection: ListProjection,
    context: ListContext,
    scope: "list" | "detail" = "list",
  ) => {
    const wanted = new Set(projection);
    const columns = getTableColumns(table);
    const hasRowBindings =
      listEntity !== null && readPlan().hasRowBindings(projection, scope);
    // Bindings and field facts may read columns absent from the projection.
    // Only direct physical-field reads have a closed set of row inputs here.
    const narrow = closedPhysicalRead(projection, scope);
    const selected = new Map<string, SQL | PgColumn>(
      Object.entries(columns).filter(
        ([key]) =>
          key === "id" ||
          key === "shortcode" ||
          wanted.has(key) ||
          (!narrow && !readDeclaration.omitStoredColumns?.includes(key)),
      ),
    );
    for (const stored of fieldModel?.storage ?? []) {
      if (stored.specialized !== "minor-unit-money") continue;
      const column = selected.get(stored.key);
      if (column !== undefined)
        selected.set(
          stored.key,
          sql<string>`${column}::text`.mapWith((value) =>
            minorToMoney(BigInt(value)),
          ),
        );
    }
    for (const key of Object.keys(derivedFields)) {
      if (!wanted.has(key) || Object.hasOwn(readDeclaration.columns ?? {}, key))
        continue;
      const value = derivedSelectSql(entity, derivedSql, key, context);
      if (value !== null) selected.set(key, value);
    }
    for (const [key, value] of Object.entries(readDeclaration.columns ?? {}))
      // A key outside the read schema is a helper column a binding reads;
      // a physical-column override (like `run.input`) replaces the table column.
      if (
        wanted.has(key) ||
        (hasRowBindings &&
          (selected.has(key) ||
            !Object.hasOwn(options.readSchema.schema.shape, key)))
      )
        selected.set(key, typeof value === "function" ? value(context) : value);
    return Object.fromEntries(selected);
  };
  /** The declared read's rows for `where`, in no particular order. */
  const readRows = (
    db: Database | DrizzleTransaction,
    context: ListContext,
    projection: ListProjection,
    scope: "list" | "detail" = "list",
  ):
    | {
        load: NonNullable<
          Extract<ListSelection<Row>, { load: unknown }>["load"]
        >;
        select?: never;
        selectWithCount?: never;
        scaffoldPagination?: never;
        physicalColumns?: never;
      }
    | {
        physicalColumns: ReadonlySet<string>;
        scaffoldPagination: true;
        select: NonNullable<
          Extract<
            ListSelection<Row>,
            { select?: unknown; load?: never }
          >["select"]
        >;
        selectWithCount: NonNullable<
          Extract<
            ListSelection<Row>,
            { select?: unknown; load?: never }
          >["selectWithCount"]
        >;
        load?: never;
      } => {
    const load = readDeclaration.load;
    if (load && !closedPhysicalRead(projection, scope))
      return {
        load: (where, projection) => load(db, where, projection, context),
      };
    const columns = readColumns(projection, context, scope);
    const physical = getTableColumns(table);
    const physicalColumns = new Set(
      Object.keys(columns).filter((key) => columns[key] === physical[key]),
    );
    const needsPageIds = (page: ListPage) =>
      scope === "list" &&
      page.orderBy.length > 0 &&
      Object.keys(columns).length > physicalColumns.size;
    return {
      physicalColumns,
      scaffoldPagination: true,
      select: async (page) => {
        const query = unwrapDb(db);
        // Counts and page eligibility never need the calculated display fields.
        // Sort the bounded result again after fetching the selected rows by ID.
        const pageIds = needsPageIds(page)
          ? query
              .select({ id: sql<string>`${table.id}` })
              .from(listTable)
              .where(page.where)
              .orderBy(...page.orderBy)
              .limit(page.limit)
              .offset(page.offset)
          : null;
        const rows = query
          .select(columns)
          .from(listTable)
          .where(pageIds === null ? page.where : inArray(table.id, pageIds))
          .orderBy(...page.orderBy);
        // SAFETY: closed reads carry identity and requested physical columns.
        // Bindings and field facts retain complete row inputs.
        return (
          pageIds === null
            ? await rows.limit(page.limit).offset(page.offset)
            : await rows
        ) as Row[];
      },
      selectWithCount: async (page, _projection, countExpr) => {
        const query = unwrapDb(db);
        let rawRows: Array<Record<string, unknown>>;
        if (needsPageIds(page)) {
          const pageIdsCte = query.$with("_page_ids").as(
            query
              .select({
                _pageId: sql<string>`${table.id}`.as("_page_id"),
                _pageTotal: sql<number>`${countExpr}`.as("_page_total"),
              })
              .from(listTable)
              .where(page.where)
              .orderBy(...page.orderBy)
              .limit(page.limit)
              .offset(page.offset),
          );
          rawRows = await query
            .with(pageIdsCte)
            .select({
              ...columns,
              __listTotal: pageIdsCte._pageTotal,
            })
            .from(listTable)
            .innerJoin(pageIdsCte, eq(table.id, pageIdsCte._pageId))
            .orderBy(...page.orderBy);
        } else {
          rawRows = await query
            .select({
              ...columns,
              __listTotal: countExpr,
            })
            .from(listTable)
            .where(page.where)
            .orderBy(...page.orderBy)
            .limit(page.limit)
            .offset(page.offset);
        }
        const firstTotal = rawRows[0]?.__listTotal;
        const total =
          typeof firstTotal === "number"
            ? firstTotal
            : typeof firstTotal === "string"
              ? Number(firstTotal)
              : undefined;
        const rows = rawRows.map((row) => {
          const { __listTotal: _, ...rest } = row;
          return rest as Row;
        });
        return { rows, total };
      },
    };
  };
  const searchable = isSearchableEntity(entity);
  const searchCondition = (filters: object) =>
    searchable
      ? lexicalEligibility(entity, table.id, searchQueryFromFilters(filters))
      : undefined;
  // A scored entity's `dataStatus`/`dataGap` filters and `dataQualityScore`
  // sort are declared by the manifest block, so they bind here for every
  // list at once rather than beside each repo's own conditions.
  const scored = isScoredEntity(entity) ? entity : null;
  const scoreSort = scored ? dataQualitySortResolver(scored, table) : null;
  // SAFETY: T extends PgTable; this erases only the generic FROM constraint.
  const listTable: PgTable = table;
  const treeDeclaration = () =>
    Object.entries(entitySummary).find(([key]) => key === entity)?.[1].list
      .tree ?? null;
  let batchDeclaration: ListTreeBatch | null | undefined;
  /** The declared `list.tree.batch`, or null. */
  const treeBatch = (): ListTreeBatch | null =>
    (batchDeclaration ??= listTreeBatchSchema.parse(
      treeDeclaration()?.batch ?? null,
    ));
  let batchWhen: ListFilterValues | undefined;
  /** `list.tree.batch.when` as request filters, through the list's own codecs. */
  const batchWhenFilters = (batch: ListTreeBatch): ListFilterValues => {
    if (batchWhen) return batchWhen;
    if (!listEntity) throw new Error(`No canonical list schema: ${entity}`);
    batchWhen = listFilterValues.parse(
      buildFiltersFromManifest(
        generatedEntityFilterCodecs[listEntity],
        filterGetterFromColumnFilters(batch.when),
      ),
    );
    return batchWhen;
  };
  /** Whether a request folds or pages `list.tree.batch` rows. */
  const readsBatches = (nesting: ListNesting): boolean =>
    treeBatch() !== null &&
    (nesting.scope === "batch" ||
      ((nesting.scope === "roots" || nesting.scope === "children") &&
        nesting.batches === true));
  /** The derived keys the batch rule reads, for `context` to prepare. */
  const batchReadKeys = (batch: ListTreeBatch): string[] => {
    const when = new Set(batch.when.map((filter) => filter.id));
    return [
      ...(phase ? [PHASE_GROUPING_KEY] : []),
      batch.by,
      ...descriptorsFor(entity).flatMap((descriptor) =>
        when.has(descriptor.columnId) && descriptor.derived !== null
          ? [descriptor.derived]
          : [],
      ),
    ].filter((key) => key in derivedFields);
  };
  /**
   * One row's batch membership beside its scope: every `when` filter
   * matches, it has a `by` value, and its phase is not `needs`. The window,
   * the page's batch rows and the `batch` scope all read this one rule.
   */
  const batchRule = (context: ListContext) => {
    const batch = treeBatch();
    if (batch === null)
      throw new Error(`${entity} declares no list.tree.batch`);
    const by = groupKeySql(batch.by, context);
    const phaseValue = phase
      ? derivedValueSql(entity, derivedSql, PHASE_GROUPING_KEY, context)
      : null;
    return {
      by,
      phase: phaseValue,
      state: phase ? groupKeySql(phase.state, context) : null,
      member: and(
        ...scaffold.filterPredicates(batchWhenFilters(batch), context),
        sql`${by} IS NOT NULL`,
        phaseValue ? sql`${phaseValue} <> ${"needs"}::text` : undefined,
      ),
    };
  };
  /** The self-reference a declared `list.tree` nests under. */
  const treeParent = (): AnyColumn => {
    const tree = treeDeclaration();
    if (!tree) throw new Error(`${entity} declares no list.tree to nest by`);
    const columns: Record<string, AnyColumn> = getTableColumns(table);
    const column = columns[tree.parentField];
    if (!column)
      throw new Error(
        `${entity}.list.tree.parentField ${tree.parentField} has no table column`,
      );
    return column;
  };
  /**
   * The nesting scope over `filtered` (the full filter where). The subqueries
   * re-read the same unaliased table, so every filter column inside them
   * binds to the inner row: "matches the filters" is judged per parent, over
   * the whole filtered set rather than a loaded page.
   */
  const nestingCondition = (
    nesting: Exclude<ListNesting, { scope: "flat" }>,
    parent: AnyColumn,
    filtered: SQL | undefined,
    context: ListContext,
  ): SQL => {
    if (nesting.scope === "batch") {
      const rule = batchRule(context);
      return sql`${siblingScope(parent, filtered, nesting.parentId)} AND (${rule.member}) IS TRUE AND ${rule.by} = ${nesting.value}`;
    }
    const siblings = siblingScope(
      parent,
      filtered,
      nesting.scope === "children" ? nesting.parentId : null,
    );
    const batched = readsBatches(nesting)
      ? batchedSiblings(parent, filtered, nesting, context)
      : null;
    // A batch member leaves the page: its batch row stands for it.
    return batched === null
      ? siblings
      : sql`${siblings} AND NOT COALESCE((${batched.rule.member}) AND ${batched.rule.by} IN (
          SELECT ${batched.rule.by} FROM ${table} WHERE ${batched.batchable} GROUP BY 1 HAVING count(*) >= 2), false)`;
  };
  /** Roots (`parentId` null) or one parent's direct children. */
  const siblingScope = (
    parent: AnyColumn,
    filtered: SQL | undefined,
    parentId: string | null,
  ): SQL => {
    if (parentId !== null) {
      const requested = shortcodeSetCondition(sql`${table.shortcode}`, [
        parentId,
      ]);
      return sql`${parent} IN (SELECT ${table.id} FROM ${table} WHERE ${requested})`;
    }
    // A row whose parent is absent, deleted, or filtered out is a root.
    return sql`(${parent} IS NULL OR ${parent} NOT IN (SELECT ${table.id} FROM ${table} WHERE ${filtered ?? sql`true`}))`;
  };
  /**
   * The scope's batchable rows: the filters, the sibling scope and the batch
   * rule. A `by` value two or more of them hold is one batch.
   */
  const batchedSiblings = (
    parent: AnyColumn,
    filtered: SQL | undefined,
    nesting: Extract<ListNesting, { scope: "roots" | "children" }>,
    context: ListContext,
  ) => {
    const rule = batchRule(context);
    const parentId = nesting.scope === "children" ? nesting.parentId : null;
    return {
      rule,
      parentId,
      batchable: sql`${and(filtered, siblingScope(parent, filtered, parentId))} AND (${rule.member}) IS TRUE`,
    };
  };
  /** The scope's batch rows; only values with two or more members. */
  const listBatches = async (
    db: Database | DrizzleTransaction,
    parent: AnyColumn,
    filtered: SQL | undefined,
    nesting: Extract<ListNesting, { scope: "roots" | "children" }>,
    context: ListContext,
  ): Promise<ListBatch[]> => {
    const declared = treeBatch();
    if (declared === null)
      throw new Error(`${entity} declares no list.tree.batch`);
    const { rule, parentId, batchable } = batchedSiblings(
      parent,
      filtered,
      nesting,
      context,
    );
    const members = sql`(SELECT ${rule.by} AS value, ${rule.phase ?? sql`NULL::text`} AS phase,
      ${rule.state ?? sql`NULL::text`} AS state, ${updatedAtSql(context)} AS activity
      FROM ${table} WHERE ${batchable}) batch_member`;
    const rows = await unwrapDb(db)
      .select({
        value: sql<string>`batch_member.value`,
        phase: sql<string | null>`batch_member.phase`,
        state: sql<string | null>`batch_member.state`,
        count: sql<number>`count(*)::int`,
        latest: sql<
          string | null
        >`to_char(max(batch_member.activity), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      })
      .from(members)
      .groupBy(
        sql`batch_member.value`,
        sql`batch_member.phase`,
        sql`batch_member.state`,
      );
    const batches = new Map<string, ListBatch>();
    for (const row of z.array(listBatchRowSchema).parse(rows)) {
      const batch = batches.get(row.value) ?? {
        parentId,
        value: row.value,
        count: 0,
        phases: {},
        states: {},
        latestActivity: null,
      };
      batch.count += row.count;
      if (row.phase !== null)
        batch.phases[row.phase] = (batch.phases[row.phase] ?? 0) + row.count;
      if (row.state !== null)
        batch.states[row.state] = (batch.states[row.state] ?? 0) + row.count;
      if (
        row.latest !== null &&
        (batch.latestActivity === null || row.latest > batch.latestActivity)
      )
        batch.latestActivity = row.latest;
      batches.set(row.value, batch);
    }
    return [...batches.values()]
      .filter((batch) => batch.count >= 2)
      .map((batch) => ({
        ...batch,
        summary: listBatchSummary(entity, declared.by, batch),
      }))
      .sort(
        (left, right) =>
          (right.latestActivity ?? "").localeCompare(
            left.latestActivity ?? "",
          ) || left.value.localeCompare(right.value),
      );
  };
  /** Each listed parent's direct children that match `filtered`, by shortcode. */
  const childCounts = async (
    db: Database | DrizzleTransaction,
    parent: AnyColumn,
    filtered: SQL | undefined,
    codes: readonly string[],
  ): Promise<Map<string, number>> => {
    const name = sql.identifier(getTableName(table));
    const id = sql.identifier(table.id.name);
    const shortcode = sql.identifier(table.shortcode.name);
    // Qualified by hand: Drizzle may render a column bare, which inside the
    // aliased subquery would bind to `p` rather than the counted row.
    const parentOf = sql`${name}.${sql.identifier(parent.name)}`;
    const listed = shortcodeSetCondition(sql`p.${shortcode}`, codes);
    // SAFETY: T extends PgTable; this erases only the generic FROM constraint.
    const rows = await unwrapDb(db)
      .select({
        code: sql<string>`(SELECT p.${shortcode} FROM ${name} p WHERE p.${id} = ${parentOf})`,
        count: sql<number>`count(*)::int`,
      })
      .from(listTable)
      .where(
        and(
          filtered,
          sql`${parent} IN (SELECT p.${id} FROM ${name} p WHERE ${listed})`,
        ),
      )
      .groupBy(sql`${parent}`);
    return new Map(rows.map((row) => [row.code, row.count]));
  };
  const selectFacetCandidates = (
    uniqueIds: readonly string[],
    parsedFilters: ListFilterValues,
  ) => {
    const allDescriptors = descriptorsFor(entity);
    const candidates: Array<{
      descriptorId: string;
      descriptor: DeclaredFilterDescriptor;
      derived: (typeof derivedFields)[string] | undefined;
      base: FilterColumn | undefined;
      model: NonNullable<typeof fieldModel>["fields"][number] | undefined;
      restKey: string;
      rest: ListFilterValues;
    }> = [];
    for (const descriptorId of uniqueIds) {
      const descriptor = allDescriptors.find(
        (candidate) => candidate.columnId === descriptorId,
      );
      const [columnKey] = descriptor?.stored?.columns ?? [];
      if (!descriptor || descriptor.anyOf !== null) continue;
      const derived = descriptor.derived
        ? derivedFields[descriptor.derived]
        : undefined;
      if (
        derived &&
        (derived.shape !== "value" || derived.type === "dateInterval")
      )
        continue;
      if (columnKey === undefined && !derived) continue;
      const base =
        columnKey === undefined
          ? undefined
          : storedColumn(entity, table, descriptor, columnKey);
      const model = fieldModel?.fields.find(
        (field) => field.key === descriptor.derived,
      );
      // Picking a hierarchy node matches its descendants too; a direct count
      // would show a parent with child-only rows as 0.
      if (
        descriptor.kind === "idMulti" &&
        isHierarchyEntity(String(base?.reference ?? model?.reference?.entity))
      )
        continue;
      const own = new Set([
        descriptor.field ?? descriptor.columnId,
        ...descriptorValueKeys(descriptor),
      ]);
      const removedKeys = Object.keys(parsedFilters)
        .filter((key) => parsedFilters[key] !== undefined && own.has(key))
        .sort();
      const restKey = JSON.stringify(removedKeys);
      const rest =
        removedKeys.length === 0
          ? parsedFilters
          : Object.fromEntries(
              Object.entries(parsedFilters).filter(([key]) => !own.has(key)),
            );
      candidates.push({
        descriptorId,
        descriptor,
        derived,
        base,
        model,
        restKey,
        rest,
      });
    }
    return candidates;
  };
  const compileFacetBranch = (
    db: Database | DrizzleTransaction,
    candidate: ReturnType<typeof selectFacetCandidates>[number],
    context: ListContext,
    position: number,
  ): { planned: PlannedFacet; branches: SQL[] } | null => {
    const { descriptorId, descriptor, derived, base, model, rest } = candidate;
    const available = descriptorAvailabilitySql(entity, table, descriptor, {
      derived: derivedSql,
      rows: rowsSql,
      context,
    });
    const certain = scaffold.where(rest, { context, membership: "certain" });
    const where = and(certain, available ?? undefined);
    const hasUnknown = available !== null || scaffold.hasResultFilters(rest);
    const value = descriptor.derived
      ? derivedValueSql(entity, derivedSql, descriptor.derived, context)
      : base?.value;
    if (!value) return null;
    const stored = {
      value,
      kind:
        derived?.shape === "value"
          ? model?.kind === "timestamp"
            ? "timestamp"
            : derived.type
          : (base?.kind ?? "text"),
      // A computed value is already the public shortcode, even when a shown
      // field of the same name declares what it refers to.
      reference:
        derived?.shape === "value"
          ? null
          : (model?.reference?.entity ?? base?.reference ?? null),
    };
    const branches: SQL[] = [];
    let planned: PlannedFacet;
    if (descriptor.kind === "range") {
      const bound = (aggregate: "min" | "max") =>
        stored.kind === "timestamp"
          ? sql<
              string | null
            >`${householdDaySql(sql`${sql.raw(aggregate)}(${value})`)}::text`
          : sql<string | null>`${sql.raw(aggregate)}(${value})::text`;
      const rangeQuery = unwrapDb(db)
        .select({
          position: sql<number>`${position}::int`.as("position"),
          rowKind: sql<number>`${FACET_ROW_RANGE}::int`.as("rowKind"),
          value: sql<string | null>`NULL::text`.as("value"),
          count: sql<number | null>`NULL::int`.as("count"),
          minVal: bound("min").as("minVal"),
          maxVal: bound("max").as("maxVal"),
        })
        .from(listTable)
        .where(where);
      planned = {
        position,
        descriptorId,
        descriptor,
        kind: "range",
        hasUnknown,
      };
      branches.push(sql`(${rangeQuery})`);
    } else {
      const keyed = facetValueSql(entity, descriptor, stored);
      if (keyed === null) return null;
      const valuesQuery = unwrapDb(db)
        .select({
          value: sql<string | null>`(${keyed})::text`.as("value"),
          count: sql<number>`count(*)::int`.as("count"),
        })
        .from(listTable)
        .where(where)
        .groupBy(sql`1`);
      planned = {
        position,
        descriptorId,
        descriptor,
        kind: "values",
        hasUnknown,
      };
      branches.push(sql`(
        SELECT ${position}::int AS position,
               ${FACET_ROW_VALUE}::int AS "rowKind",
               _facet_v.value AS value,
               _facet_v.count AS count,
               NULL::text AS "minVal",
               NULL::text AS "maxVal"
        FROM (${valuesQuery}) _facet_v
      )`);
    }
    if (hasUnknown) {
      const unresolvedWhere = and(
        scaffold.where(rest, { context, membership: "possible" }),
        sql`(${where ?? sql`true`}) IS NOT TRUE`,
      );
      const unresolvedQuery = countWhereQuery(db, listTable, unresolvedWhere);
      branches.push(sql`(
        SELECT ${position}::int AS position,
               ${FACET_ROW_UNRESOLVED}::int AS "rowKind",
               NULL::text AS value,
               (${unresolvedQuery})::int AS count,
               NULL::text AS "minVal",
               NULL::text AS "maxVal"
      )`);
    }
    return { planned, branches };
  };
  const readSelectedWithEmbeddedCount = <OutRow>(
    db: Database | DrizzleTransaction,
    selectWithCount: NonNullable<ListSelection<OutRow>["selectWithCount"]>,
    page: ListPage,
    projection: ListProjection,
    useEntityKindCount: boolean,
    entityKindCountSql: SQL<number>,
    readEntityKindCount: () => Promise<number>,
    where: SQL | undefined,
  ) =>
    traceListPageWithCount(async (span) => {
      const countExpr = useEntityKindCount
        ? entityKindCountSql
        : sql<number>`count(*) OVER ()::int`;
      const { rows: data, total } = await selectWithCount(
        page,
        projection,
        countExpr,
      );
      // With a positive LIMIT, an empty first page proves the total is zero.
      // Later empty pages need a count because OFFSET may hide matches.
      const count =
        total ??
        (page.offset === 0 && page.limit > 0
          ? 0
          : useEntityKindCount
            ? await readEntityKindCount()
            : await countWhere(db, table, where, listTable));
      const hasNextPage = page.offset + page.limit < count;
      span.setAttributes({
        "db.result_count": data.length,
        "db.total_count": count,
        "list.rows": data.length,
      });
      return { data, count, hasNextPage };
    });
  const readFlatSelectedPage = async <OutRow>(opts: {
    db: Database | DrizzleTransaction;
    readIntent: ListReadIntent;
    includeCount: boolean;
    take: number;
    page: ListPage;
    projection: ListProjection;
    selectRows: (
      page: ListPage,
      projection: ListProjection,
    ) => Promise<OutRow[]>;
    selectWithCount?: ListSelection<OutRow>["selectWithCount"];
    customCount?: () => Promise<number>;
    useEntityKindCount: boolean;
    entityKindCountSql: SQL<number>;
    readEntityKindCount: () => Promise<number>;
    where: SQL | undefined;
  }): Promise<{
    data: OutRow[];
    count: number | undefined;
    hasNextPage: boolean;
  }> => {
    if (!opts.includeCount) {
      return executeListQueryWithoutCount({
        rows: () =>
          opts.selectRows(
            { ...opts.page, limit: opts.take + 1 },
            opts.projection,
          ),
        pageSize: opts.take,
      });
    }
    if (
      opts.readIntent !== "count" &&
      !opts.customCount &&
      opts.selectWithCount
    ) {
      return readSelectedWithEmbeddedCount(
        opts.db,
        opts.selectWithCount,
        opts.page,
        opts.projection,
        opts.useEntityKindCount,
        opts.entityKindCountSql,
        opts.readEntityKindCount,
        opts.where,
      );
    }
    const res = await executeListQueryWithCount({
      kind: opts.readIntent,
      rows: () => opts.selectRows(opts.page, opts.projection),
      count:
        opts.customCount ??
        (opts.useEntityKindCount
          ? opts.readEntityKindCount
          : () => countWhere(opts.db, table, opts.where, listTable)),
    });
    return {
      ...res,
      hasNextPage:
        res.count !== undefined && opts.page.offset + opts.take < res.count,
    };
  };
  const scaffold = {
    entity,
    readSchema: options.readSchema,

    repositoryRows(key: string): SQL {
      const entry = rowsSql[key];
      if (!(entry instanceof SQL))
        throw new Error(
          `${entity}.model.rows.${key}: connections require static repository SQL in listScaffold's rows argument; ${entry === undefined ? "no SQL was registered" : "prepared rows are not supported"}`,
        );
      return entry;
    },

    /**
     * The live records `filters` selects, as an id subquery: what a related
     * scope of another list matches through its path.
     */
    matchingIds(
      filters: ListFilterValues,
      {
        context,
        membership = "certain",
      }: { context: ListContext; membership?: "certain" | "possible" },
    ): SQL {
      return sql`(SELECT ${table.id} FROM ${table} WHERE ${
        scaffold.where(filters, { context, membership }) ?? sql`true`
      })`;
    },

    /**
     * Loads, once, the request data the requested derived fields read: a
     * field's `prepare` runs only when the request filters, sorts, groups or
     * projects on it, and fields sharing a handle share its result.
     */
    async context<Filters extends object>(
      db: Database | DrizzleTransaction,
      request: ListContextRequest<Filters>,
      // Data a caller already loaded for a prepare (a Problems sweep's
      // attention items), used instead of loading it again.
      seeded: ReadonlyArray<readonly [ListPrepare<unknown>, unknown]> = [],
      // `projection: false` loads only what the query itself reads (filters,
      // sorts, grouping); `nested: false` skips related scopes a seeded
      // query context already loaded.
      { projection = true, nested: loadNested = true } = {},
    ): Promise<ListContext> {
      const values = listFilterValues.parse(request.filters);
      // An active filter reads its derived entry, or every derived member of
      // its `anyOf`.
      const filtered = new Set(
        descriptorsFor(entity).flatMap((descriptor) =>
          descriptorValueKeys(descriptor).some(
            (key) => values[key] !== undefined,
          )
            ? [
                ...(descriptor.derived === null ? [] : [descriptor.derived]),
                ...(descriptor.anyOf ?? []).flatMap(({ key, source }) =>
                  source === "derived" ? [key] : [],
                ),
              ]
            : [],
        ),
      );
      const counting = request.readIntent === "count";
      const totalKeys =
        request.includeTotals === true
          ? new Set(
              (entitySummary[entity]?.list.totals ?? []).flatMap(
                (total) => total.keys,
              ),
            )
          : undefined;
      const requested = Object.keys(derivedFields).filter(
        (key) =>
          filtered.has(key) ||
          totalKeys?.has(key) === true ||
          (!counting &&
            (request.sorts?.some((sort) => sort.orderBy === key) === true ||
              listGroupByFromFilters(request.filters).some(
                (dimension) => dimension.key === key,
              ) ||
              (listGroupByFromFilters(request.filters).length > 0 &&
                generatedEntityListFields[entity].metrics.some(
                  (metric) => metric.key === key,
                )) ||
              (projection &&
                projects(key, request.projection ?? pageFields())))),
      );
      const batch = treeBatch();
      if (batch !== null && readsBatches(listNestingFromFilters(values)))
        requested.push(...batchReadKeys(batch));
      if (requested.includes(PHASE_GROUPING_KEY))
        requested.push(...phaseInputs);
      const scopes = requestedScopes(values);
      const dynamicGrouping = options.dynamicGrouping;
      const prepares = new Set(
        [
          ...(referenceFilters.reads(values) ? [referenceFilters.prepare] : []),
          ...(!counting && listGroupByFromFilters(request.filters).length
            ? [groupTitlesPrepare]
            : []),
          ...(dynamicGrouping &&
          listGroupByFromFilters(request.filters).some(({ key }) =>
            dynamicGrouping.matches(key),
          )
            ? [dynamicGrouping.prepare]
            : []),
          ...(!counting &&
          (request.includeMetrics !== false ||
            listGroupByFromFilters(request.filters).length > 0)
            ? generatedEntityListFields[entity].evidenceMetrics.map((metric) =>
                rowsPrepare(rowsSql, metric.rows),
              )
            : []),
          ...requested.map((key) => {
            const field = derivedFields[key];
            return field?.shape === "rows"
              ? rowsPrepare(rowsSql, field.rows)
              : derivedPrepare(derivedSql, key);
          }),
          // A related scope through a row set reads that set.
          ...scopes.map(({ via }) =>
            via.shape === "rows" ? rowsPrepare(rowsSql, via.rows) : null,
          ),
        ].filter((prepare) => prepare !== null),
      );
      const seeds = new Map<ListPrepare<unknown>, unknown>(seeded);
      const loaded = await Promise.all(
        [...prepares].map(
          async (prepare): Promise<[ListPrepare<unknown>, unknown]> => [
            prepare,
            seeds.has(prepare)
              ? seeds.get(prepare)
              : await (request.preparation
                  ? request.preparation.load(prepare, db, values)
                  : prepare.load(db, values)),
          ],
        ),
      );
      // A related scope's list prepares its own data, only when the request
      // sets that scope.
      const nested = await Promise.all(
        (loadNested ? scopes : []).map(({ nested, value }) =>
          nested.context(db, {
            filters: value,
            readIntent: "count",
            preparation: request.preparation,
          }),
        ),
      );
      return nested.reduce(
        (context, scope) => context.with(scope),
        new ListContext(new Map(loaded)),
      );
    },

    /**
     * True when counting `filters` matches every live row in this entity's
     * table with no predicate beyond `deletedAt IS NULL`. Callers like
     * `getEntityCounts` can then count through the shared `"Entity"` index
     * instead of scanning each payload table's heap.
     */
    countsAllLiveRows<Filters extends object>(filters: Filters): boolean {
      if (staticScope.length > 0) return false;
      if (options?.population?.(filters) !== undefined) return false;
      if (
        listResultMembershipCarrier.parse(filters).resultMembership ===
        "unresolved"
      )
        return false;
      const values = listFilterValues.parse(filters);
      if (requestedScopes(values).length > 0) return false;
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) continue;
        if (key === "resultMembership") continue;
        if (key === "nesting") {
          if (listNestingFromFilters(values).scope !== "flat") return false;
          continue;
        }
        return false;
      }
      return true;
    },

    /**
     * The filter WHERE with the context it reads prepared for a count: what
     * a caller outside a page read (dashboards, work sources, sweeps) needs.
     */
    async prepareWhere<Filters extends object>(
      db: Database | DrizzleTransaction,
      filters: Filters,
      seeded: ReadonlyArray<readonly [ListPrepare<unknown>, unknown]> = [],
      readContext?: QualityReadContext,
    ): Promise<SQL | undefined> {
      const context = await scaffold.context(
        db,
        { filters, readIntent: "count" },
        seeded,
      );
      return scaffold.where(filters, {
        context,
        readContext,
      });
    },

    /**
     * Every list filter compiles from the declaration (stored, `model.derived`,
     * related views, quality, audit dates, ids, search), and so do the list's
     * declared scopes. A repository's join-implied population predicate is
     * shared here so identity readers and row readers cannot diverge.
     */
    plan<Filters extends object>(
      filters: Filters,
      {
        context = ListContext.empty,
        readContext,
        membership,
        project,
        includeSearch = true,
      }: {
        context?: ListContext;
        readContext?: QualityReadContext;
        membership?: "certain" | "possible";
        project?: (value: SQL) => SQL;
        includeSearch?: boolean;
      } = {},
    ): ListFilterPlan {
      if (
        membership === undefined &&
        listResultMembershipCarrier.parse(filters).resultMembership ===
          "unresolved"
      )
        return {
          where: scaffold.unresolvedWhere(
            filters,
            context.withRead(readContext),
          ),
          joins: undefined,
          order: (sorts, opts) =>
            scaffold.orderBy(sorts, opts, filters, context),
        };
      const where = buildSearchConditions(
        table,
        [],
        [
          options?.population?.(filters),
          // Only a caller's own read context reaches derived SQL.
          ...scaffold.filterPredicates(
            filters,
            context.withRead(readContext),
            membership,
            project,
          ),
          ...(scored
            ? dataQualityFilterPredicates(scored, table, filters).map((value) =>
                value && project ? project(value) : value,
              )
            : []),
          ...auditDateWhereConditions(
            {
              createdAt: table.createdAt,
              updatedAt: updatedAtSql(context.withRead(readContext)),
            },
            filters,
          ),
          // The declared related-view filters (`related-<key>`, `<prefix>Id`,
          // `<prefix>PresenceFilter`, `<prefix>Search`) for every list.
          ...relatedWhereConditions(entity, filters, table.id).map((value) =>
            value && project ? project(value) : value,
          ),
          // The kernel's `filters.ids` restriction, by canonical shortcode.
          listIdsCondition(table.shortcode, filters),
          ...staticScope,
          ...requestedScopes(listFilterValues.parse(filters)).map(
            ({ via, nested, value }) => {
              const scopeContext = context.withRead(undefined);
              const ids = nested.matchingIds(value, {
                context: scopeContext,
                membership: membership ?? "certain",
              });
              if (via.shape === "via")
                return relatedExistsSql(
                  entity,
                  via,
                  table.id,
                  (leaf) => sql`${leaf}."id" IN ${ids}`,
                );
              const set = rowSetSql(
                entity,
                via.rows,
                getTableName(table),
                rowsSql,
                scopeContext,
              );
              return set.matches(sql`${set.column(via)} IN ${ids}`);
            },
          ),
          includeSearch ? searchCondition(filters) : undefined,
        ],
      );
      return {
        where,
        joins: undefined,
        order: (sorts, opts) => scaffold.orderBy(sorts, opts, filters, context),
      };
    },

    where<Filters extends object>(
      filters: Filters,
      options?: {
        context?: ListContext;
        readContext?: QualityReadContext;
        membership?: "certain" | "possible";
      },
    ): SQL | undefined {
      return scaffold.plan(filters, options).where;
    },

    /**
     * The declared stored and derived filter predicates alone, for a
     * repository whose hand-written where-builder cannot use `where`.
     */
    filterPredicates<Filters extends object>(
      filters: Filters,
      context: ListContext = ListContext.empty,
      membership: "certain" | "possible" = "certain",
      project?: (value: SQL) => SQL,
    ): Array<SQL | undefined> {
      const values = options?.populationFilters
        ? Object.fromEntries(
            Object.entries(filters).filter(
              ([key]) =>
                !options.populationFilters?.some((field) => field === key),
            ),
          )
        : filters;
      return declaredFilterPredicates(
        entity,
        table,
        values,
        {
          project,
          derived: derivedSql,
          rows: rowsSql,
          context,
          resolveReferenceIds: context.has(referenceFilters.prepare)
            ? context.get(referenceFilters.prepare)
            : undefined,
        },
        membership,
      );
    },

    /** Candidates whose requested membership awaits a declared stored result. */
    unresolvedWhere<Filters extends object>(
      filters: Filters,
      context: ListContext = ListContext.empty,
    ): SQL {
      if (!scaffold.hasResultFilters(filters)) return sql`false`;
      const certain = scaffold.plan(filters, {
        context,
        membership: "certain",
        includeSearch: false,
      }).where;
      const possible = scaffold.plan(filters, {
        context,
        membership: "possible",
        includeSearch: false,
      }).where;
      const unresolved = sql`(${possible ?? sql`true`}) IS TRUE AND (${certain ?? sql`true`}) IS NOT TRUE`;
      const search = searchCondition(filters);
      return search ? sql`${search} AND (${unresolved})` : unresolved;
    },

    /** Includes nested scope dependencies rather than only this entity's explicit roots. */
    hasResultFilters<Filters extends object>(filters: Filters): boolean {
      const values = listFilterValues.parse(filters);
      return (
        descriptorsFor(entity).some(
          (descriptor) =>
            descriptorResultKey(entity, descriptor) !== undefined &&
            descriptorValueKeys(descriptor).some(
              (key) => values[key] !== undefined,
            ),
        ) ||
        requestedScopes(values).some(({ nested, value }) =>
          nested.hasResultFilters(value),
        )
      );
    },

    /** Explicit counts report unknown membership; uncounted pages defer this scan. */
    async unresolvedCount<Filters extends object>(
      db: Database | DrizzleTransaction,
      filters: Filters,
      context: ListContext = ListContext.empty,
    ): Promise<number | undefined> {
      if (!scaffold.hasResultFilters(filters)) return undefined;
      return countWhere(
        db,
        table,
        scaffold.unresolvedWhere(filters, context),
        listTable,
      );
    },

    /** Saved views share one statement while retaining each filter's indexable WHERE. */
    async countViews<Filters extends object>(
      db: Database,
      views: readonly Filters[],
    ): Promise<Array<{ count: number; unresolvedCount: number | null }>> {
      const preparation = new ListPreparationScope(db);
      const queries: SQL[] = [];
      for (const [index, filters] of views.entries()) {
        const context = await scaffold.context(db, {
          filters,
          readIntent: "count",
          preparation,
        });
        const count = countWhereQuery(
          db,
          listTable,
          scaffold.where(filters, { context }),
        );
        const unresolved = scaffold.hasResultFilters(filters)
          ? sql`(${countWhereQuery(db, listTable, scaffold.unresolvedWhere(filters, context))})`
          : sql`NULL::int`;
        queries.push(
          sql`SELECT ${index}::int AS position, (${count}) AS count, ${unresolved} AS "unresolvedCount"`,
        );
      }
      if (!queries.length) return [];
      const { rows } = await repositoryQueries(db).execute<{
        count: number;
        unresolvedCount: number | null;
      }>(sql`${sql.join(queries, sql` UNION ALL `)} ORDER BY position`);
      return rows;
    },

    /** One snapshot per page; refuse any population change during cursor traversal. */
    async selectionIds(
      db: Database | DrizzleTransaction,
      filters: ListFilterValues,
      input: { cursor?: string; limit: number },
    ) {
      let parsedCursor: unknown;
      if (input.cursor !== undefined) {
        try {
          parsedCursor = JSON.parse(input.cursor);
        } catch (cause) {
          throw createAppError(
            "INVALID_INPUT",
            "Invalid selection cursor",
            cause instanceof Error ? cause : undefined,
          );
        }
      }
      const cursor =
        input.cursor === undefined
          ? null
          : parseInput(selectionCursorSchema, parsedCursor);
      const context = await scaffold.context(db, {
        filters,
        readIntent: "count",
      });
      const filtered = scaffold.where(filters, { context });
      const nesting = listNestingFromFilters(filters);
      const parent = nesting.scope === "flat" ? null : treeParent();
      const where =
        nesting.scope === "flat" || !parent
          ? filtered
          : and(filtered, nestingCondition(nesting, parent, filtered, context));
      const matches = unwrapDb(db)
        .selectDistinct({ id: sql<string>`${table.shortcode}` })
        .from(listTable)
        .where(where);
      const relation = sql`(
        WITH matches(code) AS MATERIALIZED (${matches}), population AS (
          SELECT count(*)::int AS count, md5(coalesce(jsonb_agg(code ORDER BY code)::text, '[]')) AS fingerprint FROM matches
        ), page AS (
          SELECT code FROM matches ${cursor === null ? sql`` : sql`WHERE code > ${cursor.after}`} ORDER BY code LIMIT ${input.limit + 1}
        ) SELECT jsonb_build_object('ids', coalesce((SELECT jsonb_agg(code ORDER BY code) FROM page), '[]'::jsonb), 'totalCount', population.count, 'fingerprint', population.fingerprint) AS payload FROM population
      ) selection_page`;
      const [row] = await unwrapDb(db)
        .select({ payload: sql<unknown>`selection_page.payload` })
        .from(relation);
      const page = selectionPageSchema.parse(row?.payload);
      if (cursor !== null && cursor.fingerprint !== page.fingerprint)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `${entity} selection population changed while collecting IDs; restart selection`,
        );
      const ids = page.ids.slice(0, input.limit);
      const after = ids.at(-1);
      return {
        ids,
        totalCount: page.totalCount,
        nextCursor:
          page.ids.length > input.limit && after !== undefined
            ? JSON.stringify({ after, fingerprint: page.fingerprint })
            : null,
      };
    },

    /** Compile every dimension, joining explicit expansions under stable aliases. */
    group<Filters extends object>(
      filters: Filters,
      context: ListContext = ListContext.empty,
    ): ListGroupSql[] {
      const dynamic = options.dynamicGrouping;
      const prepared =
        dynamic && context.has(dynamic.prepare)
          ? context.get(dynamic.prepare)
          : undefined;
      return listGroupByFromFilters(filters).map((dimension, index) => {
        const group =
          prepared?.get(dimension.key) ??
          derivedSetGroupSql(entity, dimension, derivedSql) ??
          groupSql(
            entity,
            dimension,
            derivedSql,
            table,
            context,
            context.has(groupTitlesPrepare)
              ? context.get(groupTitlesPrepare)
              : undefined,
            rowsSql,
          );
        if (!group.members) return group;
        const at = (column: string) =>
          sql`${sql.identifier(`list_group_${index}`)}.${sql.identifier(column)}`;
        const value = group.choice.value;
        const options =
          value !== null && "options" in value ? value.options : null;
        const order: ListGroupSql["order"] =
          value?.kind === "record" ||
          value?.kind === "projectedRecord" ||
          value?.kind === "rowRecord" ||
          value?.kind === "relatedRecord"
            ? ["label", "key"]
            : options?.length
              ? ["option", "key"]
              : ["key"];
        return {
          ...group,
          key: at("key"),
          label: at("label"),
          subtree: at("subtree"),
          order,
        };
      });
    },

    /** A derived field's ORDER BY, or null when the field is not derived. */
    derivedSort(
      sort: SortParams,
      context: ListContext = ListContext.empty,
    ): SQL[] | null {
      return derivedOrderBy(entity, derivedSql, sort, table, context);
    },

    orderBy<Filters extends object>(
      sorts: SortParams[],
      opts?: ListOrderByOpts,
      filters?: Filters,
      context: ListContext = ListContext.empty,
    ): SQL[] {
      const searchQuery = searchQueryFromFilters(filters);
      return buildOrderBy(
        table,
        sorts,
        [...generatedEntitySort[entity].fields],
        {
          ...opts,
          leadingOrderBy:
            searchable && searchQuery !== undefined && sorts.length === 0
              ? [
                  asc(lexicalRelevance(entity, table.id, searchQuery)),
                  desc(updatedAtSql(context)),
                ]
              : undefined,
          resolve: (sort) =>
            scoreSort?.(sort) ?? scaffold.derivedSort(sort, context),
          // Declared tie-breakers finish on the primary key; otherwise the
          // public shortcode orders ties independently of insertion order.
          tieBreaker: opts?.tieBreaker
            ? sql`${opts.tieBreaker}, ${table.id} asc`
            : sql`${table.shortcode} asc`,
        },
      );
    },

    page(pagination: PaginationParams): { take: number; skip: number } {
      return buildTakeSkip(pagination);
    },

    /**
     * One declared filter's facet over the filtered set minus that filter's
     * own request keys, so its alternatives stay meaningful: per-value counts
     * for a stored enum, boolean, presence or flat reference filter, min/max
     * for a scalar range. Compound, predicate, `anyOf` and hierarchical
     * reference filters have no facet (null). Missing results are counted
     * separately from known empty values.
     */
    async countBy(
      db: Database | DrizzleTransaction,
      filters: ListFilterValues,
      descriptorId: string,
    ): Promise<ListFacet | null> {
      const [facet] = await scaffold.countByMany(db, filters, [descriptorId]);
      return facet ?? null;
    },

    /**
     * Batched facets for multiple declared filters in one `UNION ALL` SQL
     * statement, sharing filter-preparation contexts across facets with
     * identical excluded-filter bases while preserving self-filter exclusion,
     * `unresolvedCount`, range bounds, and option semantics.
     */
    async countByMany(
      db: Database | DrizzleTransaction,
      filters: ListFilterValues,
      descriptorIds: readonly string[],
    ): Promise<ListFacet[]> {
      const uniqueIds = uniq(descriptorIds);
      if (uniqueIds.length === 0) return [];
      const parsedFilters = listFilterValues.parse(filters);
      const candidates = selectFacetCandidates(uniqueIds, parsedFilters);
      if (candidates.length === 0) return [];

      // Share preparation and context across facets whose filtered base `rest`
      // is identical (for example, every facet not currently filtered).
      const preparation = new ListPreparationScope(db);
      const restGroups = new Map<
        string,
        { rest: ListFilterValues; derivedKeys: Set<string> }
      >();
      for (const candidate of candidates) {
        let group = restGroups.get(candidate.restKey);
        if (!group) {
          group = { rest: candidate.rest, derivedKeys: new Set() };
          restGroups.set(candidate.restKey, group);
        }
        if (candidate.descriptor.derived) {
          group.derivedKeys.add(candidate.descriptor.derived);
        }
      }
      const contextByRestKey = new Map<string, ListContext>();
      await Promise.all(
        [...restGroups].map(async ([restKey, group]) => {
          const context = await scaffold.context(
            db,
            {
              filters: group.rest,
              sorts: [...group.derivedKeys].map((orderBy) => ({
                orderBy,
                direction: "asc" as const,
              })),
              preparation,
            },
            [],
            { projection: false },
          );
          contextByRestKey.set(restKey, context);
        }),
      );

      const planned: PlannedFacet[] = [];
      const branches: SQL[] = [];
      for (const candidate of candidates) {
        const context = contextByRestKey.get(candidate.restKey)!;
        const compiled = compileFacetBranch(
          db,
          candidate,
          context,
          planned.length,
        );
        if (!compiled) continue;
        planned.push(compiled.planned);
        branches.push(...compiled.branches);
      }
      if (branches.length === 0) return [];
      const rawRows = await unwrapDb(db).execute(
        sql.join(branches, sql` UNION ALL `),
        "objects",
      );
      return assembleFacetResults(
        planned,
        z.array(facetUnionRowSchema).parse(rawRows),
      );
    },

    /**
     * The entity's page through its declared read. A caller may supply the
     * prepared context or WHERE it already built for the same request.
     */
    async read<Filters extends object>(
      db: Database | DrizzleTransaction,
      request: ListRequest<Filters>,
      override: Pick<
        ListHydration<Row, ListReadRow>,
        "context" | "where" | "count" | "joins" | "orderBy"
      > = {},
    ) {
      const plan = readPlan();
      const projection = compileReadDemand(
        entity,
        request.projection ?? plan.fields.list,
        plan.fields.list,
      ).projection;
      plan.validate(projection);
      const scoped = { ...request, projection };
      // Query-dependent prepares precede SQL; binding-only projections load
      // after paging, with the same context available for reuse.
      const context = (
        override.context ?? (await scaffold.context(db, scoped))
      ).withReader(request.reader);
      // The page already runs rows and count in parallel. Run opt-in totals
      // afterward so a two-connection Worker pool never queues a third checkout.
      const page = await scaffold.list(db, scoped, {
        orderBy: readDeclaration.orderBy?.(
          listFilterValues.parse(request.filters),
        ),
        ...override,
        context,
        tieBreaker: readDeclaration.tieBreaker,
        ...(request.readIntent === "count"
          ? {}
          : readRows(db, context, projection, "list")),
        // Complete list envelopes may include fields with detail-only value bindings.
        // Fetch their facts with the page without admitting those bindings.
        envelopeFields:
          request.projection === undefined
            ? [...projection, ...options.readSchema.listEnvelopeKeys]
            : projection,
        storedKeys: plan.storedKeys(projection),
        hydrate: (rows, selected, hydration, prefetched) =>
          plan.read(db, rows, selected, hydration, "stored", prefetched),
        prefetch: (ids, selected, stored) =>
          plan.prefetch(db, ids, selected, "list", context, stored),
      });
      const summary =
        request.readIntent !== "count" && request.includeTotals === true
          ? await scaffold.totalSummary(db, request.filters, context)
          : undefined;
      return summary === undefined ? page : { ...page, ...summary };
    },

    /**
     * Live records by public code through the same declared read, with the
     * detail projection by default: no filter compilation, ordering or
     * count. Absent, foreign and deleted codes are simply missing. Single-code
     * reads evaluate quality live; multi-code batch reads use published quality
     * and chunk internally at {@link SCAFFOLD_GET_CHUNK_SIZE}.
     */
    async fieldReads(
      db: RepositoryQueryInput,
      codes: readonly string[],
      keys?: readonly string[],
    ): Promise<PageFieldReadContexts> {
      const uniqueCodes = uniq(codes);
      if (!uniqueCodes.length) return new Map();
      const source: PgTable = table;
      const demand = compileReadDemand(entity, keys);
      const tableColumns = getTableColumns(source);
      const needed = new Set<string>(["id", "shortcode"]);
      if (demand.facts) {
        const storageByKey = new Map<
          string,
          NonNullable<typeof fieldModel>["storage"][number]
        >((fieldModel?.storage ?? []).map((entry) => [entry.key, entry]));
        for (const key of demand.facts.assignments) {
          if (storageByKey.get(key)?.specialized === "amount-columns") {
            needed.add(`${key}Value`);
            needed.add(`${key}Unit`);
          } else {
            needed.add(key);
          }
        }
        for (const declaration of entityStoredDerivedDeclarations()) {
          if (
            declaration.entity !== entity ||
            declaration.recordSource === null ||
            !demand.facts.stored.includes(declaration.key)
          )
            continue;
          needed.add(declaration.recordSource.value);
          needed.add(declaration.recordSource.computedAt);
          if (declaration.recordSource.freshAt !== undefined)
            needed.add(declaration.recordSource.freshAt);
        }
      }
      const selected = Object.fromEntries(
        Object.entries(tableColumns).filter(([key]) => needed.has(key)),
      );
      const physicalColumns = new Set(Object.keys(selected));
      const readBatch = async (batchCodes: readonly string[]) => {
        const rows = await repositoryQueries(db)
          .select(selected)
          .from(source)
          .where(
            and(
              inArray(table.shortcode, [...batchCodes]),
              scaffold.plan({}).where,
            ),
          );
        return (
          await withPageFields(db, entity, rows, () => [], {
            demand,
            physicalColumns,
          })
        ).fieldReads;
      };
      if (uniqueCodes.length <= SCAFFOLD_GET_CHUNK_SIZE) {
        return readBatch(uniqueCodes);
      }
      const merged = new Map<string, FieldReadContext>();
      for (const batch of chunk(uniqueCodes, SCAFFOLD_GET_CHUNK_SIZE)) {
        for (const [key, value] of await readBatch(batch)) {
          merged.set(key, value);
        }
      }
      return merged;
    },

    async get(
      db: Database | DrizzleTransaction,
      codes: readonly string[],
      projection: ListProjection = readPlan().fields.detail,
      reader?: ListReader,
      { includeFieldReads = false, qualitySource }: ScaffoldGetOptions = {},
    ): Promise<{ data: ListReadRow[]; fieldReads?: PageFieldReadContexts }> {
      const uniqueCodes = uniq(codes);
      if (uniqueCodes.length === 0) return { data: [] };
      const plan = readPlan();
      const demand = compileReadDemand(entity, projection, plan.fields.detail);
      const resolvedProjection = demand.projection;
      plan.validate(resolvedProjection);
      const resolvedQualitySource =
        qualitySource ?? (uniqueCodes.length <= 1 ? "live" : "stored");
      const storedKeys = [
        ...new Set([
          ...(includeFieldReads ? (demand.facts?.stored ?? []) : []),
          ...plan.storedKeys(resolvedProjection, "detail"),
        ]),
      ];

      const readBatch = async (
        batchCodes: readonly string[],
      ): Promise<{
        data: ListReadRow[];
        fieldReads?: PageFieldReadContexts;
      }> => {
        const context = (
          await scaffold.context(db, {
            filters: { ids: [...batchCodes] },
            projection: resolvedProjection,
          })
        ).withReader(reader);
        const where = scaffold.plan(
          { ids: [...batchCodes] },
          { context },
        ).where;
        if (where === undefined) throw new Error("A read needs a WHERE");
        const selection = readRows(db, context, resolvedProjection, "detail");
        const rows = selection.load
          ? await selection.load(where, resolvedProjection)
          : await selection.select(
              { where, orderBy: [], limit: batchCodes.length, offset: 0 },
              resolvedProjection,
            );
        if (rows.length === 0) return { data: [] };
        const ids = rows.map((row) => listRowIdSchema.parse(row).id);
        const stored = storedKeys.length
          ? loadStoredDerived(db, entity, ids, storedKeys)
          : undefined;
        stored?.catch(() => undefined);
        const prefetched = plan.prefetch(
          db,
          ids,
          resolvedProjection,
          "detail",
          context,
          stored,
        );
        try {
          const hydrate = () =>
            plan.read(
              db,
              rows,
              resolvedProjection,
              context,
              resolvedQualitySource,
              prefetched,
              "detail",
            );
          return includeFieldReads
            ? await withPageFields(db, entity, rows, hydrate, {
                stored,
                demand,
                physicalColumns: selection.physicalColumns,
              })
            : { data: await hydrate() };
        } finally {
          await prefetched.abandon();
          await stored?.catch(() => undefined);
        }
      };

      if (uniqueCodes.length <= SCAFFOLD_GET_CHUNK_SIZE) {
        return readBatch(uniqueCodes);
      }
      const data: ListReadRow[] = [];
      const fieldReads = includeFieldReads
        ? new Map<string, FieldReadContext>()
        : undefined;
      for (const batch of chunk(uniqueCodes, SCAFFOLD_GET_CHUNK_SIZE)) {
        const part = await readBatch(batch);
        data.push(...part.data);
        if (fieldReads && part.fieldReads) {
          for (const [key, value] of part.fieldReads) {
            fieldReads.set(key, value);
          }
        }
      }
      return fieldReads ? { data, fieldReads } : { data };
    },

    /** {@link get} by internal ids, for writers that hold the row they wrote. */
    async getByIds(
      db: Database | DrizzleTransaction,
      ids: readonly string[],
      projection?: ListProjection,
      reader?: ListReader,
      options?: ScaffoldGetOptions,
    ) {
      if (ids.length === 0) return { data: [] };
      const uniqueIds = uniq(ids);
      // Apply population once in get, with explicit identities rather than default list filters.
      const codes: Array<{ id: string; code: string }> = [];
      for (const batch of chunk(uniqueIds, SCAFFOLD_GET_CHUNK_SIZE)) {
        const found = await unwrapDb(db)
          .select({
            id: sql<string>`${table.id}`,
            code: sql<string>`${table.shortcode}`,
          })
          .from(listTable)
          .where(inArray(table.id, batch));
        codes.push(...found);
      }
      const read = await scaffold.get(
        db,
        codes.map((row) => row.code),
        projection,
        reader,
        options,
      );
      // Rows come back keyed by public id; restore the requested id order.
      const byCode = new Map(
        read.data.map((row) => {
          const { id } = listRowIdSchema.parse(row);
          return [parseShortcode(id)?.shortcode ?? id, row] as const;
        }),
      );
      const codeOf = new Map(codes.map((row) => [row.id, row.code]));
      return {
        ...read,
        data: ids.flatMap((id) => {
          const code = codeOf.get(id);
          const row = code === undefined ? undefined : byCode.get(code);
          return row === undefined ? [] : [row];
        }),
      };
    },

    /** Numeric consumers receive only totals whose contributions are complete. */
    async totals<Filters extends object>(
      db: Database | DrizzleTransaction,
      filters: Filters,
      context?: ListContext,
    ): Promise<Record<string, number> | undefined> {
      const totals = await scaffold.totalSummary(db, filters, context);
      return totals === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(totals.sums).filter(
              ([key]) => !totals.incompleteSums.includes(key),
            ),
          );
    },

    /** Sums and publication completeness share the existing aggregate statement. */
    async totalSummary<Filters extends object>(
      db: Database | DrizzleTransaction,
      filters: Filters,
      context?: ListContext,
    ): Promise<
      { sums: Record<string, number>; incompleteSums: string[] } | undefined
    > {
      const totals = entitySummary[entity]?.list.totals ?? [];
      const keys = [...new Set(totals.flatMap((total) => total.keys))];
      if (keys.length === 0) return undefined;
      const prepared =
        context ??
        (await scaffold.context(db, {
          filters,
          readIntent: "count",
          includeTotals: true,
          projection: keys,
        }));
      const hasUnresolved = scaffold.hasResultFilters(filters);
      const unresolvedOnly =
        listResultMembershipCarrier.parse(filters).resultMembership ===
        "unresolved";
      const certain = scaffold.plan(filters, {
        context: prepared,
        ...(hasUnresolved ? { membership: "certain" } : {}),
        includeSearch: !hasUnresolved,
      }).where;
      const matched = sql`total_membership.certain`;
      const unresolved = sql`${matched} IS NOT TRUE`;
      const contributes = unresolvedOnly ? unresolved : matched;
      const resultKeys = new Set<string>(
        totals.flatMap((total) =>
          "requiresResults" in total ? (total.requiresResults ?? []) : [],
        ),
      );
      const matchingOnly = hasUnresolved
        ? sql` FILTER (WHERE ${contributes})`
        : sql``;
      // Aggregate declared related-record rollups once per owner and LEFT JOIN
      // instead of running a correlated subquery per matched root row.
      const rollupJoins: RollupTotalJoin[] = [];
      const rollupValues = new Map<string, SQL>();
      for (const key of keys) {
        const join = declaredRollupTotalJoin(
          entity,
          key,
          table,
          `total_rollup_${rollupJoins.length}`,
        );
        if (join !== null) {
          rollupJoins.push(join);
          rollupValues.set(key, join.value);
        }
      }
      const currentValues = new Map<string, SQL>();
      const sharedValues: SQL[] = [];
      for (const key of keys) {
        const field = derivedFields[key];
        if (
          !resultKeys.has(key) ||
          field?.shape !== "value" ||
          field.type !== "number"
        )
          continue;
        const name = sql.identifier(`v${sharedValues.length}`);
        const value =
          rollupValues.get(key) ??
          derivedValueSql(entity, derivedSql, key, prepared);
        sharedValues.push(
          sql`${hasUnresolved ? sql`CASE WHEN ${contributes} THEN ${value} END` : value} AS ${name}`,
        );
        currentValues.set(key, sql`${sql.identifier("total_values")}.${name}`);
      }
      const aggregateByKey = new Map<string, "sum" | "avg">();
      for (const total of totals) {
        const aggregate = total.aggregate === "avg" ? "avg" : "sum";
        for (const key of total.keys) aggregateByKey.set(key, aggregate);
      }
      const selections: Record<string, SQL<number | boolean | null>> = {};
      for (const [index, key] of keys.entries()) {
        const stored = fieldModel?.storage.find((field) => field.key === key);
        const aggregate = aggregateByKey.get(key) ?? "sum";
        if (aggregate === "avg") {
          selections[`sum_${index}`] =
            stored?.specialized === "minor-unit-money"
              ? sql<
                  number | null
                >`(avg(${storedFieldValueSql(entity, `"${getTableName(table)}"`, stored.column, "stored")})${matchingOnly})::double precision / 100.0`
              : sql<
                  number | null
                >`avg((${currentValues.get(key) ?? rollupValues.get(key) ?? listMetricSql(entity, key, derivedSql, table, prepared)})::numeric)${matchingOnly}::double precision`;
        } else {
          selections[`sum_${index}`] =
            stored?.specialized === "minor-unit-money"
              ? sql<string>`COALESCE(sum(${storedFieldValueSql(entity, `"${getTableName(table)}"`, stored.column, "stored")})${matchingOnly}, 0)::text`.mapWith(
                  (value) => minorToMoney(BigInt(value)),
                )
              : sql<number>`COALESCE(sum((${currentValues.get(key) ?? rollupValues.get(key) ?? listMetricSql(entity, key, derivedSql, table, prepared)})::numeric)${matchingOnly}, 0)::double precision`;
        }
      }
      if (hasUnresolved)
        selections.unresolved = sql<boolean>`COALESCE(bool_or(${unresolved}), false)`;
      for (const [index, total] of totals.entries()) {
        if (!("requiresResults" in total)) continue;
        const results = (total.requiresResults ?? []).map((key) => {
          const field = derivedFields[key];
          const currentValue =
            field?.shape === "value" && field.type === "number"
              ? (currentValues.get(key) ??
                rollupValues.get(key) ??
                derivedValueSql(entity, derivedSql, key, prepared))
              : undefined;
          const available = storedFieldAvailableSql(entity, key, table.id, {
            currentValue,
          });
          if (!available)
            throw new Error(
              `${entity}.totals.${total.id}: ${key} is not a published result`,
            );
          return available;
        });
        const live = total.keys.flatMap((key) => {
          const field = derivedFields[key];
          return field?.shape === "value" && field.type === "number"
            ? [
                currentValues.get(key) ??
                  rollupValues.get(key) ??
                  derivedValueSql(entity, derivedSql, key, prepared),
              ]
            : [];
        });
        // Current authoritative scalars can settle a contribution before publication.
        const ready = or(
          live.length === total.keys.length
            ? and(...live.map((value) => sql`${value} IS NOT NULL`))
            : undefined,
          and(...results),
        );
        selections[`incomplete_${index}`] =
          sql<boolean>`COALESCE(bool_or((${ready}) IS NOT TRUE)${matchingOnly}, false)`;
      }
      let query = unwrapDb(db).select(selections).from(listTable).$dynamic();
      for (const join of rollupJoins) {
        query = query.leftJoin(join.relation, join.on);
      }
      // Apply lexical admission once before the known and possible membership
      // checks. Admitted rows outside certain membership establish completeness.
      const possible = hasUnresolved
        ? scaffold.plan(filters, {
            context: prepared,
            membership: "possible",
            includeSearch: false,
          }).where
        : undefined;
      if (hasUnresolved) {
        query = query.innerJoinLateral(
          sql`(SELECT ${certain ?? sql`true`} AS certain OFFSET 0) total_membership`,
          unresolvedOnly
            ? sql`${unresolved} AND (${possible ?? sql`true`})`
            : sql`${matched} OR (${possible ?? sql`true`})`,
        );
      }
      // OFFSET 0 keeps sums and completeness from rerunning the same row scalar.
      if (sharedValues.length) {
        query = query.leftJoinLateral(
          sql`(SELECT ${sql.join(sharedValues, sql`, `)} OFFSET 0) total_values`,
          sql`true`,
        );
      }
      const [row] = await query.where(
        hasUnresolved ? searchCondition(filters) : certain,
      );
      const flags = totalFlagsSchema.parse(row);
      return {
        sums: Object.fromEntries(
          keys.flatMap((key, index) => {
            const raw = flags[`sum_${index}`];
            if (typeof raw !== "number" || !Number.isFinite(raw)) return [];
            return [[key, raw] as const];
          }),
        ),
        incompleteSums:
          flags.unresolved === true
            ? keys
            : [
                ...new Set(
                  totals.flatMap((total, index) =>
                    flags[`incomplete_${index}`] === true ? total.keys : [],
                  ),
                ),
              ],
      };
    },

    /** Narrow/internal consumers retain the selected raw shape and own their explicit computation. */
    async raw<Filters extends object, Raw = InferSelectModel<T>>(
      db: Database | DrizzleTransaction,
      request: ListRequest<Filters>,
      spec: Omit<ListHydration<Raw, Raw>, "hydrate"> & ListSelection<Raw>,
    ) {
      if (request.projection && listEntity)
        selectedListProjection(options.readSchema, request.projection);
      return scaffold.list(
        db,
        {
          ...request,
          projection: request.projection ?? [],
          includeMetrics: false,
        },
        { ...spec, hydrate: (rows) => rows },
      );
    },
    /**
     * One list read: where → order → page → rows → hydrate. A
     * `count` read never runs the row query or hydration.
     */
    async list<Filters extends object, Out, Row = InferSelectModel<T>>(
      db: Database | DrizzleTransaction,
      request: ListRequest<Filters>,
      spec: ListSpec<Row, Out>,
    ): Promise<{
      data: Out[];
      fieldReads?: PageFieldReadContexts;
      count?: number;
      hasNextPage: boolean;
      unresolvedCount?: number;
      incompleteSums?: string[];
      groups?: ListGroupSummary[];
      margins?: ListGroupMargin[];
      memberships?: ListGroupMembership[];
      membershipCount?: number;
      metrics?: Record<string, ListGroupMetric>;
      batches?: ListBatch[];
    }> {
      // Keep the PgTable object: interpolating an aliased table into SQL
      // emits only its alias, while Drizzle's FROM builder names its origin.
      const source = listTable;
      // Filters, sorts, grouping and admitted metrics prepare before SQL.
      // Display-only prepares load beside the id and row queries for hydration.
      const context =
        spec.context ??
        (await scaffold.context(db, request, [], { projection: false }));
      const hydrationContext =
        spec.context || request.readIntent === "count"
          ? Promise.resolve(spec.context ?? context)
          : scaffold
              .context(db, request, context.entries(), { nested: false })
              .then((full) => context.with(full));
      hydrationContext.catch(() => {
        // SILENT: hydration awaits and surfaces this rejection; only a page
        // that fails or returns no rows first leaves it unread.
      });
      const filterPlan = scaffold.plan(request.filters, { context });
      const filtered = "where" in spec ? spec.where : filterPlan.where;
      const nesting = listNestingFromFilters(request.filters);
      const { fold, foldGroupLeaderId, memberScopeWhere } =
        await resolveListFoldRequest(db, entity, request.filters, options.fold);
      const parent = nesting.scope === "flat" ? null : treeParent();
      if (parent && spec.count)
        throw new Error(`${entity} counts its own FROM and cannot nest`);
      const nestedWhere =
        nesting.scope === "flat" || !parent
          ? filtered
          : and(filtered, nestingCondition(nesting, parent, filtered, context));
      const where =
        memberScopeWhere === undefined
          ? nestedWhere
          : and(nestedWhere, memberScopeWhere);
      const projection = request.projection ?? pageFields();
      const { take, skip } = buildTakeSkip(request.pagination);
      const readIntent = request.readIntent ?? "page";
      // A scope's batch rows ride on its first page only.
      const batchRows =
        readIntent === "page" &&
        skip === 0 &&
        parent &&
        (nesting.scope === "roots" || nesting.scope === "children") &&
        nesting.batches === true
          ? treeBatch() === null
            ? Promise.resolve([])
            : listBatches(db, parent, filtered, nesting, context)
          : undefined;
      batchRows?.catch(() => {
        // SILENT: the page awaits this same promise and surfaces its failure.
      });
      const includeCount =
        request.includeCount !== false || readIntent === "count";
      // Sections lead the total order, so a page never splits a section the
      // summary query counts whole.
      const group =
        readIntent === "count" ? [] : scaffold.group(request.filters, context);
      if (group.length && spec.count && !spec.joins)
        throw new Error(
          `${entity} counts its own FROM; pass its joins to group the list`,
        );
      // A count never orders, and skipped the prepares a derived sort reads.
      const recordOrder =
        readIntent === "count"
          ? []
          : (spec.orderBy ??
            filterPlan.order(request.sorts, {
              tieBreaker: spec.tieBreaker,
            }));
      const page: ListPage = {
        where,
        orderBy: [...group.flatMap(groupOrderBy), ...recordOrder],
        limit: take,
        offset: skip,
      };
      const load = spec.load;
      const loadIds = load
        ? async (
            ids: readonly string[],
            selected: ListProjection,
          ): Promise<Row[]> => {
            if (ids.length === 0) return [];
            const loaded = await load(inArray(table.id, [...ids]), selected);
            const byId = new Map(loaded.map((row) => [row.id, row]));
            return ids.flatMap((id) => {
              const row = byId.get(id);
              return row ? [row] : [];
            });
          }
        : undefined;
      const selectRows = loadIds
        ? async (
            clauses: ListPage,
            selected: ListProjection,
          ): Promise<Row[]> => {
            // SAFETY: T extends PgTable; this erases only the generic FROM constraint.
            const ids = await unwrapDb(db)
              .select({ id: sql<string>`${table.id}` })
              .from(source)
              .where(clauses.where)
              .orderBy(...clauses.orderBy)
              .limit(clauses.limit)
              .offset(clauses.offset);
            return loadIds(
              ids.map((row) => row.id),
              selected,
            );
          }
        : (spec.select ??
          (async (clauses: ListPage) => {
            // Keep Drizzle's root table and column decoders.
            // SAFETY: T extends PgTable; erase only the generic FROM constraint.
            const root: PgTable = table;
            // SAFETY: selecting only the root table's columns preserves Row,
            // including its Drizzle decoders.
            return (await unwrapDb(db)
              .select(getTableColumns(root))
              .from(root)
              .where(clauses.where)
              .orderBy(...clauses.orderBy)
              .limit(clauses.limit)
              .offset(clauses.offset)) as Row[];
          }));
      let prefetched: ListPagePrefetch | undefined;
      let storedMeta: Promise<PageStoredMeta> | undefined;
      let pendingChildCounts: Promise<Map<string, number>> | undefined;
      // The id/count projection binds no fields, so it carries no envelope.
      const demand =
        spec.envelopeFields && compileReadDemand(entity, spec.envelopeFields);
      const withEnvelope = demand?.facts != null;
      const storedKeys = [
        ...new Set([
          ...(demand?.facts?.stored ?? []),
          ...(spec.storedKeys ?? []),
        ]),
      ];
      const prefetchPage = (ids: readonly string[]) => {
        storedMeta = storedKeys.length
          ? loadStoredDerived(db, entity, ids, storedKeys)
          : undefined;
        storedMeta?.catch(() => undefined); // Hydration surfaces the rejection.
        prefetched = spec.prefetch?.(ids, projection, storedMeta);
      };
      // Folding is disabled whenever the list is grouped by a dimension so
      // sections never leak counts or duplicate rows across sections.
      const activeFold = group.length === 0 ? fold : undefined;
      const useEntityKindCount =
        includeCount &&
        !activeFold &&
        foldGroupLeaderId === undefined &&
        !("where" in spec) &&
        !spec.count &&
        scaffold.countsAllLiveRows(request.filters);
      const foldedLeadersCte = (orderBy: readonly SQL[]) => {
        if (!activeFold) throw new Error("Missing fold config");
        const foldAlias = "fold_entry";
        const sizeFields = activeFold.sizeDiffFields(foldAlias);
        const nonSizeFields = activeFold.nonSizeDiffFields(foldAlias);
        const sizeCols = sizeFields.map((_, index) =>
          sql.identifier(`fold_s${index}`),
        );
        const nonSizeCols = nonSizeFields.map((_, index) =>
          sql.identifier(`fold_n${index}`),
        );
        const matchedBase = unwrapDb(db)
          .select({
            id: sql<string>`${table.id}`,
            ordinal: orderBy.length
              ? sql<number>`row_number() OVER (ORDER BY ${sql.join([...orderBy], sql`, `)})`
              : sql<number>`1`,
            fold_brand: activeFold.partitionBrand(foldAlias),
            fold_key: activeFold.partitionKey(foldAlias),
            ...Object.fromEntries(
              sizeFields.map((expr, index) => [`fold_s${index}`, expr]),
            ),
            ...Object.fromEntries(
              nonSizeFields.map((expr, index) => [`fold_n${index}`, expr]),
            ),
          })
          .from(source)
          .$dynamic();
        const matched = activeFold.joins(matchedBase, foldAlias).where(where);
        const sizeDiffSql = sizeCols.length
          ? sql`(${sql.join(
              sizeCols.map((col) => sql`min(${col}) <> max(${col})`),
              sql` OR `,
            )})`
          : sql`false`;
        const nonSizeDiffSql = nonSizeCols.length
          ? sql`(${sql.join(
              nonSizeCols.map((col) => sql`min(${col}) <> max(${col})`),
              sql` OR `,
            )})`
          : sql`false`;
        const matchedCols = [
          sql.identifier("id"),
          sql.identifier("ordinal"),
          sql.identifier("fold_brand"),
          sql.identifier("fold_key"),
          ...sizeCols,
          ...nonSizeCols,
        ];
        return sql`
          WITH matched(${sql.join(matchedCols, sql`, `)}) AS (${matched}),
          leaders AS (
            SELECT
              (array_agg(id ORDER BY ordinal ASC))[1] AS id,
              min(ordinal) AS ordinal,
              count(*)::int AS member_count,
              (${sizeDiffSql} AND NOT ${nonSizeDiffSql}) AS is_sizes_only
            FROM matched
            GROUP BY fold_brand, fold_key
          )`;
      };
      const countFoldedLeaders = async (): Promise<number> => {
        const { rows } = await unwrapDb(db).execute<{ count: number }>(
          sql`${foldedLeadersCte([])} SELECT count(*)::int AS count FROM leaders`,
        );
        return rows[0]?.count ?? 0;
      };
      const loadRowsByIds = async (ids: readonly string[]): Promise<Row[]> => {
        if (ids.length === 0) return [];
        const rows = await (loadIds
          ? loadIds(ids, projection)
          : selectRows(
              {
                ...page,
                where:
                  !spec.joins &&
                  (!spec.select || spec.scaffoldPagination === true)
                    ? and(notDeleted(table), inArray(table.id, [...ids]))
                    : and(where, inArray(table.id, [...ids])),
                orderBy: [],
                limit: ids.length,
                offset: 0,
              },
              projection,
            ));
        const keyed = new Map(
          rows.map((row) => [listRowIdSchema.parse(row).id, row]),
        );
        return ids.flatMap((id) => {
          const row = keyed.get(id);
          return row === undefined ? [] : [row];
        });
      };
      const readFoldedPage = async (): Promise<{
        data: Row[];
        count: number | undefined;
        hasNextPage: boolean;
        folds: ReadonlyMap<string, NonNullable<ListGroupFold>>;
      }> => {
        const { rows: rawLeaders } = await unwrapDb(db).execute<
          Record<string, unknown>
        >(sql`
          ${foldedLeadersCte(page.orderBy)}
          SELECT
            id::text AS id,
            member_count AS "memberCount",
            is_sizes_only AS "isSizesOnly",
            ${includeCount ? sql`count(*) OVER ()::int` : sql`NULL::int`} AS total
          FROM leaders
          ORDER BY ordinal ASC
          LIMIT ${includeCount ? page.limit : page.limit + 1}
          OFFSET ${page.offset}
        `);
        const leaders = z.array(foldedLeaderRowSchema).parse(rawLeaders);
        const count = includeCount
          ? (leaders[0]?.total ??
            (page.offset === 0 && page.limit > 0
              ? 0
              : await countFoldedLeaders()))
          : undefined;
        const hasNextPage =
          count === undefined
            ? leaders.length > page.limit
            : page.offset + page.limit < count;
        const pageLeaders = leaders.slice(0, page.limit);
        const pageIds = pageLeaders.map((leader) => leader.id);
        const folds = new Map<string, NonNullable<ListGroupFold>>();
        for (const leader of pageLeaders) {
          if (leader.memberCount >= 2) {
            folds.set(leader.id, {
              count: leader.memberCount,
              kind: leader.isSizesOnly ? "sizes" : "versions",
            });
          }
        }
        if (pageIds.length > 0) prefetchPage(pageIds);
        const data = await loadRowsByIds(pageIds);
        return { data, count, hasNextPage, folds };
      };
      const entityKindSql = sqlEnumConstant(entitySchema, entity);
      const entityKindCountSql = sql<number>`GREATEST(0, (
        coalesce((SELECT "liveCount" FROM "EntityKindCount" WHERE kind = ${entityKindSql}), 0)
        + coalesce((SELECT sum(delta)::int FROM "EntityKindCountDelta" WHERE kind = ${entityKindSql}), 0)
      ))::int`;
      const readEntityKindCount = () =>
        unwrapDb(db)
          .execute<{ count: number }>(
            sql`SELECT ${entityKindCountSql} AS count`,
          )
          .then((res) => res.rows[0]?.count ?? 0);
      const readLoadedPage =
        loadIds && !spec.count
          ? () =>
              traceListPageWithCount(async (span) => {
                // Uncounted pages and unfiltered pages using O(1) EntityKindCount
                // select only a bounded id window so Postgres can short-circuit
                // via the sort index instead of computing `count(*) OVER ()`.
                // Embedding `entityKindCountSql` as an uncorrelated scalar
                // InitPlan keeps the page read to a single SQL statement.
                const ids = await unwrapDb(db)
                  .select({
                    id: sql<string>`${table.id}`,
                    ...(includeCount
                      ? {
                          total: useEntityKindCount
                            ? entityKindCountSql
                            : sql<number>`count(*) OVER ()::int`,
                        }
                      : {}),
                  })
                  .from(source)
                  .where(page.where)
                  .orderBy(...page.orderBy)
                  .limit(page.limit + (includeCount ? 0 : 1))
                  .offset(page.offset);
                // With a positive LIMIT, an empty first page proves the total is zero.
                // Later empty pages need a count because OFFSET may hide matches.
                const count = includeCount
                  ? (ids[0]?.total ??
                    (page.offset === 0 && page.limit > 0
                      ? 0
                      : useEntityKindCount
                        ? await readEntityKindCount()
                        : await countWhere(db, table, where, source)))
                  : undefined;
                const hasNextPage =
                  count === undefined
                    ? ids.length > page.limit
                    : page.offset + page.limit < count;
                const pageIds = ids.slice(0, page.limit).map((row) => row.id);
                prefetchPage(pageIds);
                const data = await loadIds(pageIds, projection);
                span.setAttributes({
                  "db.result_count": data.length,
                  ...(count === undefined ? {} : { "db.total_count": count }),
                  "list.rows": data.length,
                });
                return { data, count, hasNextPage };
              })
          : undefined;
      try {
        const [pageResult, unresolvedCount] = await Promise.all([
          withListReadTracing(
            { entity, fields: projection.length },
            async () => {
              const needsEvidenceMetrics =
                request.includeMetrics !== false &&
                generatedEntityListFields[entity].evidenceMetrics.length > 0;
              const runGroupedQuery = (limit: number, offset: number) =>
                readGroupedQuery({
                  db,
                  source,
                  id: sql`${table.id}`,
                  code: sql`${table.shortcode}`,
                  where,
                  joins: spec.joins,
                  groups: group,
                  evidence: compileEvidenceMetrics({
                    entity,
                    groupBy: listGroupByFromFilters(request.filters),
                    rows: rowsSql,
                    context,
                  }),
                  // Evidence refinements own their sums and coverage; do not
                  // compute the replaced root rollup over the full population.
                  metrics: generatedEntityListFields[entity].metrics
                    .filter(
                      ({ key }) =>
                        !generatedEntityListFields[entity].evidenceMetrics.some(
                          (metric) => metric.key === key,
                        ),
                    )
                    .map(({ key }) => ({
                      key,
                      value: listMetricSql(
                        entity,
                        key,
                        derivedSql,
                        table,
                        context,
                      ),
                    })),
                  order: recordOrder,
                  limit,
                  offset,
                });
              const [groupedPage, foldedMetricsPage] =
                readIntent === "page" && activeFold
                  ? [
                      null,
                      needsEvidenceMetrics ? await runGroupedQuery(0, 0) : null,
                    ]
                  : readIntent === "page" &&
                      (group.length > 0 || needsEvidenceMetrics)
                    ? [await runGroupedQuery(take, skip), null]
                    : [null, null];
              if (groupedPage?.ids.length) prefetchPage(groupedPage.ids);
              const foldMap = new Map<string, NonNullable<ListGroupFold>>();
              const result = groupedPage
                ? {
                    count:
                      includeCount || group.length > 0
                        ? groupedPage.count
                        : undefined,
                    // A zero page size reads only the summaries; it has no next page.
                    hasNextPage:
                      take > 0 && skip + take < groupedPage.membershipCount,
                    data: await loadRowsByIds(groupedPage.ids),
                  }
                : activeFold && readIntent === "count"
                  ? {
                      data: [] as Row[],
                      count: await countFoldedLeaders(),
                      hasNextPage: false,
                    }
                  : activeFold
                    ? await readFoldedPage().then((folded) => {
                        for (const [id, info] of folded.folds)
                          foldMap.set(id, info);
                        return {
                          data: folded.data,
                          count: folded.count,
                          hasNextPage: folded.hasNextPage,
                        };
                      })
                    : readIntent !== "count" && readLoadedPage
                      ? await readLoadedPage()
                      : await readFlatSelectedPage({
                          db,
                          readIntent,
                          includeCount,
                          take,
                          page,
                          projection,
                          selectRows,
                          selectWithCount: spec.selectWithCount,
                          customCount: spec.count,
                          useEntityKindCount,
                          entityKindCountSql,
                          readEntityKindCount,
                          where,
                        });
              const { data, count } = result;
              const hasNextPage =
                "hasNextPage" in result
                  ? result.hasNextPage
                  : count !== undefined && skip + take < count;
              const batches = await batchRows;
              const grouped = {
                ...(groupedPage
                  ? {
                      metrics: groupedPage.metrics,
                      ...(group.length
                        ? {
                            groups: groupedPage.groups,
                            margins: groupedPage.margins,
                            memberships: groupedPage.memberships,
                            membershipCount: groupedPage.membershipCount,
                          }
                        : {}),
                    }
                  : foldedMetricsPage
                    ? { metrics: foldedMetricsPage.metrics }
                    : {}),
                ...(batches === undefined ? {} : { batches }),
              };
              if (readIntent === "count" || data.length === 0) {
                return {
                  data: [],
                  count,
                  hasNextPage,
                  ...grouped,
                };
              }
              return withListReadTracing({ rows: data.length }, async () => {
                const context = await hydrationContext;
                if (withEnvelope || storedKeys.length) {
                  const ids = data.map((row) => listRowIdSchema.parse(row).id);
                  storedMeta ??= storedKeys.length
                    ? loadStoredDerived(db, entity, ids, storedKeys)
                    : Promise.resolve(new Map());
                  storedMeta.catch(() => {
                    // SILENT: withPageFields awaits this same promise and surfaces its failure.
                  });
                  prefetched ??= spec.prefetch?.(ids, projection, storedMeta);
                }
                if (parent) {
                  const rawCodes: string[] = [];
                  let allHaveShortcode = true;
                  for (const row of data) {
                    if (
                      row !== null &&
                      typeof row === "object" &&
                      "shortcode" in row &&
                      typeof row.shortcode === "string"
                    ) {
                      rawCodes.push(
                        parseShortcode(row.shortcode)?.shortcode ??
                          row.shortcode,
                      );
                    } else {
                      allHaveShortcode = false;
                      break;
                    }
                  }
                  if (allHaveShortcode && rawCodes.length > 0) {
                    pendingChildCounts = childCounts(
                      db,
                      parent,
                      filtered,
                      rawCodes,
                    );
                    pendingChildCounts.catch(() => {
                      // SILENT: the page awaits this same promise and surfaces its failure.
                    });
                  }
                }
                const hydrate = () =>
                  spec.hydrate(data, projection, context, prefetched);
                const complete = withEnvelope
                  ? await withPageFields(db, entity, data, hydrate, {
                      stored: storedMeta,
                      physicalColumns: spec.physicalColumns,
                      projection,
                      demand,
                    })
                  : { data: await hydrate(), fieldReads: undefined };
                const diffMap =
                  foldGroupLeaderId !== undefined && options.fold
                    ? await options.fold.memberDiffs(
                        db,
                        data.map((row) => listRowIdSchema.parse(row).id),
                      )
                    : new Map<string, string>();
                const hydrated = attachFoldMetadata(
                  data,
                  complete.data,
                  foldMap,
                  diffMap,
                );
                if (!parent)
                  return {
                    ...complete,
                    data: hydrated,
                    count,
                    hasNextPage,
                    ...grouped,
                  };
                const codeOf = (row: Out) => {
                  const { id } = listRowIdSchema.parse(row);
                  return parseShortcode(id)?.shortcode ?? id;
                };
                const counts = pendingChildCounts
                  ? await pendingChildCounts
                  : await childCounts(
                      db,
                      parent,
                      filtered,
                      hydrated.map(codeOf),
                    );
                return {
                  // SAFETY: `codeOf` parsed each hydrated row as an object; adding
                  // `childCount` keeps every field the row's `Out` type declares.
                  data: hydrated.map(
                    (row) =>
                      Object.assign({}, row as object, {
                        childCount: counts.get(codeOf(row)) ?? 0,
                      }) as Out,
                  ),
                  fieldReads: complete.fieldReads,
                  count,
                  hasNextPage,
                  ...grouped,
                };
              });
            },
          ),
          includeCount
            ? scaffold.unresolvedCount(db, request.filters, context)
            : undefined,
        ]);
        return { ...pageResult, unresolvedCount };
      } finally {
        await prefetched?.abandon();
        await storedMeta?.catch(() => undefined);
        await pendingChildCounts?.catch(() => undefined);
      }
    },
  };
  const { list: _executeList, ...publicScaffold } = scaffold;
  const result = {
    ...publicScaffold,
    evidence: readDeclaration.evidence,
    optionCount(): SQL | undefined {
      const key = readDeclaration.optionCount;
      return key ? declaredRollup(entity, key, table) : undefined;
    },
    optionKind: readDeclaration.optionKind,
    optionSearch: readDeclaration.optionSearch,
    optionDetail: readDeclaration.optionDetail,
    graphMetadata: readDeclaration.graphMetadata,
    monthlySpendScope: readDeclaration.monthlySpendScope,
    fencedSuggestionInputs: readDeclaration.fencedSuggestionInputs,
    breadcrumb: readDeclaration.breadcrumb,
    activityAmountColumn(): string | undefined {
      if (!readDeclaration.activityRailAmount) return undefined;
      const rail = entitySummary[entity].list.rail;
      const money = fieldModel?.storage.find(
        (slot) =>
          slot.specialized === "minor-unit-money" &&
          rail?.some((entry) => entry.field === slot.key),
      );
      if (!money?.column)
        throw new Error(`No stored rail money field for ${entity} activity`);
      return money.column;
    },
    optionDates: readDeclaration.optionDates,
    search: readDeclaration.search,
    /**
     * The record's label wherever it is named by reference. A computed
     * `titleField` is its own label, so a record and every link to it share
     * one expression; `read.title` is only for a label that differs.
     */
    title(): SQL | undefined {
      const computed =
        readDeclaration.title ??
        result.valueSql(entitySummary[entity].titleField);
      if (computed) return sql`(${computed})::text`;
      const title = fieldModel?.fields.find(
        (field) => field.readKey === entitySummary[entity].titleField,
      );
      const stored = fieldModel?.storage.find(
        (field) => field.key === title?.key,
      );
      const column = tableColumns.find(
        (entry) => entry.name === stored?.column,
      );
      return column ? sql`(${column})::text` : undefined;
    },
    /**
     * A read key's row SQL against the table's own name: its declared column
     * or single-expression derived value. Write receipts select it for a key
     * with no stored column, so a list read and a receipt share one owner.
     */
    valueSql(key: string): SQL | undefined {
      const column = readDeclaration.columns?.[key];
      if (typeof column === "function") return column(ListContext.empty);
      if (column instanceof SQL) return column;
      return (
        derivedSelectSql(entity, derivedSql, key, ListContext.empty) ??
        undefined
      );
    },
    /** The keys a page and a single-record read load by default. */
    get fields() {
      return readPlan().fields;
    },
  };
  return result;
}

/** Any entity's scaffold, as the kernel and generic modules receive it. */
export type EntityListScaffold = ReturnType<
  typeof listScaffold<SortableEntity, ListScaffoldTable, never>
>;
type ListScaffoldTable = PgTable & {
  id: AnyColumn;
  deletedAt?: AnyColumn;
  createdAt: AnyColumn;
  updatedAt?: AnyColumn;
  shortcode: AnyColumn;
};

/**
 * The key a row contributes to a value facet, as the filter value a pick
 * sends: the enum value, `true`/`false`, `has`/`none`, or the referenced
 * row's public shortcode (NULL is No value, a dangling or soft-deleted
 * reference included). A text array contributes each element.
 */
const PRESENCE = presenceFilter.unwrap().enum;

const facetValueSql = (
  entity: Entity,
  descriptor: DeclaredFilterDescriptor,
  {
    value,
    kind,
    reference,
  }: Pick<FilterColumn, "value" | "kind" | "reference">,
): SQL | null => {
  switch (descriptor.kind) {
    case "boolean":
      return kind === "boolean" ? sql`${value}` : sql`(${value}) IS NOT NULL`;
    case "presence":
      return kind === "boolean"
        ? sql`CASE WHEN (${value}) THEN ${PRESENCE.has}::text ELSE ${PRESENCE.none}::text END`
        : sql`CASE WHEN (${value}) IS NULL THEN ${PRESENCE.none}::text ELSE ${PRESENCE.has}::text END`;
    case "multiselect":
      return descriptor.stored?.array ? sql`unnest(${value})` : sql`${value}`;
    case "idMulti": {
      // A derived value with no reference is already the public shortcode its
      // filter compares.
      if (descriptor.derived && reference === null) return sql`${value}`;
      const target = Object.keys(SHORTCODE_TABLE).find(
        (key): key is ShortcodeEntity => key === reference,
      );
      const dbTable = target ? entityManifest[target].dbTable : null;
      if (!target || dbTable === null)
        throw new Error(
          `${entity}.${descriptor.columnId} references ${String(reference)}, which has no shortcode table`,
        );
      return sql`(SELECT ref."shortcode" FROM ${sql.identifier(dbTable)} ref WHERE ref.${sql.identifier(projectedReferenceColumn(entity, descriptor.columnId))} = ${value}${
        entityManifest[target].softDelete
          ? sql` AND ${notDeleted("ref")}`
          : sql``
      })`;
    }
    default:
      return null;
  }
};
