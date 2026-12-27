import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  membershipKey,
  previousKey,
  readColumns,
} from "~/server/db/derived-capture";
import type {
  EntityStoredDerivedDeclaration,
  StoredInput,
  StoredPathStep,
} from "~/server/db/derived-declarations";
import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { canonicalUuids } from "~/server/db/helpers/query";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";

/** What a write changed, as the derived refresh job carries it. */
export type DerivedWrite = {
  table: string;
  ids: readonly string[];
  columns: readonly string[];
  created?: boolean;
  /**
   * Every row in this write came from a row-level SQL INSERT (never an update
   * of a pre-existing row, hard delete, broad statement, or repair refresh).
   */
  insertedOnly?: boolean;
  /** A statement too large to list its rows: any record of the table may have changed. */
  broad?: boolean;
  /** Pre-write values of the written rows' match columns, by column. */
  previous?: Readonly<Record<string, readonly string[]>>;
};

/**
 * Whether a write to `input.table` can change what `input` reads: a created
 * row does unless a whole-table input declares `onInsert: "none"` and the
 * write is strictly row-level inserts; otherwise a written column it reads
 * (`readColumns`), or any written column outside `except`. A `capture: false`
 * input never captures new writes.
 */
export function inputReadsWrite(
  input: StoredInput,
  write: Pick<DerivedWrite, "columns" | "created" | "insertedOnly">,
): boolean {
  if (input.capture === false) return false;
  if (write.insertedOnly && input.onInsert === "none") return false;
  if (write.created) return true;
  const relevant = write.columns.filter(
    (column) => !input.except?.includes(column),
  );
  const declared = readColumns(input);
  return declared
    ? relevant.some((column) => declared.includes(column))
    : relevant.length > 0;
}

/** The inputs of one declaration a write to `table` can change. */
export function writtenInputs(
  declaration: EntityStoredDerivedDeclaration,
  write: Pick<DerivedWrite, "table" | "columns" | "created" | "insertedOnly">,
): StoredInput[] {
  return declaration.inputs.filter(
    (input) => input.table === write.table && inputReadsWrite(input, write),
  );
}

/**
 * The part of `writes` that `input` reads, as one write: the IDs and pre-write
 * values of just the writes whose columns it reads. Null when none do.
 */
export function writeReadBy(
  input: StoredInput,
  writes: readonly DerivedWrite[],
): DerivedWrite | null {
  const read = writes.filter(
    (write) => write.table === input.table && inputReadsWrite(input, write),
  );
  if (read.length < 2) return read[0] ?? null;
  const previous: Record<string, readonly string[]> = {};
  for (const write of read)
    for (const [name, values] of Object.entries(write.previous ?? {}))
      previous[name] = [...new Set([...(previous[name] ?? []), ...values])];
  return {
    table: input.table,
    ids: [...new Set(read.flatMap((write) => write.ids))],
    columns: [...new Set(read.flatMap((write) => write.columns))],
    created: read.some((write) => write.created),
    ...(read.every((write) => write.insertedOnly)
      ? { insertedOnly: true }
      : {}),
    broad: read.some((write) => write.broad),
    previous,
  };
}

/** The single source → target column pair an input matches on. */
export const matchColumns = (input: StoredInput) => {
  const entries = Object.entries(input.match);
  return entries.length === 1 ? entries[0]! : null;
};

const pathsOf = (input: StoredInput): StoredPathStep[][] =>
  input.paths?.length ? input.paths : [input.path ?? []];

const equalities = (alias: string, where: Record<string, string> = {}) =>
  Object.entries(where).map(
    ([column, value]) =>
      sql`${sql.identifier(alias)}.${sql.identifier(column)} = ${value}`,
  );

/** `column LIKE 'prefix%'`, the shape a partial index predicate on the prefix proves. */
const prefixes = (alias: string, prefix: Record<string, string> = {}) =>
  Object.entries(prefix).map(
    ([column, value]) =>
      sql`${sql.identifier(alias)}.${sql.identifier(column)} LIKE ${`${value.replace(/[\\%_]/g, "\\$&")}%`}`,
  );

const and = (conditions: SQL[]) =>
  conditions.length ? sql` AND ${sql.join(conditions, sql` AND `)}` : sql``;

const column = (alias: string, name: string) =>
  sql`${sql.identifier(alias)}.${sql.identifier(name)}`;

/** The distinct non-blank values `query` selects as `value`. */
async function distinctValues(db: Database, query: SQL): Promise<string[]> {
  const { rows } = await getDb(db).execute<{ value: string | null }>(query);
  return [
    ...new Set(
      rows.flatMap((row) =>
        row.value === null || !row.value.trim() ? [] : [row.value],
      ),
    ),
  ];
}

