import {
  CURRENT_MEMBER_FILTER,
  UNRESOLVABLE_ENTITY_FILTER,
} from "./values/filter.ts";
import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import type { ParseableSchema } from "./parseable-schema";
import { z } from "zod";

/** The one page-size ceiling and default every list boundary shares. */
export const MAX_PAGE_SIZE = 500;
export const DEFAULT_PAGE_SIZE = 10;
/** Maximum shortcodes accepted in a kernel list `filters.ids` selector. */
export const MAX_LIST_FILTER_IDS = 500;

/** Direction shared by ordered lists, timelines, and related views. */
export const sortDirection = z.enum(["asc", "desc"]);

const sortParams = z.object({
  orderBy: z.string().default("createdAt"),
  direction: sortDirection.default("asc"),
});

export const MAX_SORTS = 3;

/**
 * List `sort` input: a shift-click stack of `{orderBy, direction}`, primary
 * first. `normalizeSorts` dedupes and caps it once at the transport boundary.
 */
const sortInput = z.array(sortParams).min(1).max(MAX_SORTS);

/**
 * Deliberately as wide as the schema's OUTPUT, not its `.min(1)` constraint —
 * `normalizeSorts` consumes parsed input, so narrowing here only breaks the
 * consumers.
 *
 * The caller-facing type comes from zod inference, so `sort: []` compiles and
 * then 400s at runtime. That cost a product page ("No locations are an
 * instance of this product" over a product with fourteen) and a silently empty
 * filter dropdown. Making it a compile error means a non-empty TUPLE in the
 * schema itself, which changes the JSON Schema MCP advertises from a plain
 * array to `prefixItems` — a worse trade than a test.
 */
export type SortInput = SortParams[];

export const normalizeSorts = (sort: SortInput): SortParams[] => {
  const seen = new Set<string>();
  const out: SortParams[] = [];
  for (const s of sort) {
    if (seen.has(s.orderBy)) continue;
    seen.add(s.orderBy);
    out.push(s);
    if (out.length === MAX_SORTS) break;
  }
  return out;
};

type NonEmptyStringArray = readonly [string, ...string[]];

const createSortParamsSchema = <
  TFields extends NonEmptyStringArray,
  TDefault extends TFields[number],
>(
  fields: TFields,
  defaultOrderBy: TDefault,
) => {
  const single = z.object({
    orderBy: z.enum(fields).default(defaultOrderBy),
    direction: sortDirection.default("asc"),
  });
  return z.array(single).min(1).max(MAX_SORTS);
};

export const presenceFilter = z.enum(["has", "none"]).optional();
export type PresenceFilter = z.infer<typeof presenceFilter>;

/**
 * Accept one value or a set of them for the same filter — the shape a
 * multi-select column filter produces.
 *
 * A union rather than a bare array so existing SCALAR callers keep working:
 * these `*FilterFields` are spread into the MCP tool inputs via
 * `mcpListInputFields`, and an LLM (or an old link) passing `trade: "drywall"`
 * must stay valid. Repos resolve either shape through `eqAny`.
 */
export const oneOrMany = <T extends z.ZodTypeAny>(schema: T) =>
  z.union([schema, z.array(schema)]);

const isValueList = <T>(value: T | readonly T[]): value is readonly T[] =>
  Array.isArray(value);

/** Reads a parsed {@link oneOrMany} value as a list for in-memory matching. */
export const oneOrManyValues = <T>(
  value: T | readonly T[] | undefined,
): readonly T[] | undefined => {
  if (value === undefined) return undefined;
  return isValueList(value) ? value : [value];
};

/**
 * A route asked for an exact entity filter, but its value was not a valid
 * shortcode. This value is deliberately NOT a shortcode: the route boundary
 * produces it, and the list query's live-row shortcode subquery resolves it to
 * no ids so the request matches nothing. Ordinary entity-id inputs keep the canonical
 * shortcode schema, inferred brand, and published regex.
 *
 * Keeping this distinct from omission is load-bearing. Omitted filters are
 * unrestricted; a requested but invalid filter must never widen into one.
 */
/**
 * A single exact-entity filter that accepts only the internal match-nothing
 * value in addition to its canonical shortcode schema.
 *
 * The union's JSON metadata is DERIVED from the canonical schema. Publishing
 * its pattern at the field level keeps MCP clients on the public shortcode
 * contract: the internal value can round-trip through JSON transport, but is not
 * advertised as a valid external id. The output type deliberately exposes the
 * sentinel as a separate literal alongside the canonical brand, so internal
 * callers must handle the invalid-filter state instead of treating it as an
 * entity id. Only the URL filter boundary produces that literal.
 */
