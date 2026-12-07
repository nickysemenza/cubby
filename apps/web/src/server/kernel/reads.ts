/**
 * Keyed reads record, per key, a fingerprint of the rows the read returned,
 * including misses. Same-tick reads coalesce across scopes into one statement
 * per source.
 */
import type { BindingBasis } from "@cubby/schemas/kernel/machinery";
import {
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
import { evidenceBinding } from "~/server/db/kernel-schema";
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
import { factLookupWhere, rowFactKeys } from "./evidence-keys";
import {
  ABSENT,
  fingerprint,
  fingerprintAll,
  type Fingerprint,
} from "./fingerprint";
import {
  acceptedContentKey,
  canonicalJson,
  bindingEventKey,
  bindingFactKey,
  rowKey,
  indexKey,
  columnKey,
} from "./keys";

type Q = Pick<RepositoryQueryClient, "select" | "execute">;

export class KernelContractError extends Error {
  override name = "KernelContractError";
}

type TableProjection = "id" | Record<string, PgColumn>;

/**
 * Fingerprints of a batch query's rows for each scope's keys. Rows naming
 * their scope in a `key` column fingerprint per scope when no key is shared;
 * otherwise every key reads the whole result.
 */
function scopedPrints(
  keys: ReadonlyMap<string, readonly Key[]>,
  rows: readonly unknown[],
): Map<Key, Fingerprint> {
  const owners = new Map<Key, string[]>();
  for (const [scope, own] of keys)
    for (const key of new Set(own))
      owners.set(key, [...(owners.get(key) ?? []), scope]);
  const byScope = new Map<string, unknown[]>();
  const partitioned = rows.every((row) => {
    const scope =
      row && typeof row === "object" && "key" in row ? row.key : undefined;
    if (typeof scope !== "string" || !keys.has(scope)) return false;
    byScope.set(scope, [...(byScope.get(scope) ?? []), row]);
    return true;
  });
  const whole = fingerprint(rows.map((row) => canonicalJson(row)).sort());
  return new Map(
    [...owners].map(([key, scopes]) => [
      key,
      partitioned && scopes.length === 1
        ? fingerprint(
            (byScope.get(scopes[0]!) ?? [])
              .map((row) => canonicalJson(row))
              .sort(),
          )
        : whole,
    ]),
  );
}

/**
 * Rows in identity order, so one result always fingerprints alike. A table
 * with no single identity column (a composite key such as `RecordKey`) orders
 * by each row's own fingerprint.
 */
const sortedRows = (
  rows: readonly ColumnValues[],
  identity: string | undefined,
) => {
  const order = (row: ColumnValues) =>
    identity === undefined ? fingerprint(row) : String(row[identity]);
  return [...rows].sort((left, right) => (order(left) < order(right) ? -1 : 1));
};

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

const STANDARD_METADATA = [
  "id",
  "shortcode",
  "createdAt",
  "updatedAt",
  "deletedAt",
] as const;

/** Columns `tableReader` selects for `table` under `reconciler`, or undefined for all. */
function projectedTableColumns(
  reconciler: Reconciler,
  table: PgTable,
): Record<string, PgColumn> | undefined {
  const name = getTableName(table);
  if (
    reconciler.reads.some(
      (ref) =>
        ref.type === "evidence" && getTableName(ref.evidence.table) === name,
    )
  )
    return undefined;
  const refs = reconciler.reads.filter(
    (ref): ref is Extract<typeof ref, { type: "table" }> =>
      ref.type === "table" && ref.name === name,
  );
  if (!refs.length || refs.some((ref) => ref.columns.length === 0))
    return undefined;
  const allColumns = getTableColumns(table);
  const wanted = new Set<string>([
    ...Object.entries(allColumns)
      .filter(([, column]) => column.primary)
      .map(([key]) => key),
    ...STANDARD_METADATA,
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
  return Object.keys(projected).length === Object.keys(allColumns).length
    ? undefined
    : projected;
}

/** Fingerprint of a single row under the exact projection `tableReader` reads. */
export function projectedRowFingerprint(
  reconciler: Reconciler,
  table: PgTable,
  row: ColumnValues | null,
): Fingerprint {
  if (!row) return fingerprint(null);
  const fields =
    projectedTableColumns(reconciler, table) ?? getTableColumns(table);
  const projected: ColumnValues = {};
  for (const key of Object.keys(fields))
    projected[key] = key in row ? row[key] : null;
  return fingerprint(projected);
}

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

/** Keys read per scope, with the fingerprint each first saw per source, and the facts it read. */
export class KeyLedger {
  private readonly scopes = new Map<
    string,
    Map<Key, Map<string, Fingerprint>>
  >();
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
    prints: ReadonlyMap<Key, Fingerprint>,
    keys: readonly Key[],
    source = "default",
  ) {
    const ledger =
      this.scopes.get(scopeKey) ?? new Map<Key, Map<string, Fingerprint>>();
    for (const key of keys) {
      let bySource = ledger.get(key);
      if (!bySource) {
        bySource = new Map();
        ledger.set(key, bySource);
      }
      if (!bySource.has(source))
        bySource.set(source, prints.get(key) ?? ABSENT);
    }
    this.scopes.set(scopeKey, ledger);
  }

  of(scopeKey: string): ReadonlyMap<Key, Fingerprint> {
    const ledger = this.scopes.get(scopeKey);
    if (!ledger) return new Map();
    return new Map(
      [...ledger].map(([key, bySource]) => {
        if (bySource.size === 1) return [key, bySource.values().next().value!];
        return [
          key,
          fingerprint(
            [...bySource].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ),
        ];
      }),
    );
  }
}

/** The reads one scope makes; every read records its keys for that scope. */
export { acceptedContentKey };

export interface ScopeReads {
  /** Compare a loaded row using the owner's versioned evidence projection. */
  acceptedContent(key: Key, version: number, content: Json): void;
  lookup<T extends KeyedTable>(
    table: T,
    index: ReadIndex,
    values: readonly string[],
  ): Promise<InferSelectModel<T>[]>;
  /**
   * Prepare a source-derived question under tracked roster fingerprints. The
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
  /** Locked runs load, compute and publish behind the gate they hold to commit. */
  locked: boolean;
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
  const observedPrints = new Map<string, Map<Key, Fingerprint>>();
  /** A key keeps the fingerprint it was first read at from each source for the whole batch. */
  const observe = (
    keys: readonly Key[],
    prints: ReadonlyMap<Key, Fingerprint>,
    source = "default",
  ) => {
    let bySource = observedPrints.get(source);
    if (!bySource) {
      bySource = new Map();
      observedPrints.set(source, bySource);
    }
    for (const [key, print] of prints)
      if (!bySource.has(key)) bySource.set(key, print);
    return new Map(
      keys.map((key) => {
        const print = bySource.get(key);
        if (print === undefined)
          throw new KernelContractError(`Read ${key} without its fingerprint`);
        return [key, print];
      }),
    );
  };
  const projectedFieldsCache = new Map<
    string,
    Record<string, PgColumn> | undefined
  >();
  const tableProjection = (
    table: PgTable,
  ): Record<string, PgColumn> | undefined => {
    const name = getTableName(table);
    if (projectedFieldsCache.has(name)) return projectedFieldsCache.get(name);
    const result = projectedTableColumns(reconciler, table);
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
  /**
   * Each key's fingerprint within one predicate result: a row key by its row,
   * a declared index key by its membership, any other key by the whole result.
   */
  const keyPrints = (
    table: PgTable,
    rows: readonly ColumnValues[],
    keys: readonly Key[],
  ): Map<Key, Fingerprint> => {
    const name = getTableName(table);
    const columns = getTableColumns(table);
    const primary = Object.entries(columns).filter(
      ([, column]) => column.primary,
    );
    const identity =
      "id" in columns
        ? "id"
        : primary.length === 1
          ? primary[0]![0]
          : undefined;
    const rowPrefix = `row:${name}:`;
    const indexes = reconciler.reads.flatMap((ref) =>
      ref.type === "table" && ref.name === name ? (ref.indexes ?? []) : [],
    );
    let whole: Fingerprint | undefined;
    let byId: Map<string, ColumnValues> | undefined;
    const prints = new Map<Key, Fingerprint>();
    for (const key of keys) {
      if (key.startsWith(rowPrefix)) {
        byId ??= new Map(
          rows.map((row) => [String(row[identity ?? "id"] ?? row.id), row]),
        );
        prints.set(
          key,
          fingerprint(byId.get(key.slice(rowPrefix.length)) ?? null),
        );
        continue;
      }
      const index = indexes.find((candidate) =>
        key.startsWith(`index:${candidate.name}:`),
      );
      if (index && rows.every((row) => Object.keys(row).length > 1)) {
        const value = key.slice(`index:${index.name}:`.length);
        prints.set(
          key,
          fingerprint(
            sortedRows(
              rows.filter((row) => index.values(row).includes(value)),
              identity,
            ).map((row) => [
              identity === undefined
                ? fingerprint(row)
                : String(row[identity] ?? row.id),
              index.project ? index.project(row, value) : row,
            ]),
          ),
        );
        continue;
      }
      whole ??= fingerprint(sortedRows(rows, identity));
      prints.set(key, whole);
    }
    return prints;
  };
  /** The rows of `table` matching `where`, under the declared projection. */
  const selectRows = async (
    table: PgTable,
    where: SQL,
    projection?: TableProjection,
  ): Promise<ColumnValues[]> => {
    const resolved = projection ?? tableProjection(table);
    const fields =
      resolved === "id"
        ? { id: idColumn(table) }
        : (resolved ?? getTableColumns(table));
    const rows: ColumnValues[] = await q
      .select(fields)
      .from(table)
      .where(where);
    return guardProjectedRows(table, resolved, rows);
  };
  /** Rows, and every key fingerprinted by the whole result. */
  const revised = async (
    table: PgTable,
    where: SQL,
    keys: readonly Key[],
    projection?: TableProjection,
  ) => {
    const source = `table:${getTableName(table)}${projection === "id" ? ":id" : ""}`;
    const rows = await selectRows(table, where, projection);
    return {
      rows,
      prints: observe(keys, keyPrints(table, rows, keys), source),
      source,
    };
  };
  const recordAll = (
    scopes: readonly string[],
    prints: ReadonlyMap<Key, Fingerprint>,
    keys: readonly Key[],
    source = "default",
  ) => {
    for (const scope of scopes) ledger.record(scope, prints, keys, source);
  };

  /** Coalesce same-tick requests of one source into one statement. */
  const coalesced = <R>(
    run: (keys: readonly Key[]) => Promise<{
      prints: ReadonlyMap<Key, Fingerprint>;
      pick: (keys: readonly Key[]) => R;
    }>,
    source = "default",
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
            const { prints, pick } = await run(all);
            for (const entry of flushed) {
              recordAll(entry.scopes, prints, entry.keys, source);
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
   * the fingerprint it was read at.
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
    const source = `table:${name}`;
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
      // own plan; the outer read stays one statement.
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
      const rows = where ? await selectRows(table, where) : [];
      // Only a row read by its own key is cached: an index lookup observes the
      // index key's membership, not the row.
      const direct = new Set(ids);
      for (const id of ids) byId.set(id, null);
      for (const row of rows)
        if (direct.has(identityOf(row))) byId.set(identityOf(row), row);
      const prints = new Map<Key, Fingerprint>();
      for (const id of ids)
        prints.set(rowKey(name, id), fingerprint(byId.get(id) ?? null));
      for (const [index, values] of lookups) {
        const wanted = new Set(values);
        const members = new Map<string, [string, unknown][]>(
          values.map((value) => [value, []]),
        );
        for (const row of rows)
          for (const value of new Set(index.values(row)))
            if (wanted.has(value))
              members
                .get(value)!
                .push([
                  identityOf(row),
                  index.project ? index.project(row, value) : row,
                ]);
        for (const [value, entries] of members)
          prints.set(
            indexKey(index.name, value),
            fingerprint(
              entries.sort(([left], [right]) => (left < right ? -1 : 1)),
            ),
          );
      }
      const read = { rows };
      return {
        prints: observe(keys, prints, source),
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
    }, source);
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
    const rows = await selectRows(
      evidenceBinding,
      or(...predicates) ?? sql`false`,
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
    const matching = new Map<Key, string[]>(keys.map((key) => [key, []]));
    for (const binding of bindings) {
      const print = canonicalJson(binding);
      for (const key of [
        bindingEventKey(binding.eventKey),
        bindingFactKey(binding.fact),
      ])
        matching.get(key)?.push(print);
    }
    return {
      prints: observe(
        keys,
        new Map(
          [...matching].map(([key, entries]) => [
            key,
            fingerprint(entries.sort()),
          ]),
        ),
        "binding",
      ),
      pick: (requested) => {
        const wanted = new Set(requested);
        return bindings.filter(
          (binding) =>
            wanted.has(bindingEventKey(binding.eventKey)) ||
            wanted.has(bindingFactKey(binding.fact)),
        );
      },
    };
  }, "binding");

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
      const value = await load(mode.db);
      recordAll(
        scopes,
        observe(keys, fingerprintAll(keys, value), "prepare"),
        keys,
        "prepare",
      );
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
        const source = `fact:${evidence.kind}`;
        reader = coalesced(async (all) => {
          const table: PgTable = evidence.table;
          const rows: ColumnValues[] = all.length
            ? await q.select().from(table).where(factLookupWhere(evidence, all))
            : [];
          const wanted = new Set(all);
          const byKey = new Map<Key, ColumnValues[]>(
            all.map((key) => [key, []]),
          );
          for (const row of rows)
            for (const key of new Set(rowFactKeys(evidence, row)))
              if (wanted.has(key)) byKey.get(key)!.push(row);
          const identity = identityProperty(table);
          for (const [key, entries] of byKey)
            byKey.set(key, sortedRows(entries, identity));
          return {
            prints: observe(
              all,
              new Map(
                [...byKey].map(([key, entries]) => [key, fingerprint(entries)]),
              ),
              source,
            ),
            pick: (requested) =>
              new Map(requested.map((key) => [key, byKey.get(key) ?? []])),
          };
        }, source);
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
      const { rows, prints, source } = await revised(
        table,
        where,
        predicateKeys,
      );
      recordAll(scopes, prints, predicateKeys, source);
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
      const { rows, prints, source } = await revised(
        table,
        where,
        predicateKeys,
        "id",
      );
      recordAll(scopes, prints, predicateKeys, source);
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
      const { rows } = await q.execute<{ row: T | null }>(sql`
        SELECT to_jsonb(candidate) AS row FROM (${query}) candidate`);
      const prints = observe(
        all,
        scopedPrints(
          keys,
          rows.map(({ row }) => row),
        ),
        "prepareEach",
      );
      for (const [scope, own] of keys) {
        ledger.record(scope, prints, own, "prepareEach");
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
      const { rows, prints, source } = await revised(table, where, all);
      for (const [scope, own] of keys) {
        ledger.record(scope, prints, own, source);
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
