/**
 * Keyed reads record the revision and rows from the same statement, including
 * misses. Same-tick reads coalesce across scopes into one statement per source.
 */
import type { BindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  and,
  eq,
  or,
  getTableColumns,
  getTableName,
  is,
  sql,
  type InferSelectModel,
  type SQL,
} from "drizzle-orm";
import { PgTable, type PgColumn } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import {
  textArrayParam,
  columnArrayParam,
} from "~/server/db/helpers/array-param";
import { evidenceBinding, factKey } from "~/server/db/kernel-schema";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import { sha256Text } from "~/server/lib/sha256-text";

import type {
  AskKind,
  Binding,
  ColumnValues,
  EvidenceKind,
  FactRef,
  Json,
  Key,
  KeyedTable,
  Reconciler,
  ReadIndex,
} from "./define";
import { readKeyRevs } from "./dirty";
import {
  canonicalJson,
  bindingEventKey,
  bindingFactKey,
  rowKey,
  indexKey,
  columnKey,
} from "./keys";
import { int8Map } from "./sql-scalars";

type Q = Pick<RepositoryQueryClient, "select" | "execute">;

export class LockedReadChangedError extends Error {}

export class KernelContractError extends Error {
  override name = "KernelContractError";
}

/** One row holding the stored `KeyRev` revisions of `keys` as jsonb. */
export const revisionsSource = (keys: readonly Key[]) =>
  sql`(SELECT coalesce(jsonb_object_agg(key, rev), '{}'::jsonb) AS revs FROM "KeyRev" WHERE key = ANY(${textArrayParam(keys)})) revisions`;

/** Attach the shared revision map to one result row, including for an empty left join. */
export const revisionsOnce = sql<unknown>`CASE WHEN row_number() OVER () = 1 THEN revisions.revs END`;

const storedRevisions = int8Map.nullish();

/** Every key's revision from a `revisionsSource` value; an unstored key is 0. */
export const parseRevisions = (keys: readonly Key[], value: unknown) => {
  const revs = storedRevisions.parse(value);
  return new Map(keys.map((key) => [key, revs?.[key] ?? 0]));
};

type TableProjection = "id" | Record<string, PgColumn>;

/**
 * The rows of `table` matching `where` and the revisions of `keys`, from one
 * statement: a write between a separate revision read and the data read would
 * otherwise pair old rows with a revision that already covers the write.
 */
async function selectWithRevisions(
  q: Q,
  table: PgTable,
  where: SQL,
  keys: readonly Key[],
  projection?: TableProjection,
): Promise<{ rows: ColumnValues[]; revs: Map<Key, number> }> {
  const fields =
    projection === "id"
      ? { id: idColumn(table) }
      : (projection ?? getTableColumns(table));
  if (!keys.length)
    return {
      rows: await q.select(fields).from(table).where(where),
      revs: new Map(),
    };
  const result = await q
    .select({
      revs: revisionsOnce,
      row: fields,
    })
    .from(revisionsSource(keys))
    .leftJoin(table, where);
  const rows: ColumnValues[] = [];
  for (const entry of result) if (entry.row) rows.push(entry.row);
  return {
    rows,
    revs: parseRevisions(
      keys,
      result.find((entry) => entry.revs !== null)?.revs,
    ),
  };
}

/** A reconciled or evidence table's `id` column. */
export function idColumn(table: PgTable): PgColumn {
  const columns = getTableColumns(table);
  const primary = Object.values(columns).filter((column) => column.primary);
  const column = columns.id ?? (primary.length === 1 ? primary[0] : undefined);
  if (!column)
    throw new KernelContractError(
      `Kernel table ${getTableName(table)} needs one identity column`,
    );
  return column;
}

export const identityProperty = (table: PgTable) =>
  Object.entries(getTableColumns(table)).find(
    ([, value]) => value === idColumn(table),
  )![0];

/** Snapshot tables use their entity foreign key as their primary identity. */
export function rowIdentity(table: PgTable, row: ColumnValues): string {
  const column = idColumn(table);
  const property = Object.entries(getTableColumns(table)).find(
    ([, value]) => value === column,
  )?.[0];
  const value = property && row[property];
  if (typeof value !== "string")
    throw new KernelContractError(
      `Kernel table ${getTableName(table)} has no row identity`,
    );
  return value;
}

type ObservedFact = { content: string; createdAt: number };

const captureMetadata = new Set([
  "id",
  "shortcode",
  "createdAt",
  "updatedAt",
  "runId",
  "checksum",
  "contentFingerprint",
]);