const filterWithShape = <T extends z.ZodTypeAny>(
  schema: T,
  jsonSchema: { type?: unknown; pattern?: unknown; description?: string },
) => {
  return z.union([schema, z.literal(UNRESOLVABLE_ENTITY_FILTER)]).meta({
    type: jsonSchema.type,
    pattern: jsonSchema.pattern,
    description: jsonSchema.description,
  });
};

export const entityFilter = <T extends z.ZodTypeAny>(schema: T) =>
  filterWithShape(schema, z.toJSONSchema(schema));

export const entityFilterList = <T extends z.ZodTypeAny>(schema: T) =>
  oneOrMany(entityFilter(schema));

/**
 * An entity filter that also accepts named tokens beside canonical shortcodes:
 * `@me`, the signed-in member, which the entity kernel resolves before any
 * repository reads it, and a declaration's own sentinels (`@household`).
 * Unlike the internal match-nothing value, tokens are public, so the
 * published pattern advertises them beside the shortcode pattern.
 */
const tokenFilter = <T extends z.ZodTypeAny>(
  schema: T,
  tokens: readonly [string, ...string[]],
) => {
  const jsonSchema = z.toJSONSchema(schema);
  const shortcode = String(jsonSchema.pattern).replace(/^\^|\$$/gu, "");
  const sentinels = tokens.filter((token) => token !== CURRENT_MEMBER_FILTER);
  const member = tokens.includes(CURRENT_MEMBER_FILTER)
    ? `, ${CURRENT_MEMBER_FILTER} for the signed-in member`
    : "";
  return z
    .union([
      filterWithShape(schema, jsonSchema),
      ...tokens.map((token) => z.literal(token)),
    ])
    .meta({
      type: jsonSchema.type,
      pattern: `^(?:${tokens.join("|")}|${shortcode})$`,
      description: `${String(jsonSchema.description)}${member}${sentinels.length === 0 ? "" : `, or ${sentinels.join(" / ")}`}`,
    });
};

export const tokenFilterList = <T extends z.ZodTypeAny>(
  schema: T,
  tokens: readonly [string, ...string[]],
) => oneOrMany(tokenFilter(schema, tokens));

/** A Ledger Party filter offering `@me` (ADR 0018). */
export const partyFilter = <T extends z.ZodTypeAny>(schema: T) =>
  tokenFilter(schema, [CURRENT_MEMBER_FILTER]);

/** A Ledger Party filter offering `@me` (ADR 0018), plus any declared sentinels. */
export const partyFilterList = <T extends z.ZodTypeAny>(
  schema: T,
  sentinels: readonly string[] = [],
) => tokenFilterList(schema, [CURRENT_MEMBER_FILTER, ...sentinels]);

const paginationParams = z.object({
  pageIndex: z.number().int().min(0).default(0),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(DEFAULT_PAGE_SIZE),
});

const defaultPagination = paginationParams.default({
  pageIndex: 0,
  pageSize: DEFAULT_PAGE_SIZE,
});

export const sortPaginationFields = {
  sort: sortInput.default([{ orderBy: "createdAt", direction: "desc" }]),
  pagination: defaultPagination,
};

export const createSortPaginationFields = <
  TFields extends NonEmptyStringArray,
  TDefault extends TFields[number],
>(opts: {
  sortableFields: TFields;
  defaultSort: TDefault;
}) => ({
  sort: createSortParamsSchema(opts.sortableFields, opts.defaultSort).default([
    { orderBy: opts.defaultSort, direction: "desc" },
  ]),
  pagination: defaultPagination,
});

export const buildTakeSkip = (pagination: PaginationParams) => {
  return {
    skip: pagination.pageIndex * pagination.pageSize,
    take: pagination.pageSize,
  };
};

export type PaginationParams = z.infer<typeof paginationParams>;
export type SortParams = z.infer<typeof sortParams>;

/** Maximum categorical (non-time-bucketed) dimensions in a grouped query. */
const MAX_GROUP_CATEGORICAL_DIMENSIONS = 3;
/** Maximum total dimensions in a grouped query (3 categorical + 1 time bucket). */
export const MAX_GROUP_DIMENSIONS = 4;

/** One dimension; ordering in a request is the grouping hierarchy. */
const listGroupBySchema = z
  .object({
    key: z.string().min(1),
    level: z.number().int().positive().optional(),
    bucket: z.enum(["day", "week", "month", "quarter", "year"]).optional(),
  })
  .strict()
  .meta({ id: "ListGroupBy" });