/**
 * Values read from a JSON key, which the manifest declares as UUIDs: blank or
 * malformed ones drop out instead of failing the next UUID comparison.
 */
const jsonUuids = async (values: Promise<string[]>) =>
  canonicalUuids(await values);

/** Every character `String.prototype.trim` strips; SQL `btrim` defaults to spaces. */
const TRIMMED =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/**
 * Values one path step reaches from `values`, following JSON keys when declared.
 * Past `limit` it returns `limit + 1` of them, enough for the caller to see the
 * step is broad. The query drops NULL and blank values before counting, as
 * {@link distinctValues} does after. JSON-key steps ignore `limit`, because
 * malformed UUIDs only drop out after the fetch. Recursive steps must not pass
 * it: they subtract values already seen.
 */
async function hop(
  db: Database,
  step: StoredPathStep,
  values: readonly string[],
  limit?: number,
) {
  const from = step.fromJsonKey
    ? sql`${column("hop", step.from)} ->> ${step.fromJsonKey} = ANY(${textArrayParam(values)})`
    : sql`${column("hop", step.from)} = ANY(${columnArrayParam(values)})`;
  const to = step.jsonKey
    ? sql`${column("hop", step.to)} ->> ${step.jsonKey}`
    : sql`${column("hop", step.to)}::text`;
  const bounded = limit !== undefined && !step.jsonKey;
  // `id` is the primary key, so without DISTINCT the scan stops at the limit
  // instead of reading and deduplicating every match first.
  const select =
    bounded && step.to === "id" ? sql`SELECT` : sql`SELECT DISTINCT`;
  const reached = distinctValues(
    db,
    sql`${select} ${to} AS value FROM ${sql.identifier(step.table)} hop
      WHERE ${from}${and([
        ...equalities("hop", step.where),
        ...prefixes("hop", step.prefix),
        ...(bounded ? [sql`btrim(${to}, ${TRIMMED}) <> ''`] : []),
      ])}${bounded ? sql` LIMIT ${limit + 1}` : sql``}`,
  );
  return step.jsonKey ? jsonUuids(reached) : reached;
}

/** The written rows' match values, read from JSON when the input declares it. */
function seedValues(
  db: Database,
  input: StoredInput,
  sourceColumn: string,
  ids: readonly string[],
) {
  const filters = and(equalities("source", input.where));
  const source = column("source", sourceColumn);
  const written = sql`${column("source", membershipKey(input.table) ?? "id")} = ANY(${columnArrayParam(ids)})`;
  const { json } = input;
  if (!json)
    return distinctValues(
      db,
      sql`SELECT DISTINCT ${source}::text AS value FROM ${sql.identifier(input.table)} source
        WHERE ${written}${filters}`,
    );
  if ("elements" in json)
    return distinctValues(
      db,
      sql`SELECT DISTINCT element AS value
        FROM ${sql.identifier(input.table)} source
        CROSS JOIN LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(${source}) = 'array' THEN ${source} ELSE '[]'::jsonb END
        ) element
        WHERE ${written}${filters}`,
    );
  if (!json.array?.length)
    return jsonUuids(
      distinctValues(
        db,
        sql`SELECT DISTINCT ${source} ->> ${json.key} AS value FROM ${sql.identifier(input.table)} source
          WHERE ${written}${filters}`,
      ),
    );
  const array = sql`${source} #> ${textArrayParam(json.array)}`;
  return jsonUuids(
    distinctValues(
      db,
      sql`SELECT DISTINCT element ->> ${json.key} AS value
        FROM ${sql.identifier(input.table)} source
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(${array}) = 'array' THEN ${array} ELSE '[]'::jsonb END
        ) element
        WHERE ${written}${filters}`,
    ),
  );
}

/** Too many dependents to list by ID: the declaration sweeps its whole table. */
export class BroadDerivedWrite extends Error {
  override name = "BroadDerivedWrite";
}

/** Names an input in logs: its table, and its first path step's table when it has one. */
export const inputLabel = (input: StoredInput) =>
  [
    input.table,
    ...(input.peers
      ? ["(peers)"]
      : input.targetWhere
        ? ["(every record)"]
        : []),
    ...pathsOf(input)[0]!
      .slice(0, 1)
      .map((step) => `via ${step.table}`),
  ].join(" ");

type DerivedDependency = EntityStoredDerivedDeclaration["dependsOn"][number];

/**
 * The live records of `declaration` that read `sourceIds` of `source` through
 * one `dependsOn` entry: its link table (`through`), its path steps, or its
 * match (dependency-record column → this record's column, `{ id: "id" }` when
 * omitted). A self-dependency such as `{ parentProjectId: "id" }` walks to the
 * fixpoint, so every ancestor of a refreshed record follows it. Throws
 * {@link BroadDerivedWrite} past `limit`.
 */