/** Keys read per scope, with the revision each first saw, and the facts it read. */
export class KeyLedger {
  private readonly scopes = new Map<string, Map<Key, number>>();
  private readonly facts = new Map<string, Map<string, FactRef>>();
  private readonly observations = new Map<string, Map<Key, ObservedFact[]>>();
  private readonly local = new Map<string, Set<Key>>();
  private readonly loaderAnswers = new Map<
    string,
    Map<string, { kind: AskKind; createdAt: number }>
  >();

  recordObservation(
    scopes: readonly string[],
    key: Key,
    facts: ObservedFact[],
  ) {
    for (const scope of scopes) {
      const known =
        this.observations.get(scope) ?? new Map<Key, ObservedFact[]>();
      known.set(key, [...(known.get(key) ?? []), ...facts]);
      this.observations.set(scope, known);
    }
  }

  recordLocal(scopes: readonly string[], keys: readonly Key[]) {
    for (const scope of scopes) {
      const known = this.local.get(scope) ?? new Set<Key>();
      for (const key of keys) known.add(key);
      this.local.set(scope, known);
    }
  }

  localKeys(scope: string): ReadonlySet<Key> {
    return this.local.get(scope) ?? new Set();
  }

  observationsOf(scope: string) {
    return this.observations.get(scope) ?? new Map<Key, ObservedFact[]>();
  }

  recordLoaderAnswer(
    scope: string,
    hash: string,
    kind: AskKind,
    createdAt: number,
  ) {
    const known = this.loaderAnswers.get(scope) ?? new Map();
    known.set(hash, { kind, createdAt });
    this.loaderAnswers.set(scope, known);
  }

  loaderAnswersOf(scope: string) {
    return [...(this.loaderAnswers.get(scope) ?? [])].map(
      ([inputHash, answer]) => ({
        inputHash,
        ...answer,
      }),
    );
  }

  recordFacts(scopeKeys: readonly string[], facts: readonly FactRef[]) {
    for (const scopeKey of scopeKeys) {
      const known = this.facts.get(scopeKey) ?? new Map<string, FactRef>();
      for (const fact of facts) known.set(`${fact.kind}:${fact.id}`, fact);
      this.facts.set(scopeKey, known);
    }
  }

  factsOf(scopeKey: string): FactRef[] {
    return [...(this.facts.get(scopeKey)?.values() ?? [])];
  }

  record(
    scopeKey: string,
    revs: ReadonlyMap<Key, number>,
    keys: readonly Key[],
  ) {
    const ledger = this.scopes.get(scopeKey) ?? new Map<Key, number>();
    for (const key of keys)
      if (!ledger.has(key)) ledger.set(key, revs.get(key) ?? 0);
    this.scopes.set(scopeKey, ledger);
  }

  of(scopeKey: string): ReadonlyMap<Key, number> {
    return this.scopes.get(scopeKey) ?? new Map();
  }
}

/** The reads one scope makes; every read records its keys for that scope. */
export const acceptedContentKey = (key: Key): Key => `accepted-content:${key}`;

export interface ScopeReads {
  /** Compare a loaded row using the owner's versioned evidence projection. */
  acceptedContent(key: Key, version: number, content: Json): void;
  lookup<T extends KeyedTable>(
    table: T,
    index: ReadIndex,
    values: readonly string[],
  ): Promise<InferSelectModel<T>[]>;
  /**
   * Prepare a source-derived question under tracked roster revisions. The
   * callback is read-only and makes no producer call. A bare table depends on
   * every declared column; `{ table, columns }` on only the declared columns
   * the question reads, so writes to the others do not dirty the scope;
   * `{ index, values }` on a declared index's memberships of those values.
   */
  prepare<T>(
    sources: readonly (
      | PgTable
      | { table: PgTable; columns: readonly string[] }
      | { index: ReadIndex; values: readonly string[] }
    )[],
    load: (db: Database) => Promise<T>,
  ): Promise<T>;
  /** Rows by identity: `id`, or a snapshot table's entity foreign key. */
  rows<T extends PgTable>(
    table: T,
    ids: readonly string[],
  ): Promise<Map<string, InferSelectModel<T>>>;
  facts<T extends KeyedTable>(
    evidence: EvidenceKind<T>,
    keys: readonly Key[],
  ): Promise<Map<Key, InferSelectModel<T>[]>>;
  select<T extends PgTable>(
    table: T,
    keys: readonly Key[],
    where: SQL,
  ): Promise<InferSelectModel<T>[]>;
  selectIds(
    table: PgTable,
    keys: readonly Key[],
    where: SQL,
  ): Promise<{ id: string }[]>;
  /** `accepted` also returns baseline bindings a computation hides. */
  bindings(by: {
    events?: readonly string[];
    facts?: readonly FactRef[];
    accepted?: boolean;
  }): Promise<Binding[]>;
  /**
   * Stored outputs of declared asks a later read depends on, null when none
   * is stored. `c.answer` reuses them, so an answer-dependent scope reconciles
   * in the same round as its batchmates.
   */
  answers(asks: readonly AnswerRequest[]): Promise<(Json | null)[]>;
}