export type ListGroupBy = z.infer<typeof listGroupBySchema>;
export const listGroupByDimensionsSchema = z
  .array(listGroupBySchema)
  .max(MAX_GROUP_DIMENSIONS)
  .refine(
    (dimensions) =>
      new Set(dimensions.map(({ key }) => key)).size === dimensions.length,
    "Group dimensions must have distinct keys",
  )
  .refine(
    (dimensions) =>
      dimensions.length <= MAX_GROUP_CATEGORICAL_DIMENSIONS ||
      dimensions.filter(({ bucket }) => bucket !== undefined).length === 1,
    "A fourth group dimension requires one time-bucketed dimension alongside three categorical dimensions",
  );

export const listGroupMembershipSchema = z
  .object({
    id: z.string().min(1),
    path: z.array(z.string()).min(1).max(MAX_GROUP_DIMENSIONS),
  })
  .meta({ id: "ListGroupMembership" });
export type ListGroupMembership = z.infer<typeof listGroupMembershipSchema>;

export const listGroupMetricSchema = z
  .object({
    sum: z.number().nullable(),
    presentCount: z.number().int().nonnegative(),
    totalCount: z.number().int().nonnegative(),
    coverage: z.number().min(0).max(1).nullable(),
  })
  .meta({ id: "ListGroupMetric" });
export type ListGroupMetric = z.infer<typeof listGroupMetricSchema>;

/** Full-filter distinct canonical counts for every nonempty path prefix. */
export const listGroupSummarySchema = z
  .object({
    /** JSON-encoded path; never join path components with a delimiter. */
    key: z.string().min(1),
    path: z.array(z.string()).min(1).max(MAX_GROUP_DIMENSIONS),
    label: z.string().min(1),
    count: z.number().int().positive(),
    parentCount: z.number().int().nonnegative(),
    fraction: z.number().min(0).max(1).nullable(),
    overlapping: z.boolean(),
    subtree: z.boolean().optional(),
    metrics: z.record(z.string(), listGroupMetricSchema).optional(),
  })
  .meta({ id: "ListGroupSummary" });
export type ListGroupSummary = z.infer<typeof listGroupSummarySchema>;

/**
 * A distinct canonical count over a non-prefix combination of group
 * dimensions: each column value alone (`[1]`), row and sub-row pairs
 * (`[0, 2]`), or explicitly requested time/prefix margins in up to four-key
 * queries. Prefix summaries cannot supply these when a dimension holds several
 * values per record, because summing cells then counts a record once per cell.
 */
export const listGroupMarginSchema = z
  .object({
    /** Zero-based group dimensions, in request order. */
    dimensions: z
      .array(
        z
          .number()
          .int()
          .min(0)
          .max(MAX_GROUP_DIMENSIONS - 1),
      )
      .min(1)
      .max(MAX_GROUP_DIMENSIONS - 1),
    /** Dimension keys matching `dimensions`, avoiding positional assumptions. */
    dimensionKeys: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_GROUP_DIMENSIONS - 1)
      .optional(),
    /** One group key per dimension, encoded like `ListGroupSummary.path`. */
    path: z
      .array(z.string())
      .min(1)
      .max(MAX_GROUP_DIMENSIONS - 1),
    count: z.number().int().positive(),
    metrics: z.record(z.string(), listGroupMetricSchema).optional(),
  })
  .meta({ id: "ListGroupMargin" });
export type ListGroupMargin = z.infer<typeof listGroupMarginSchema>;

/** Ask a `roots`/`children` page to fold `list.tree.batch` siblings into `meta.batches`. */
const listNestingBatches = z.boolean().optional();

/**
 * A tree list's scope (`list.tree`), applied after the filters: every
 * matching row (`flat`, the default), the roots — rows whose parent is null
 * or does not itself match — one parent's matching children, or one batch's
 * members (`parentId` null for a batch of roots). Rows in the
 * `roots`/`children` scopes carry `childCount`; `totalCount` counts the scope.
 */
export const listNestingSchema = z
  .discriminatedUnion("scope", [
    z.object({ scope: z.literal("flat") }),
    z.object({ scope: z.literal("roots"), batches: listNestingBatches }),
    z.object({
      scope: z.literal("children"),
      parentId: z.string().min(1),
      batches: listNestingBatches,
    }),
    z.object({
      scope: z.literal("batch"),
      parentId: z.string().min(1).nullable(),
      value: z.string().min(1),
    }),
  ])
  .meta({ id: "ListNesting" });