export async function resolveDependentTargets(
  db: Database,
  declaration: EntityStoredDerivedDeclaration,
  source: EntityStoredDerivedDeclaration,
  dependency: DerivedDependency,
  sourceIds: readonly string[],
  limit: number,
): Promise<string[]> {
  const pairs = Object.entries(dependency.match ?? { id: "id" });
  if (pairs.length !== 1) throw new BroadDerivedWrite(declaration.target);
  const [sourceColumn, targetColumn] = pairs[0]!;
  const { through } = dependency;
  const steps: StoredPathStep[] | null = through
    ? [
        {
          table: through.table,
          from: through.source,
          to: through.dependent,
          ...(through.where ? { where: through.where } : {}),
        },
      ]
    : (dependency.path ?? null);
  const live = (ids: readonly string[]) =>
    distinctValues(
      db,
      sql`SELECT target.id::text AS value FROM ${sql.identifier(declaration.table)} target
        JOIN "Entity" identity ON identity.id = target.id AND identity.kind = ${declaration.entity}
        WHERE target.id = ANY(${columnArrayParam(ids)})
          AND ${notDeleted("identity")} AND identity."mergedIntoId" IS NULL`,
    );
  const walk = async (ids: readonly string[]) => {
    let values = ids;
    for (const step of steps ?? []) {
      if (!values.length) return [];
      values = await hop(db, step, values, limit);
      if (values.length > limit)
        throw new BroadDerivedWrite(declaration.target);
    }
    return values.length ? live(values) : [];
  };
  const reach = async (ids: readonly string[]) =>
    steps
      ? walk(ids)
      : sourceColumn === "id" && targetColumn === "id"
        ? [...ids]
        : distinctValues(
            db,
            sql`SELECT target.id::text AS value FROM ${sql.identifier(declaration.table)} target
            JOIN "Entity" identity ON identity.id = target.id AND identity.kind = ${declaration.entity}
            WHERE ${column("target", targetColumn)} IN (
              SELECT ${column("dependency", sourceColumn)} FROM ${sql.identifier(source.table)} dependency
              WHERE dependency.id = ANY(${columnArrayParam(ids)})
            ) AND ${notDeleted("identity")} AND identity."mergedIntoId" IS NULL
            LIMIT ${limit + 1}`,
          );
  const recursive = source.target === declaration.target;
  const reached = new Set<string>(recursive ? sourceIds : []);
  let frontier: readonly string[] = sourceIds;
  while (frontier.length) {
    const next = (await reach(frontier)).filter((id) => !reached.has(id));
    for (const id of next) reached.add(id);
    if (reached.size > limit) throw new BroadDerivedWrite(declaration.target);
    frontier = recursive ? next : [];
  }
  return [...reached];
}

/** The live records of `declaration` meeting every condition, up to one past `limit`. */
const liveTargets = (
  db: Database,
  declaration: EntityStoredDerivedDeclaration,
  conditions: SQL[],
  limit: number,
) =>
  distinctValues(
    db,
    sql`SELECT target.id::text AS value FROM ${sql.identifier(declaration.table)} target
      JOIN "Entity" identity ON identity.id = target.id AND identity.kind = ${declaration.entity}
      WHERE ${sql.join(conditions, sql` AND `)}
        AND ${notDeleted("identity")} AND identity."mergedIntoId" IS NULL
      LIMIT ${limit + 1}`,
  );

const targetWhereOf = (input: StoredInput) =>
  Object.entries(input.targetWhere ?? {}).map(([name, value]) =>
    value === null
      ? sql`${column("target", name)} IS NULL`
      : sql`${column("target", name)}::text = ${value}`,
  );

/**
 * The live record IDs of `declaration` among the `peers` its adapter listed
 * that also meet the input's `targetWhere`; null lists every such record.
 * Throws {@link BroadDerivedWrite} past `limit`.
 */
export async function resolvePeerTargets(
  db: Database,
  declaration: EntityStoredDerivedDeclaration,
  input: StoredInput,
  peers: readonly string[] | null,
  limit: number,
): Promise<string[]> {
  if (peers && !peers.length) return [];
  const ids =
    peers && peers.length > limit
      ? peers
      : await liveTargets(
          db,
          declaration,
          [
            ...(peers
              ? [sql`target.id = ANY(${columnArrayParam(peers)})`]
              : []),
            ...targetWhereOf(input),
          ],
          limit,
        );
  if (ids.length > limit) throw new BroadDerivedWrite(declaration.target);
  return [...ids];
}

/**
 * Whether any newly inserted row in `ids` currently holds a non-empty value in
 * at least one of `columns` (non-null scalar, non-blank text, non-empty array,
 * or non-empty JSON object). Evaluated against live rows at drain time so an
 * insert followed by an update before one drain sees the updated values.
 */