type AnswerRequest = { kind: AskKind; input: unknown };
/** The computation's answer loader; it records each answer for `scopes`. */
export type AnswerLoader = (
  scopes: readonly string[],
  asks: readonly AnswerRequest[],
) => Promise<(Json | null)[]>;

/**
 * The batch's reads. Its own methods record keys for every scope of the
 * batch (a shared hub record); `for(scopeKey)` records for that scope only,
 * and `for(scopeKeys)` for those scopes only.
 */
export interface Reads extends ScopeReads {
  /** Read a batch query and fence each scope's own keys in the same statement. */
  prepareEach<T>(
    keys: ReadonlyMap<string, readonly Key[]>,
    query: SQL,
  ): Promise<T[]>;
  for(scopeKey: string | readonly string[]): ScopeReads;
  /**
   * One predicate statement for the batch; each scope records only its own
   * keys, so a batchmate's input never wakes it.
   */
  selectEach<T extends PgTable>(
    table: T,
    keys: ReadonlyMap<string, readonly Key[]>,
    where: SQL,
  ): Promise<InferSelectModel<T>[]>;
}

type Pending<T> = {
  scopes: readonly string[];
  keys: readonly Key[];
  resolve(value: T): void;
  reject(error: unknown): void;
};

export type ReadMode = {
  db?: Database;
  /** Locked runs read each key's revision behind the gate they hold to commit. */
  locked: boolean;
  lockedRevisions?: ReadonlyMap<Key, number>;
  /** A released preview derives without baseline bindings. */
  hideBaseline: boolean;
};