export type ListNesting = z.infer<typeof listNestingSchema>;

/**
 * Sibling rows folded into one batch row: the scope's batchable rows whose
 * `list.tree.batch.by` field holds `value`, under the parent `parentId`
 * (a shortcode, null among roots). `phases` and `states` count members by
 * `ListPhase` and by state-field value; `latestActivity` is the newest member
 * activity. A first page lists its scope's batches; later pages omit them,
 * and `{ scope: "batch", parentId, value }` pages the members.
 */
const listBatchSchema = z
  .object({
    parentId: z.string().min(1).nullable(),
    value: z.string().min(1),
    count: z.number().int().min(2),
    phases: z.record(z.string(), z.number().int().nonnegative()),
    states: z.record(z.string(), z.number().int().nonnegative()),
    latestActivity: z.iso.datetime({ offset: true }).nullable(),
    /** The row's words, which every client shows as they are. */
    summary: z
      .object({
        /** "16 Email imports". */
        title: z.string(),
        /** The members by state, most urgent first: "3 running, 13 finished". */
        states: z.string(),
        /** The state option the row's badge draws. */
        leadState: z.string().nullable(),
        /** Members whose state's stage is stuck. */
        failedCount: z.number().int().nonnegative(),
      })
      .meta({ id: "ListBatchSummary" })
      .optional(),
  })
  .meta({ id: "ListBatch" });
export type ListBatch = z.infer<typeof listBatchSchema>;
/**
 * The most members one batch command acts on: a client sends the existing
 * per-record command once per unfinished member, and a larger batch is acted
 * on from its opened member list.
 */
export const LIST_BATCH_COMMAND_LIMIT = 50;
/** Select known matches or candidates awaiting a declared result. */
export const listResultMembership = withNativeMeta(
  z.enum(["known", "unresolved"]),
  { nativeRecord: true },
);
export type ListResultMembership = z.infer<typeof listResultMembership>;
/** A tree row's directly nested children that match the list's filters. */
export const listChildCountSchema = z.number().int().nonnegative().optional();

/**
 * A folded product-group leader's matching-member rollup. Present only on
 * opt-in folded list reads when 2 or more members match the active filters.
 */
export const listGroupFoldSchema = z
  .object({
    count: z.number().int().min(2),
    kind: z.enum(["sizes", "versions"]),
  })
  .optional();
export type ListGroupFold = z.infer<typeof listGroupFoldSchema>;

/** Short differing fact label (e.g. "16 oz", "Blue") attached to opened folded-group members. */
export const listGroupDiffSchema = z.string().min(1).optional();

export function buildPaginatedResponse<T>(
  pagination: PaginationParams,
  data: T[],
  count: number | undefined,
  aggregates: {
    /** Required for an uncounted page; determined by selecting one extra row. */
    hasNextPage?: boolean;
    /** Additional candidates whose filter membership awaits a derived result. */
    unresolvedCount?: number;
    /** Sum keys with unpublished required contributors; numeric subtotals are withheld. */
    incompleteSums?: string[];
    /**
     * Server-computed column aggregates over the FULL filtered set (not the
     * page), keyed by column id — e.g. `{ price: 1234.5 }`. Surfaced so table
     * footers can show truthful totals on server-paginated lists.
     */
    sums?: Record<string, number>;
    /** The declared list totals as server-worded text, keyed by total id. */
    totalLabels?: Record<string, string>;
    groups?: ListGroupSummary[];
    margins?: ListGroupMargin[];
    memberships?: ListGroupMembership[];
    membershipCount?: number;
    /** Full-filter totals at each metric's declared contributor grain. */
    metrics?: Record<string, ListGroupMetric>;
    /** The scope's batch rows, on the first page of a `batches` request. */
    batches?: ListBatch[];
  } = {},
) {
  type PaginatedMeta = z.infer<typeof paginatedMetaSchema>;
  let hasNextPage = aggregates.hasNextPage;
  if (hasNextPage === undefined) {
    if (count === undefined)
      throw new Error("An uncounted page must supply hasNextPage");
    hasNextPage =
      (pagination.pageIndex + 1) * pagination.pageSize <
      (aggregates.membershipCount ?? count);
  }
  // A zero-size page never advances its offset, so it has no continuation.
  if (pagination.pageSize === 0) hasNextPage = false;
  const meta: PaginatedMeta = {
    pageIndex: pagination.pageIndex,
    pageSize: pagination.pageSize,
    hasNextPage,
  };
  if (count !== undefined) meta.totalCount = count;
  if (aggregates.sums)
    meta.sums = Object.fromEntries(
      Object.entries(aggregates.sums).filter(
        ([key]) => !aggregates.incompleteSums?.includes(key),
      ),
    );
  if (aggregates.incompleteSums?.length)
    meta.incompleteSums = aggregates.incompleteSums;
  if (aggregates.unresolvedCount !== undefined)
    meta.unresolvedCount = aggregates.unresolvedCount;
  if (aggregates.totalLabels) meta.totalLabels = aggregates.totalLabels;
  if (aggregates.metrics) meta.metrics = aggregates.metrics;
  if (aggregates.groups) meta.groups = aggregates.groups;
  if (aggregates.margins) meta.margins = aggregates.margins;
  if (aggregates.memberships) meta.memberships = aggregates.memberships;
  if (aggregates.membershipCount !== undefined)
    meta.membershipCount = aggregates.membershipCount;
  if (aggregates.batches) meta.batches = aggregates.batches;
  return {
    meta,
    items: data,
  };
}