async function anyInsertedRowSetsColumns(
  db: Database,
  input: StoredInput,
  ids: readonly string[],
  columns: readonly string[],
): Promise<boolean> {
  if (!ids.length || !columns.length) return false;
  const filters = and(equalities("source", input.where));
  const written = sql`${column("source", membershipKey(input.table) ?? "id")} = ANY(${columnArrayParam(ids)})`;
  const checks = columns.map((name) => {
    const value = sql`(row_data.j -> ${name})`;
    return sql`(CASE jsonb_typeof(${value})
      WHEN 'null' THEN false
      WHEN 'string' THEN btrim(${value} #>> '{}', ${TRIMMED}) <> ''
      WHEN 'array' THEN jsonb_array_length(${value}) > 0
      WHEN 'object' THEN ${value} <> '{}'::jsonb
      ELSE ${value} IS NOT NULL
    END)`;
  });
  const { rows } = await getDb(db).execute<{ matched: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${sql.identifier(input.table)} source
      CROSS JOIN LATERAL (SELECT to_jsonb(source) AS j) row_data
      WHERE ${written}${filters}
        AND (${sql.join(checks, sql` OR `)})
    ) AS matched`);
  return rows[0]?.matched === true;
}

/**
 * The live record IDs of `declaration` one input of `write` reaches: the
 * written rows' match column (or JSON key), through each path step, matched
 * against the declaration table. Pre-write values keep a moved or deleted
 * row's old target fresh too. Throws {@link BroadDerivedWrite} past `limit`.
 */
export async function resolveInputTargets(
  db: Database,
  declaration: EntityStoredDerivedDeclaration,
  input: StoredInput,
  write: DerivedWrite,
  limit: number,
): Promise<string[]> {
  const bounded = (values: string[]) => {
    if (values.length > limit) throw new BroadDerivedWrite(declaration.target);
    return values;
  };
  const targetWhereConditions = targetWhereOf(input);
  // Only treat `targetWhere` as a whole-table target filter when no explicit
  // join `path`/`paths` narrows the written rows to specific target IDs. When
  // both are declared (e.g. `EMAIL_RELATIONSHIP_INPUTS`), follow `match` +
  // `path` first and apply `targetWhere` as an additional filter on the
  // reached targets so routine single-row writes do not escalate to broad
  // full-table scans.
  const hasPath = Boolean(input.path?.length || input.paths?.length);
  if (targetWhereConditions.length && !hasPath) {
    if (write.insertedOnly && !write.broad && input.onInsert) {
      if (input.onInsert === "none") return [];
      if (
        typeof input.onInsert === "object" &&
        !(await anyInsertedRowSetsColumns(
          db,
          input,
          write.ids,
          input.onInsert.whenSet,
        ))
      ) {
        return [];
      }
    }
    return bounded(
      await liveTargets(db, declaration, targetWhereConditions, limit),
    );
  }
  const match = matchColumns(input);
  if (!match) throw new BroadDerivedWrite(declaration.target);
  const [sourceColumn, targetColumn] = match;
  const direct =
    sourceColumn === (membershipKey(input.table) ?? "id") &&
    !input.where &&
    !input.json
      ? [...write.ids]
      : null;
  const seeds = [
    ...new Set([
      ...(direct ?? (await seedValues(db, input, sourceColumn, write.ids))),
      ...(input.json
        ? "elements" in input.json
          ? (write.previous?.[previousKey(input, sourceColumn)] ?? [])
          : canonicalUuids(
              write.previous?.[previousKey(input, sourceColumn)] ?? [],
            )
        : (write.previous?.[sourceColumn] ?? [])),
    ]),
  ];
  const reached = new Set<string>();
  for (const path of pathsOf(input)) {
    let values = seeds;
    for (const step of path) {
      if (!values.length) break;
      if (step.recursive) {
        const all = new Set(values);
        let frontier = values;
        for (let depth = 0; depth < step.recursive.maxDepth; depth += 1) {
          frontier = (await hop(db, step, frontier)).filter(
            (value) => !all.has(value),
          );
          if (!frontier.length) break;
          for (const value of frontier) all.add(value);
          bounded([...all]);
        }
        values = [...all];
      } else {
        values = bounded(await hop(db, step, values, limit));
      }
    }
    for (const value of values) reached.add(value);
  }
  if (!reached.size) return [];
  const candidates = bounded([...reached]);
  return bounded(
    await liveTargets(
      db,
      declaration,
      [
        sql`${column("target", targetColumn)} = ANY(${columnArrayParam(candidates)})`,
        ...targetWhereConditions,
      ],
      limit,
    ),
  );
}