export function createReads(
  q: Q,
  reconciler: Reconciler,
  batch: readonly string[],
  ledger: KeyLedger,
  mode: ReadMode,
  loadAnswers?: AnswerLoader,
  /** Scope keys whose unaccepted binding read returned a baseline row, in either mode. */
  baselineReaders?: Set<string>,
): Reads {
  const declaredTables = new Set<string>();
  const declaredEvidence = new Set<string>();
  let bindingsDeclared = false;
  for (const ref of reconciler.reads) {
    if (ref.type === "table") declaredTables.add(ref.name);
    else if (ref.type === "evidence") declaredEvidence.add(ref.evidence.kind);
    else bindingsDeclared = true;
  }
  const requireTable = (table: PgTable) => {
    const name = getTableName(table);
    if (!declaredTables.has(name))
      throw new KernelContractError(
        `Reconciler ${reconciler.scope} reads undeclared table ${name}`,
      );
    return name;
  };
  const declaredIndex = (index: ReadIndex) => {
    const name = requireTable(index.table);
    if (
      !reconciler.reads.some(
        (ref) =>
          ref.type === "table" &&
          ref.name === name &&
          ref.indexes?.includes(index),
      )
    )
      throw new KernelContractError(`Undeclared index ${index.name}`);
  };
  const observedRevisions = new Map<Key, number>();
  /** A key keeps the revision it was first read at for the whole batch. */
  const observe = (keys: readonly Key[], revs: ReadonlyMap<Key, number>) => {
    for (const [key, rev] of revs)
      if (!observedRevisions.has(key)) observedRevisions.set(key, rev);
    return new Map(
      keys.map((key) => {
        const rev = observedRevisions.get(key);
        if (rev === undefined)
          throw new KernelContractError(`Read ${key} without its revision`);
        return [key, rev];
      }),
    );
  };
  const lockedRevisionsOf = (keys: readonly Key[]) => {
    if (keys.some((key) => !mode.lockedRevisions!.has(key)))
      throw new LockedReadChangedError();
    return new Map(keys.map((key) => [key, mode.lockedRevisions!.get(key)!]));
  };
  const revisions = async (keys: readonly Key[]) =>
    mode.lockedRevisions
      ? lockedRevisionsOf(keys)
      : observe(
          keys,
          await readKeyRevs(
            q,
            keys.filter((key) => !observedRevisions.has(key)),
          ),
        );
  const standardMetadata = [
    "id",
    "shortcode",
    "createdAt",
    "updatedAt",
    "deletedAt",
  ];
  const projectedFieldsCache = new Map<
    string,
    Record<string, PgColumn> | undefined
  >();
  const tableProjection = (
    table: PgTable,
  ): Record<string, PgColumn> | undefined => {
    const name = getTableName(table);
    if (projectedFieldsCache.has(name)) return projectedFieldsCache.get(name);
    if (observableTables.has(name)) {
      projectedFieldsCache.set(name, undefined);
      return undefined;
    }
    const refs = reconciler.reads.filter(
      (ref): ref is Extract<typeof ref, { type: "table" }> =>
        ref.type === "table" && ref.name === name,
    );
    if (!refs.length || refs.some((ref) => ref.columns.length === 0)) {
      projectedFieldsCache.set(name, undefined);
      return undefined;
    }
    const allColumns = getTableColumns(table);
    const wanted = new Set<string>([
      ...Object.entries(allColumns)
        .filter(([, column]) => column.primary)
        .map(([key]) => key),
      ...standardMetadata,
    ]);
    for (const ref of refs) {
      for (const column of ref.columns) wanted.add(column);
      for (const column of ref.select ?? []) wanted.add(column);
      for (const index of ref.indexes ?? []) {
        for (const column of index.columns ?? []) wanted.add(column);
      }
    }
    const projected: Record<string, PgColumn> = {};
    for (const [key, column] of Object.entries(allColumns)) {
      if (wanted.has(key)) projected[key] = column;
    }
    const result =
      Object.keys(projected).length === Object.keys(allColumns).length
        ? undefined
        : projected;
    projectedFieldsCache.set(name, result);
    return result;
  };
  const guardProjectedRows = (
    table: PgTable,
    projection: TableProjection | undefined,
    rows: ColumnValues[],
  ): ColumnValues[] => {
    if (!process.env.VITEST || !projection || projection === "id") return rows;
    const allColumns = getTableColumns(table);
    const name = getTableName(table);
    return rows.map(
      (row) =>
        new Proxy(row, {
          get(target, prop, receiver) {
            if (
              typeof prop === "string" &&
              prop in allColumns &&
              !(prop in target)
            ) {
              throw new KernelContractError(
                `Reconciler ${reconciler.scope} read unprojected column ${name}.${prop}`,
              );
            }
            return Reflect.get(target, prop, receiver);
          },
        }),
    );
  };
  /** Rows and the revisions of `keys`, from the same statement. */
  const revised = async (
    table: PgTable,
    where: SQL,
    keys: readonly Key[],
    projection?: TableProjection,
  ) => {
    const resolved = projection ?? tableProjection(table);
    if (mode.lockedRevisions) {
      const revs = lockedRevisionsOf(keys);
      const fields =
        resolved === "id"
          ? { id: idColumn(table) }
          : (resolved ?? getTableColumns(table));
      const rows = await q.select(fields).from(table).where(where);
      return { rows: guardProjectedRows(table, resolved, rows), revs };
    }
    const read = await selectWithRevisions(
      q,
      table,
      where,
      keys.filter((key) => !observedRevisions.has(key)),
      resolved,
    );
    return {
      rows: guardProjectedRows(table, resolved, read.rows),
      revs: observe(keys, read.revs),
    };
  };
  const recordAll = (
    scopes: readonly string[],
    revs: ReadonlyMap<Key, number>,
    keys: readonly Key[],
  ) => {
    for (const scope of scopes) ledger.record(scope, revs, keys);
  };

  /** Coalesce same-tick requests of one source into one statement. */
  const coalesced = <R>(
    run: (keys: readonly Key[]) => Promise<{
      revs: ReadonlyMap<Key, number>;
      pick: (keys: readonly Key[]) => R;
    }>,
  ) => {
    let queue: Pending<R>[] = [];
    return (scopes: readonly string[], keys: readonly Key[]) =>
      new Promise<R>((resolve, reject) => {
        queue.push({ scopes, keys, resolve, reject });
        if (queue.length > 1) return;
        queueMicrotask(() => {
          const flushed = queue;
          queue = [];
          const all = [...new Set(flushed.flatMap((entry) => entry.keys))];
          void (async () => {
            const { revs, pick } = await run(all);
            for (const entry of flushed) {
              recordAll(entry.scopes, revs, entry.keys);
              entry.resolve(pick(entry.keys));
            }
          })().catch((error: unknown) => {
            for (const entry of flushed) entry.reject(error);
          });
        });
      });
  };

  /**
   * One reader per table: the row reads and index lookups of one tick share a
   * statement, and a row read once by its key serves the rest of the batch at
   * the revision it was read at.
   */
  const tableReaders = new Map<
    string,
    ReturnType<typeof coalesced<ColumnValues[]>>
  >();
  const tableReader = (table: PgTable) => {
    const name = getTableName(table);
    const existing = tableReaders.get(name);
    if (existing) return existing;
    const indexes = reconciler.reads.flatMap((ref) =>
      ref.type === "table" && ref.name === name ? (ref.indexes ?? []) : [],
    );
    const rowPrefix = `row:${name}:`;
    const indexOf = (key: Key) =>
      indexes.find((index) => key.startsWith(`index:${index.name}:`));
    // A snapshot table's identity is its entity foreign key, not `id`.
    const identityOf = (row: ColumnValues) =>
      String(row[identityProperty(table)]);
    const byId = new Map<string, ColumnValues | null>();
    const reader = coalesced<ColumnValues[]>(async (keys) => {
      const ids = keys.flatMap((key) =>
        key.startsWith(rowPrefix) && !byId.has(key.slice(rowPrefix.length))
          ? [key.slice(rowPrefix.length)]
          : [],
      );
      const lookups = new Map<ReadIndex, string[]>();
      for (const key of keys) {
        const index = indexOf(key);
        if (!index) continue;
        const values = lookups.get(index) ?? [];
        values.push(key.slice(`index:${index.name}:`.length));
        lookups.set(index, values);
      }
      const identity = idColumn(table);
      const predicates = [
        ...(ids.length
          ? [sql`${identity} = ANY(${columnArrayParam(ids)})`]
          : []),
        ...[...lookups].map(([index, values]) => index.where(values)),
      ];
      // An OR across branches is planned as one filter, so one unindexable
      // branch scans the whole table. Each branch selects identities on its
      // own plan; the outer read stays one statement with its revisions.
      const where =
        predicates.length > 1
          ? sql`${identity} = ANY(ARRAY(${sql.join(
              predicates.map(
                (predicate) =>
                  sql`SELECT ${identity} FROM ${table} WHERE ${predicate}`,
              ),
              sql` UNION `,
            )}))`
          : predicates[0];
      const read = where
        ? await revised(table, where, [
            ...ids.map((id) => rowKey(name, id)),
            ...[...lookups].flatMap(([index, values]) =>
              values.map((value) => indexKey(index.name, value)),
            ),
          ])
        : { rows: [], revs: new Map<Key, number>() };
      // Only a row read by its own key is cached: an index lookup observes the
      // index key, not the row's revision.
      const direct = new Set(ids);
      for (const id of ids) byId.set(id, null);
      for (const row of read.rows)
        if (direct.has(identityOf(row))) byId.set(identityOf(row), row);
      return {
        revs: mode.lockedRevisions
          ? lockedRevisionsOf(keys)
          : observe(keys, read.revs),
        pick: (requested) => {
          const wanted = new Set(requested);
          const index = requested[0] ? indexOf(requested[0]) : undefined;
          return index
            ? read.rows.filter((row) =>
                index
                  .values(row)
                  .some((value) => wanted.has(indexKey(index.name, value))),
              )
            : requested.flatMap((key) => {
                const row = byId.get(key.slice(rowPrefix.length));
                return row ? [row] : [];
              });
        },
      };
    });
    tableReaders.set(name, reader);
    return reader;
  };
  const factReaders = new Map<
    string,
    ReturnType<typeof coalesced<Map<Key, unknown[]>>>
  >();
  const bindingReader = coalesced<Binding[]>(async (keys) => {
    const events = keys.flatMap((key) =>
      key.startsWith("binding:event:")
        ? [key.slice("binding:event:".length)]
        : [],
    );
    const factsByKind = new Map<string, string[]>();
    for (const key of keys) {
      if (!key.startsWith("binding:fact:")) continue;
      const fact = key.slice("binding:fact:".length);
      // Match the existing joined key even when a component contains a colon.
      for (let i = fact.indexOf(":"); i !== -1; i = fact.indexOf(":", i + 1)) {
        const kind = fact.slice(0, i);
        const ids = factsByKind.get(kind) ?? [];
        ids.push(fact.slice(i + 1));
        factsByKind.set(kind, ids);
      }
    }
    const predicates = [...factsByKind].map(
      ([kind, ids]) =>
        sql`(${evidenceBinding.factKind} = ${kind}
          AND ${evidenceBinding.factId} = ANY(${textArrayParam(ids)}))`,
    );
    if (events.length)
      predicates.push(
        sql`${evidenceBinding.eventKey} = ANY(${textArrayParam(events)})`,
      );
    const { rows, revs } = await revised(
      evidenceBinding,
      or(...predicates) ?? sql`false`,
      keys,
    );
    // SAFETY: rows come from `select().from(evidenceBinding)`.
    const bindings: Binding[] = (
      rows as (typeof evidenceBinding.$inferSelect)[]
    ).map((row) => ({
      fact: { kind: row.factKind, id: row.factId },
      eventKey: row.eventKey,
      basis: row.basis,
      scope: { kind: row.scopeKind, key: row.scopeKey },
    }));
    return {
      revs,
      pick: (requested) => {
        const wanted = new Set(requested);
        return bindings.filter(
          (binding) =>
            wanted.has(bindingEventKey(binding.eventKey)) ||
            wanted.has(bindingFactKey(binding.fact)),
        );
      },
    };
  });

  const selectKeys = (table: PgTable, keys: readonly Key[]) => {
    const name = requireTable(table);
    return [
      ...new Set(
        keys.length
          ? keys
          : reconciler.reads.flatMap((ref) =>
              ref.type === "table" && ref.name === name
                ? ref.columns.map((column) => columnKey(name, column))
                : [],
            ),
      ),
    ];
  };

  const observableTables = new Map(
    reconciler.reads.flatMap((ref) =>
      ref.type === "evidence"
        ? [[getTableName(ref.evidence.table), ref.evidence] as const]
        : [],
    ),
  );
  function observeEvidence<T extends KeyedTable>(
    scopes: readonly string[],
    key: Key,
    evidence: EvidenceKind<T>,
    entries: readonly InferSelectModel<T>[],
  ) {
    ledger.recordFacts(
      scopes,
      entries.map((row) => ({
        kind: evidence.kind,
        id: String(row.id),
      })),
    );
    ledger.recordObservation(
      scopes,
      key,
      entries.map((row) => {
        const content =
          evidence.content?.(row) ??
          Object.fromEntries(
            Object.entries(row).filter(
              ([column]) => !captureMetadata.has(column),
            ),
          );
        return {
          content: sha256Text(canonicalJson([evidence.kind, content])),
          createdAt:
            row.createdAt instanceof Date ? row.createdAt.getTime() : 0,
        };
      }),
    );
  }

  const acceptedContent = (
    scopes: readonly string[],
    key: Key,
    version: number,
    content: Json,
  ) =>
    ledger.recordObservation(scopes, acceptedContentKey(key), [
      {
        content: sha256Text(canonicalJson([version, content])),
        createdAt: 0,
      },
    ]);
  const scopeReads = (
    scopes: readonly string[],
    single = false,
  ): ScopeReads => ({
    acceptedContent(key, version, content) {
      acceptedContent(scopes, key, version, content);
    },
    async lookup<T extends KeyedTable>(
      table: T,
      index: ReadIndex,
      values: readonly string[],
    ) {
      declaredIndex(index);
      const keys = values.map((value) => indexKey(index.name, value));
      if (single) ledger.recordLocal(scopes, keys);
      const rows = await tableReader(table)(scopes, keys);
      const version = index.acceptedProjection;
      if (single && version !== undefined && index.project) {
        const membership = new Map<string, [string, string | null][]>(
          values.map((value) => [value, []]),
        );
        const property = identityProperty(table);
        for (const row of rows) {
          for (const value of new Set(index.values(row))) {
            const entries = membership.get(value);
            if (entries)
              entries.push([String(row[property]), index.project(row, value)]);
          }
        }
        for (const [value, entries] of membership) {
          entries.sort(([left], [right]) => left.localeCompare(right));
          acceptedContent(
            scopes,
            indexKey(index.name, value),
            version,
            entries,
          );
        }
      }
      // SAFETY: the index selects and partitions rows of this exact table.
      return rows as InferSelectModel<T>[];
    },
    async prepare(sources, load) {
      if (!mode.db)
        throw new KernelContractError(
          "Prepared sources require the computation database",
        );
      const keys = sources.flatMap((source) => {
        if (!is(source, PgTable) && "index" in source) {
          declaredIndex(source.index);
          return source.values.map((value) =>
            indexKey(source.index.name, value),
          );
        }
        const { table, columns } = is(source, PgTable)
          ? { table: source, columns: null }
          : source;
        const name = requireTable(table);
        const declared = reconciler.reads.flatMap((ref) =>
          ref.type === "table" && ref.name === name ? ref.columns : [],
        );
        for (const column of columns ?? [])
          if (!declared.includes(column))
            throw new KernelContractError(
              `Reconciler ${reconciler.scope} reads undeclared column ${name}.${column}`,
            );
        return (columns ?? declared).map((column) => columnKey(name, column));
      });
      const revs = await revisions(keys);
      const value = await load(mode.db);
      recordAll(scopes, revs, keys);
      if (single) ledger.recordLocal(scopes, keys);
      return value;
    },
    async rows<T extends PgTable>(table: T, ids: readonly string[]) {
      const name = requireTable(table);
      const keys = ids.map((id) => rowKey(name, id));
      if (single) ledger.recordLocal(scopes, keys);
      const rows = await tableReader(table)(scopes, keys);
      const property = identityProperty(table);
      // SAFETY: rows come from `select().from(table)` of this same table.
      return new Map(rows.map((row) => [String(row[property]), row])) as Map<
        string,
        InferSelectModel<T>
      >;
    },

    async facts<T extends KeyedTable>(
      evidence: EvidenceKind<T>,
      keys: readonly Key[],
    ) {
      if (!declaredEvidence.has(evidence.kind))
        throw new KernelContractError(
          `Reconciler ${reconciler.scope} reads undeclared evidence ${evidence.kind}`,
        );
      let reader = factReaders.get(evidence.kind);
      if (!reader) {
        reader = coalesced(async (all) => {
          const table: PgTable = evidence.table;
          const where = and(
            eq(factKey.factKind, evidence.kind),
            sql`${factKey.key} = ANY(${textArrayParam(all)})`,
          )!;
          const id = idColumn(table);
          const sameId = eq(sql`${id}::text`, factKey.factId);
          // Match the indexed UUID before checking the exact stored text.
          const join =
            id.getSQLType() === "uuid"
              ? and(
                  sql`${id} = CASE WHEN pg_input_is_valid(${factKey.factId}, ${"uuid"})
                  THEN ${factKey.factId}::uuid END`,
                  sameId,
                )!
              : sameId;
          const unseen = all.filter((key) => !observedRevisions.has(key));
          let joined: { key: string; row: unknown }[] = [];
          let revs: ReadonlyMap<Key, number> = new Map();
          if (all.length && (mode.lockedRevisions || !unseen.length)) {
            revs = mode.lockedRevisions
              ? lockedRevisionsOf(all)
              : observe(all, new Map());
            joined = await q
              .select({ key: factKey.key, row: table })
              .from(factKey)
              .innerJoin(table, join)
              .where(where);
          } else if (all.length) {
            // One statement for the revisions and the facts; see `selectWithRevisions`.
            const result = await q
              .select({
                revs: revisionsOnce,
                key: factKey.key,
                row: table,
              })
              .from(revisionsSource(unseen))
              .leftJoin(factKey, where)
              .leftJoin(table, join);
            revs = observe(
              all,
              parseRevisions(
                unseen,
                result.find((entry) => entry.revs !== null)?.revs,
              ),
            );
            for (const entry of result)
              if (entry.key && entry.row)
                joined.push({ key: entry.key, row: entry.row });
          }
          const byKey = new Map<Key, unknown[]>();
          for (const entry of joined) {
            const list = byKey.get(entry.key) ?? [];
            list.push(entry.row);
            byKey.set(entry.key, list);
          }
          return {
            revs,
            pick: (requested) =>
              new Map(requested.map((key) => [key, byKey.get(key) ?? []])),
          };
        });
        factReaders.set(evidence.kind, reader);
      }
      // SAFETY: rows come from `select().from(evidence.table)`.
      const rows = (await reader(scopes, keys)) as Map<
        Key,
        InferSelectModel<T>[]
      >;
      for (const [key, entries] of rows)
        observeEvidence(scopes, key, evidence, entries);
      return rows;
    },

    async select<T extends PgTable>(
      table: T,
      keys: readonly Key[],
      where: SQL,
    ) {
      const predicateKeys = selectKeys(table, keys);
      const { rows, revs } = await revised(table, where, predicateKeys);
      recordAll(scopes, revs, predicateKeys);
      if (single) ledger.recordLocal(scopes, keys);
      const name = getTableName(table);
      const evidence =
        single && scopes.length === 1 ? observableTables.get(name) : undefined;
      if (evidence)
        observeEvidence(scopes, `predicate:${name}`, evidence, rows);
      // SAFETY: rows come from `select().from(table)` of this same table.
      return rows as InferSelectModel<T>[];
    },

    async selectIds(table, keys, where) {
      const predicateKeys = selectKeys(table, keys);
      const { rows, revs } = await revised(table, where, predicateKeys, "id");
      recordAll(scopes, revs, predicateKeys);
      if (single) ledger.recordLocal(scopes, keys);
      return rows.map((row) => ({ id: String(row.id) }));
    },

    async bindings(by) {
      if (!bindingsDeclared)
        throw new KernelContractError(
          `Reconciler ${reconciler.scope} reads undeclared evidence bindings`,
        );
      const keys = [
        ...(by.events ?? []).map(bindingEventKey),
        ...(by.facts ?? []).map(bindingFactKey),
      ];
      if (single) ledger.recordLocal(scopes, keys);
      const bindings = await bindingReader(scopes, keys);
      if (
        baselineReaders &&
        !by.accepted &&
        bindings.some(
          (binding) => binding.basis === ("baseline" satisfies BindingBasis),
        )
      )
        for (const scope of scopes) baselineReaders.add(scope);
      return mode.hideBaseline && !by.accepted
        ? bindings.filter(
            (binding) => binding.basis !== ("baseline" satisfies BindingBasis),
          )
        : bindings;
    },

    async answers(asks) {
      for (const { kind } of asks)
        if (
          !reconciler.asks.some((declared) => declared.feature === kind.feature)
        )
          throw new KernelContractError(
            `Reconciler ${reconciler.scope} reads undeclared ask ${kind.feature}`,
          );
      if (!loadAnswers)
        throw new KernelContractError("Answer reads require the computation");
      return asks.length ? loadAnswers(scopes, asks) : [];
    },
  });

  return {
    ...scopeReads(batch),
    for: (scope) =>
      scopeReads(typeof scope === "string" ? [scope] : scope, true),
    async prepareEach<T>(
      keys: ReadonlyMap<string, readonly Key[]>,
      query: SQL,
    ) {
      const all = [...new Set([...keys.values()].flat())];
      const locked = mode.lockedRevisions ? lockedRevisionsOf(all) : null;
      const fresh = locked
        ? []
        : all.filter((key) => !observedRevisions.has(key));
      const { rows } = await q.execute<{ revs: unknown; row: T | null }>(sql`
        SELECT ${revisionsOnce} AS revs, to_jsonb(candidate) AS row FROM ${revisionsSource(fresh)}
        LEFT JOIN LATERAL (${query}) candidate ON TRUE`);
      const revs = locked ?? observe(all, parseRevisions(fresh, rows[0]?.revs));
      for (const [scope, own] of keys) {
        ledger.record(scope, revs, own);
        ledger.recordLocal([scope], own);
      }
      return rows.flatMap(({ row }) => (row === null ? [] : [row]));
    },
    async selectEach<T extends PgTable>(
      table: T,
      keys: ReadonlyMap<string, readonly Key[]>,
      where: SQL,
    ) {
      requireTable(table);
      const all = [...new Set([...keys.values()].flat())];
      if (!all.length) return [];
      const { rows, revs } = await revised(table, where, all);
      for (const [scope, own] of keys) {
        ledger.record(scope, revs, own);
        ledger.recordLocal([scope], own);
      }
      // SAFETY: rows come from `select().from(table)` of this same table.
      return rows as InferSelectModel<T>[];
    },
  };
}

/** The strongest binding per fact: decision, then baseline, then proven. */
export function effectiveBindings(bindings: readonly Binding[]): Binding[] {
  const order = {
    decision: 0,
    baseline: 1,
    proven: 2,
  } satisfies Record<BindingBasis, number>;
  const best = new Map<string, Binding>();
  for (const binding of bindings) {
    const id = `${binding.fact.kind}:${binding.fact.id}`;
    const current = best.get(id);
    if (!current || order[binding.basis] < order[current.basis])
      best.set(id, binding);
  }
  return [...best.values()];
}