/** One page's metadata; a single component every list page shares. */
export const paginatedMetaSchema = withNativeMeta(
  z
    .object({
      pageIndex: z.number().int().nonnegative(),
      /** Zero for a summary-only grouped read: counts and groups, no rows. */
      pageSize: z.number().int().nonnegative().max(MAX_PAGE_SIZE),
      totalCount: z.number().int().nonnegative().optional(),
      hasNextPage: z.boolean(),
      unresolvedCount: z.number().int().nonnegative().optional(),
      incompleteSums: z.array(z.string()).optional(),
      sums: z.record(z.string(), z.number()).optional(),
      totalLabels: z.record(z.string(), z.string()).optional(),
      groups: z.array(listGroupSummarySchema).optional(),
      margins: z.array(listGroupMarginSchema).optional(),
      metrics: z.record(z.string(), listGroupMetricSchema).optional(),
      memberships: z.array(listGroupMembershipSchema).optional(),
      membershipCount: z.number().int().nonnegative().optional(),
      batches: z.array(listBatchSchema).optional(),
    })
    .meta({ id: "ListPageMeta" }),
  { nativeRecord: true, nativeConstructible: true },
);

export function createPaginatedResponseSchema<Entry extends ParseableSchema>(
  entrySchema: Entry,
) {
  return z.object({
    meta: paginatedMetaSchema,
    items: z.array(entrySchema),
  });
}

/**
 * Creates a paginated response schema with enhanced error context.
 * When validation fails, error messages include record identifiers (id, name, index).
 */
export function createPaginatedResponseSchemaWithContext<
  Entry extends ParseableSchema,
>(entrySchema: Entry, entityName: string) {
  const context = z.check<z.output<Entry>[]>((payload) => {
    payload.issues = payload.issues.map((issue) => {
      const index = z.number().safeParse(issue.path?.[0]);
      if (!index.success) return issue;
      const record = identifyRecord(payload.value[index.data], index.data);
      const description = formatRecordIdentifier(record);
      const detail = z.core.util.finalizeIssue(
        issue,
        undefined,
        z.config(),
      ).message;
      const message = `[${entityName} ${description}] ${issue.path?.slice(1).join(".")}: ${detail}`;
      // oxlint-disable-next-line eslint/no-console -- output validation runs in browser and Worker alike, with no shared logger.
      console.error(`[OutputValidation] ${message}`);
      return { ...issue, message };
    });
  });
  // Error decoration must run even when a record's field parsing aborted.
  context._zod.def.when = () => true;
  return z.object({
    meta: paginatedMetaSchema,
    items: z.array(entrySchema).check(context),
  });
}

const recordIdentifierSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
});
type RecordIdentifier = z.infer<typeof recordIdentifierSchema> & {
  index: number;
};

function identifyRecord<TRecord>(
  record: TRecord,
  index: number,
): RecordIdentifier {
  const parsed = recordIdentifierSchema.safeParse(record);
  return parsed.success ? { ...parsed.data, index } : { index };
}

function formatRecordIdentifier(info: {
  id?: string;
  name?: string;
  index: number;
}): string {
  const parts: string[] = [];
  if (info.name) parts.push(`"${info.name}"`);
  if (info.id) parts.push(`id=${info.id}`);
  parts.push(`index=${info.index}`);
  return parts.join(", ");
}
