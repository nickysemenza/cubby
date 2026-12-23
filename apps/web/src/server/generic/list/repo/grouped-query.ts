import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  listGroupFoldSchema,
  listGroupMarginSchema,
  listGroupMetricSchema,
  listGroupMembershipSchema,
  listGroupSummarySchema,
  MAX_GROUP_DIMENSIONS,
} from "@cubby/schemas/pagination";
import { SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { PgAsyncSelect, PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";

import type { compileEvidenceMetrics } from "./evidence-metrics";
import { groupOptionPosition, type ListGroupSql } from "./field-compiler";

const nonOptionalGroupFold = listGroupFoldSchema.unwrap();
const FOLD_KIND_SIZES = nonOptionalGroupFold.shape.kind.enum.sizes;
const FOLD_KIND_VERSIONS = nonOptionalGroupFold.shape.kind.enum.versions;

function buildGroupedFoldSql(
  fold: GroupedQueryFoldSql | undefined,
  groups: readonly ListGroupSql[],
  metricColumns: readonly SQLWrapper[],
) {
  if (!fold) {
    return {
      foldAlias: "",
      foldColumns: [] as SQL[],
      foldSelection: {} as Record<string, SQL>,
      leadersCte: sql``,
      leaderSource: sql`memberships`,
      foldsField: sql``,
    };
  }
  const foldAlias = "fold_entry";
  const foldSizeFields = fold.sizeDiffFields(foldAlias);
  const foldNonSizeFields = fold.nonSizeDiffFields(foldAlias);
  const foldSizeCols = foldSizeFields.map((_, index) =>
    sql.identifier(`fold_s${index}`),
  );
  const foldNonSizeCols = foldNonSizeFields.map((_, index) =>
    sql.identifier(`fold_n${index}`),
  );
  const foldColumns = [
    sql.identifier("fold_brand"),
    sql.identifier("fold_key"),
    ...foldSizeCols,
    ...foldNonSizeCols,
  ];
  const foldSelection: Record<string, SQL> = {
    fold_brand: fold.partitionBrand(foldAlias),
    fold_key: fold.partitionKey(foldAlias),
    ...Object.fromEntries(
      foldSizeFields.map((expr, index) => [`fold_s${index}`, expr]),
    ),
    ...Object.fromEntries(
      foldNonSizeFields.map((expr, index) => [`fold_n${index}`, expr]),
    ),
  };
  const sizeDiffSql = foldSizeCols.length
    ? sql`(${sql.join(
        foldSizeCols.map((col) => sql`min(${col}) <> max(${col})`),
        sql` OR `,
      )})`
    : sql`false`;
  const nonSizeDiffSql = foldNonSizeCols.length
    ? sql`(${sql.join(
        foldNonSizeCols.map((col) => sql`min(${col}) <> max(${col})`),
        sql` OR `,
      )})`
    : sql`false`;
  const isSizesOnlySql = sql`(${sizeDiffSql} AND NOT ${nonSizeDiffSql})`;
  const foldedMetricAgg = metricColumns.length
    ? sql`, ${sql.join(
        metricColumns.map((col) => sql`sum(${col}) AS ${col}`),
        sql`, `,
      )}`
    : sql``;
  const leadersCte =
    groups.length > 0
      ? sql`,
    folded_leaders AS (
      SELECT
        (array_agg(id ORDER BY ordinal ASC))[1] AS id,
        (array_agg(code ORDER BY ordinal ASC))[1] AS code,
        path,
        labels,
        ARRAY[${sql.join(
          groups.map(
            (_, index) => sql`bool_or(coalesce(subtrees[${index + 1}], false))`,
          ),
          sql`, `,
        )}]::boolean[] AS subtrees,
        min(ordinal) AS ordinal,
        count(*)::int AS member_count,
        ${isSizesOnlySql} AS is_sizes_only${foldedMetricAgg}
      FROM memberships
      GROUP BY path, labels, fold_brand, fold_key
    )`
      : sql`,
    folded_leaders AS (
      SELECT
        (array_agg(id ORDER BY ordinal ASC))[1] AS id,
        (array_agg(code ORDER BY ordinal ASC))[1] AS code,
        min(ordinal) AS ordinal,
        count(*)::int AS member_count,
        ${isSizesOnlySql} AS is_sizes_only${foldedMetricAgg}
      FROM memberships
      GROUP BY fold_brand, fold_key
    )`;
  const foldsField = sql`,
      'folds', coalesce((
        SELECT jsonb_object_agg(
          id::text,
          jsonb_build_object(
            'count', member_count,
            'kind', CASE WHEN is_sizes_only THEN ${FOLD_KIND_SIZES} ELSE ${FOLD_KIND_VERSIONS} END
          )
        )
        FROM page
        WHERE member_count >= 2
      ), '{}'::jsonb)`;
  return {
    foldAlias,
    foldColumns,
    foldSelection,
    leadersCte,
    leaderSource: sql`folded_leaders`,
    foldsField,
  };
}

const resultSchema = z.object({
  ids: z.array(z.string()),
  count: z.number().int().nonnegative(),
  membershipCount: z.number().int().nonnegative(),
  memberships: z.array(listGroupMembershipSchema),
  groups: z.array(listGroupSummarySchema),
  margins: z.array(listGroupMarginSchema),
  metrics: z.record(z.string(), listGroupMetricSchema),
  folds: z.record(z.string(), nonOptionalGroupFold).optional(),
});
export type GroupedQueryResult = z.infer<typeof resultSchema>;

export interface GroupedQueryFoldSql {
  table: (alias: string) => SQL;
  on: (alias: string) => SQL;
  partitionBrand: (alias: string) => SQL;
  partitionKey: (alias: string) => SQL;
  sizeDiffFields: (alias: string) => readonly SQL[];
  nonSizeDiffFields: (alias: string) => readonly SQL[];
}

/** A requested non-prefix margin specified by dimension key or 0-based index. */
export type GroupedQueryMarginSpec = readonly (number | string)[];

interface ResolvedMargin {
  readonly dimensions: readonly number[];
  readonly dimensionKeys: readonly string[];
}

/** The non-prefix dimension combinations a default generic list pivot reads. */
const defaultMarginDimensions = (depth: number): number[][] =>
  depth === 3 ? [[1], [0, 2]] : depth === 2 ? [[1]] : [];

/** Resolve requested margins against the compiled group dimensions. */
export function resolveRequestedMargins(
  groups: readonly ListGroupSql[],
  requested: readonly GroupedQueryMarginSpec[] | undefined,
): ResolvedMargin[] {
  if (groups.length > MAX_GROUP_DIMENSIONS) {
    throw new Error(
      `Grouped query supports at most ${MAX_GROUP_DIMENSIONS} dimensions, received ${groups.length}`,
    );
  }
  const specs: readonly GroupedQueryMarginSpec[] =
    requested === undefined
      ? defaultMarginDimensions(groups.length)
      : requested;
  if (specs.length === 0 || groups.length < 2) return [];

  const indexByKey = new Map(
    groups.map((group, index) => [group.choice.key, index]),
  );
  const seen = new Set<string>();
  const resolved: ResolvedMargin[] = [];

  for (const spec of specs) {
    if (spec.length === 0 || spec.length >= groups.length) {
      throw new Error(
        `Requested margin must select between 1 and ${groups.length - 1} dimensions`,
      );
    }
    const dimensions: number[] = [];
    const dimensionKeys: string[] = [];
    const used = new Set<number>();
    for (const selector of spec) {
      const index =
        typeof selector === "number" ? selector : indexByKey.get(selector);
      if (
        index === undefined ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= groups.length
      ) {
        throw new Error(
          `Unknown grouped query margin dimension: ${String(selector)}`,
        );
      }
      if (used.has(index)) {
        throw new Error(
          `Duplicate dimension in grouped query margin: ${groups[index]!.choice.key}`,
        );
      }
      used.add(index);
      dimensions.push(index);
      dimensionKeys.push(groups[index]!.choice.key);
    }
    const signature = JSON.stringify(dimensions);
    if (seen.has(signature)) continue;
    seen.add(signature);
    resolved.push({ dimensions, dimensionKeys });
  }
  return resolved;
}

/** A section's ORDER BY: each part ascends with NULLS LAST. */
export const groupOrderBy = (group: ListGroupSql): SQL[] =>
  group.order.map((part) => {
    const value =
      part === "key"
        ? group.key
        : part === "label"
          ? group.label
          : groupOptionPosition(group.choice, group.key);
    if (value === null) throw new Error("A group orders by an absent label");
    return sql`${value} asc nulls last`;
  });

const GROUP_VALUES = sql.identifier("list_group_values");
const groupValue = (name: string) =>
  sql`${GROUP_VALUES}.${sql.identifier(name)}`;

/**
 * Each dimension's key, label and subtree, evaluated once per row by a fenced
 * lateral. Path, label and order otherwise repeat the key, and a derived key
 * (machinery stage, a correlated state) would run several times.
 */
function fenceGroups(groups: readonly ListGroupSql[]) {
  const columns: SQL[] = [];
  const fenced = groups.map((group, index): ListGroupSql => {
    const column = (name: string, value: SQL) => {
      columns.push(sql`${value} AS ${sql.identifier(name)}`);
      return groupValue(name);
    };
    return {
      ...group,
      key: column(`k${index}`, group.key),
      label: group.label === null ? null : column(`l${index}`, group.label),
      subtree:
        group.subtree === null ? null : column(`s${index}`, group.subtree),
    };
  });
  return {
    groups: fenced,
    join: columns.length
      ? sql`LATERAL (SELECT ${sql.join(columns, sql`, `)} OFFSET 0) ${GROUP_VALUES}`
      : null,
  };
}

/** Page expanded SQL memberships, then hydrate each selected canonical root once. */
export async function readGroupedQuery(input: {
  db: Database | DrizzleTransaction;
  source: PgTable | SQL;
  id: SQL;
  code: SQL;
  where: SQL | undefined;
  joins?: (query: PgAsyncSelect) => PgAsyncSelect;
  groups: readonly ListGroupSql[];
  /** Explicit margins to compute, keyed by dimension key or 0-based index. Omit for default list pivot margins. */
  margins?: readonly GroupedQueryMarginSpec[];
  metrics: readonly { key: string; value: SQL }[];
  evidence?: ReturnType<typeof compileEvidenceMetrics>;
  /** Opt-in: fold matching sibling rows into one leader per group under the active sort. */
  fold?: GroupedQueryFoldSql;
  /** The record order within sections; sections lead it. */
  order: readonly SQL[];
  limit: number;
  offset: number;
}) {
  const { db, metrics, fold } = input;
  const fence = fenceGroups(input.groups);
  const { groups } = fence;
  // Without extra joins or set-valued group members, each root table row
  // produces exactly one expanded row — no duplicate root ids can exist.
  const uniqueRoots =
    !(input.source instanceof SQL) &&
    !input.joins &&
    groups.every((group) => group.members === undefined);
  const marginSets = resolveRequestedMargins(groups, input.margins);
  const evidence = input.evidence?.(
    [
      [],
      ...groups.map((_, index) =>
        Array.from({ length: index + 1 }, (_, dimension) => dimension),
      ),
      ...marginSets.map(({ dimensions }) => [...dimensions]),
    ],
    { uniqueRoots },
  );
  const hasGroups = groups.length > 0;
  const metricColumns = metrics.map((_, index) => sql.identifier(`m${index}`));
  const {
    foldAlias,
    foldColumns,
    foldSelection,
    leadersCte,
    leaderSource,
    foldsField,
  } = buildGroupedFoldSql(fold, groups, metricColumns);
  const selection = {
    id: input.id,
    code: input.code,
    ...(hasGroups || !uniqueRoots
      ? {
          path: sql`ARRAY[${sql.join(
            groups.map(
              (group) => sql`coalesce(${group.key}::text, ${FILTER_NONE})`,
            ),
            sql`, `,
          )}]::text[]`,
          labels: sql`ARRAY[${sql.join(
            groups.map((group) => {
              const value = group.choice.value;
              const options =
                value !== null && "options" in value ? value.options : null;
              const optionLabel = options?.length
                ? sql`CASE ${group.key} ${sql.join(
                    options.map(
                      (option) =>
                        sql`WHEN ${option.value} THEN ${option.label}`,
                    ),
                    sql` `,
                  )} ELSE ${group.key}::text END`
                : group.key;
              const label =
                group.label === null
                  ? optionLabel
                  : sql`coalesce(${group.label}::text, ${optionLabel}::text)`;
              return sql`CASE WHEN ${group.key} IS NULL THEN ${group.choice.noValueLabel} ELSE coalesce(${label}::text, ${group.key}::text) END`;
            }),
            sql`, `,
          )}]::text[]`,
          subtrees: sql`ARRAY[${sql.join(
            groups.map((group) =>
              group.subtree === null
                ? sql`false`
                : sql`coalesce(${group.subtree}, false)`,
            ),
            sql`, `,
          )}]::boolean[]`,
        }
      : {}),
    ordinal: sql`row_number() OVER (ORDER BY ${sql.join([...groups.flatMap(groupOrderBy), ...input.order], sql`, `)})`,
    ...Object.fromEntries(
      metrics.map((metric, index) => [`m${index}`, metric.value]),
    ),
    ...foldSelection,
  };
  const initial = unwrapDb(db).select(selection).from(input.source).$dynamic();
  let query: PgAsyncSelect = input.joins ? input.joins(initial) : initial;
  if (fold) {
    query = query.leftJoin(fold.table(foldAlias), fold.on(foldAlias));
  }
  for (const [index, group] of groups.entries()) {
    if (group.members)
      query = query.leftJoin(
        sql`${group.memberScope === "owners" ? sql`` : sql`LATERAL `}(${group.members}) ${sql.identifier(`list_group_${index}`)}`,
        group.memberScope === "owners"
          ? sql`${sql.identifier(`list_group_${index}`)}."owner" = ${input.id}`
          : sql`true`,
      );
  }
  if (fence.join) query = query.leftJoin(fence.join, sql`true`);
  const expanded = query.where(input.where);
  const allExtraColumns = [...metricColumns, ...foldColumns];
  const extraColumns = allExtraColumns.length
    ? sql`, ${sql.join(allExtraColumns, sql`, `)}`
    : sql``;
  const metricExtraColumns = metricColumns.length
    ? sql`, ${sql.join(metricColumns, sql`, `)}`
    : sql``;
  const metricObject = metrics.length
    ? sql`jsonb_build_object(${sql.join(
        metrics.flatMap((metric, index) => [
          sql`${metric.key}::text`,
          sql`jsonb_build_object('sum', sum(${sql.identifier(`m${index}`)})::double precision, 'presentCount', count(${sql.identifier(`m${index}`)})::int, 'totalCount', count(*)::int, 'coverage', count(${sql.identifier(`m${index}`)})::double precision / nullif(count(*), 0))`,
        ]),
        sql`, `,
      )})`
    : sql`'{}'::jsonb`;
  const membershipsCte = uniqueRoots
    ? hasGroups
      ? sql`memberships(id, code, path, labels, subtrees, ordinal${extraColumns}) AS (${expanded})`
      : sql`memberships(id, code, ordinal${extraColumns}) AS (${expanded})`
    : sql`expanded(id, code, path, labels, subtrees, ordinal${extraColumns}) AS (${expanded}),
    memberships AS (
      SELECT id, code, path, labels, ARRAY[${sql.join(
        groups.map(
          (_, index) => sql`bool_or(coalesce(subtrees[${index + 1}], false))`,
        ),
        sql`, `,
      )}]::boolean[] AS subtrees, min(ordinal) AS ordinal${extraColumns}
      FROM expanded GROUP BY id, code, path, labels${extraColumns}
    )`;
  // A root contributes once per prefix, even when several expanded leaves
  // share it. This also prevents overlapping paths from multiplying money.
  const summariesCtes = !hasGroups
    ? sql``
    : uniqueRoots && groups.length === 1
      ? sql`,
    summaries AS (
      SELECT path, labels[1] AS label, count(*)::int AS count,
        bool_or(subtrees[1]) AS subtree, min(ordinal) AS ordinal,
        ${metricObject} || ${evidence?.object("prefix", sql`${leaderSource}.path`) ?? sql`'{}'::jsonb`} AS metrics
      FROM ${leaderSource} GROUP BY path, labels[1]
    )`
      : sql`,
    prefixes AS (${sql.join(
      groups.map((_, index) => {
        // Bounds are compiler-owned integers. Bind parameters would give SELECT
        // and GROUP BY different expression identities in PostgreSQL.
        const depth = sql.raw(String(index + 1));
        return uniqueRoots
          ? sql`
      SELECT id, path[1:${depth}] AS path, labels[1:${depth}] AS labels,
        subtrees[${depth}] AS subtree, ordinal${metricExtraColumns}
      FROM ${leaderSource}
    `
          : sql`
      SELECT id, path[1:${depth}] AS path, labels[1:${depth}] AS labels,
        bool_or(coalesce(subtrees[${depth}], false)) AS subtree, min(ordinal) AS ordinal${metricExtraColumns}
      FROM ${leaderSource} GROUP BY id, path[1:${depth}], labels[1:${depth}]${metricExtraColumns}
    `;
      }),
      sql` UNION ALL `,
    )}),
    summaries AS (
      SELECT path, labels[cardinality(path)] AS label, count(*)::int AS count,
        bool_or(subtree) AS subtree, min(ordinal) AS ordinal,
        ${metricObject} || ${evidence?.object("prefix", sql`prefixes.path`) ?? sql`'{}'::jsonb`} AS metrics
      FROM prefixes GROUP BY path, labels[cardinality(path)]
    )`;
  // Distinct roots per combination, like prefixes: a record holding several
  // values in another dimension still counts once in its column total.
  const marginsCte = marginSets.length
    ? sql`,
    margins AS (${sql.join(
      marginSets.map(({ dimensions, dimensionKeys }) => {
        const parts = dimensions.map(
          (dimension) => sql`path[${sql.raw(String(dimension + 1))}]`,
        );
        const key = sql`ARRAY[${sql.join(parts, sql`, `)}]::text[]`;
        const dimensionsJson = sql`${JSON.stringify(dimensions)}::jsonb`;
        const dimensionKeysJson = sql`${JSON.stringify(dimensionKeys)}::jsonb`;
        if (uniqueRoots) {
          const marginEvidence =
            evidence?.object(dimensions, key) ?? sql`'{}'::jsonb`;
          return sql`SELECT ${dimensionsJson} AS dimensions, ${dimensionKeysJson} AS dimension_keys, ${key} AS path, count(*)::int AS count,
            ${metricObject} || ${marginEvidence} AS metrics
            FROM ${leaderSource} GROUP BY ${key}`;
        }
        const marginEvidence =
          evidence?.object(dimensions, sql`margin_roots.path`) ??
          sql`'{}'::jsonb`;
        return sql`SELECT ${dimensionsJson} AS dimensions, ${dimensionKeysJson} AS dimension_keys, margin_roots.path, count(*)::int AS count,
            ${metricObject} || ${marginEvidence} AS metrics
            FROM (SELECT DISTINCT id, ${key} AS path${metricExtraColumns} FROM ${leaderSource}) margin_roots GROUP BY margin_roots.path`;
      }),
      sql` UNION ALL `,
    )})`
    : sql``;
  const populationCte = uniqueRoots
    ? sql`population AS (SELECT count(*)::int AS count, count(*)::int AS membership_count FROM ${leaderSource})`
    : sql`population AS (SELECT count(DISTINCT id)::int AS count, count(*)::int AS membership_count FROM ${leaderSource})`;
  const globalMetricsCte = uniqueRoots
    ? sql`global_metrics AS (SELECT count(*) AS roots, ${metricObject} || ${evidence?.object([], sql`ARRAY[]::text[]`) ?? sql`'{}'::jsonb`} AS metrics FROM memberships)`
    : sql`global_metrics AS (SELECT count(*) AS roots, ${metricObject} || ${evidence?.object([], sql`ARRAY[]::text[]`) ?? sql`'{}'::jsonb`} AS metrics FROM (SELECT DISTINCT id${metricExtraColumns} FROM memberships) global_roots)`;
  const idsExpr = uniqueRoots
    ? sql`coalesce((SELECT jsonb_agg(id ORDER BY ordinal) FROM page), '[]'::jsonb)`
    : sql`coalesce((SELECT jsonb_agg(id ORDER BY ordinal) FROM (SELECT id, min(ordinal) ordinal FROM page GROUP BY id) ids), '[]'::jsonb)`;
  const groupsExpr = !hasGroups
    ? sql`'[]'::jsonb`
    : uniqueRoots && groups.length === 1
      ? sql`coalesce((SELECT jsonb_agg(jsonb_build_object(
        'key', array_to_json(s.path)::text, 'path', s.path, 'label', s.label, 'count', s.count,
        'parentCount', population.count,
        'fraction', s.count::double precision / nullif(population.count, 0),
        'overlapping', false,
        'subtree', s.subtree, 'metrics', s.metrics
      ) ORDER BY s.ordinal, cardinality(s.path)) FROM summaries s), '[]'::jsonb)`
      : sql`coalesce((SELECT jsonb_agg(jsonb_build_object(
        'key', array_to_json(s.path)::text, 'path', s.path, 'label', s.label, 'count', s.count,
        'parentCount', coalesce(parent.count, population.count),
        'fraction', s.count::double precision / nullif(coalesce(parent.count, population.count), 0),
        'overlapping', ${uniqueRoots ? sql`false` : sql`(SELECT sum(sibling.count) FROM summaries sibling WHERE sibling.path[1:cardinality(sibling.path)-1] = s.path[1:cardinality(s.path)-1] AND cardinality(sibling.path) = cardinality(s.path)) > coalesce(parent.count, population.count)`},
        'subtree', s.subtree, 'metrics', s.metrics
      ) ORDER BY s.ordinal, cardinality(s.path)) FROM summaries s LEFT JOIN summaries parent ON parent.path = s.path[1:cardinality(s.path)-1]), '[]'::jsonb)`;
  const marginsExpr = marginSets.length
    ? sql`coalesce((SELECT jsonb_agg(jsonb_build_object('dimensions', m.dimensions, 'dimensionKeys', m.dimension_keys, 'path', m.path, 'count', m.count, 'metrics', m.metrics)) FROM margins m), '[]'::jsonb)`
    : sql`'[]'::jsonb`;
  const relation = sql`(
    WITH ${membershipsCte}${evidence?.ctes ?? sql``}${leadersCte}${summariesCtes}${marginsCte},
    ${populationCte},
    ${globalMetricsCte},
    page AS (SELECT * FROM ${leaderSource} ORDER BY ordinal LIMIT ${input.limit} OFFSET ${input.offset})
    SELECT jsonb_build_object(
      'ids', ${idsExpr},
      'count', population.count,
      'membershipCount', population.membership_count,
      'metrics', (SELECT metrics FROM global_metrics),
      'memberships', ${hasGroups ? sql`coalesce((SELECT jsonb_agg(jsonb_build_object('id', code, 'path', path) ORDER BY ordinal) FROM page), '[]'::jsonb)` : sql`'[]'::jsonb`},
      'groups', ${groupsExpr},
      'margins', ${marginsExpr}${foldsField}
    ) AS payload FROM population
  ) grouped_query`;
  const [row] = await unwrapDb(db)
    .select({ payload: sql<unknown>`grouped_query.payload` })
    .from(relation);
  return resultSchema.parse(row?.payload);
}
