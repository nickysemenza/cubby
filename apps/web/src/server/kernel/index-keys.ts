/**
 * Declared index keys of written rows (ADR 0029 section 5). Predicate reads
 * record index membership keys, including empty reads. Creates and removals
 * raise the affected memberships. Updates to a projected index raise a key
 * only when the membership or projected value changes. Joined predicates
 * use memberships from the committed graph before and after the write.
 *
 * A reconciler publication and a repoint hold both rows. An authored writer
 * reports after its write, so the kernel stores each row's membership as
 * `index:<table>` facts and every writer of the row replaces them: the stored
 * keys are the row before an authored write.
 */
import { and, eq, getTableName, inArray } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { factKey } from "~/server/db/kernel-schema";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";

import type {
  ColumnValues,
  IndexChange,
  IndexMembership,
  Key,
  ReadIndex,
} from "./define";
import { insertFactKeys, replaceFactKeys } from "./dirty";
import { indexKey } from "./keys";
import type { KernelRegistry } from "./registry";

type Q = Pick<RepositoryQueryClient, "execute" | "select" | "delete">;

const plainIndexes = (registry: KernelRegistry, table: string) =>
  (registry.indexes.get(table) ?? []).filter((index) => !index.related);

/** The plain declared index keys one row is a member of. */
export function rowIndexKeys(
  registry: KernelRegistry,
  table: string,
  row: ColumnValues,
): Key[] {
  return plainIndexes(registry, table).flatMap((index) =>
    index.values(row).map((value) => indexKey(index.name, value)),
  );
}

/** An update raises changed memberships and changed projections within a membership. */
export function changedRowIndexKeys(
  registry: KernelRegistry,
  table: string,
  before: ColumnValues,
  after: ColumnValues,
): Key[] {
  return plainIndexes(registry, table).flatMap((index) => {
    const prior = new Set(index.values(before));
    const next = new Set(index.values(after));
    return [...new Set([...prior, ...next])]
      .filter(
        (value) =>
          !prior.has(value) ||
          !next.has(value) ||
          !index.project ||
          index.project(before, value) !== index.project(after, value),
      )
      .map((value) => indexKey(index.name, value));
  });
}

/** Index fact rows for written rows of an indexed table. */
function indexFacts(
  registry: KernelRegistry,
  table: string,
  rows: readonly ColumnValues[],
): { kind: string; id: string; keys: Key[] }[] {
  if (!plainIndexes(registry, table).length) return [];
  return rows.map((row) => ({
    kind: `index:${table}`,
    id: String(row.id),
    keys: rowIndexKeys(registry, table, row),
  }));
}

/** Replace the stored membership of rows with their current values. */
export async function storeIndexFacts(
  q: Pick<Q, "execute" | "delete">,
  registry: KernelRegistry,
  table: string,
  rows: readonly ColumnValues[],
): Promise<void> {
  if (!rows.length || !plainIndexes(registry, table).length) return;
  await q.delete(factKey).where(
    and(
      eq(factKey.factKind, `index:${table}`),
      inArray(
        factKey.factId,
        rows.map((row) => String(row.id)),
      ),
    ),
  );
  await insertFactKeys(q, indexFacts(registry, table, rows));
}

/**
 * Store the membership of rows an authored writer just wrote and return the
 * keys they held before and hold now.
 */
export async function reindexRows(
  q: Q,
  registry: KernelRegistry,
  table: string,
  ids: readonly string[],
  rows: readonly ColumnValues[],
  beforeRows: readonly ColumnValues[] = [],
): Promise<Key[]> {
  if (!ids.length || !plainIndexes(registry, table).length) return [];
  const previous = await replaceFactKeys(
    q,
    `index:${table}`,
    rows.map((row) => String(row.id)),
    indexFacts(registry, table, rows),
    ids,
  );
  const before = new Map(beforeRows.map((row) => [String(row.id), row]));
  const after = new Map(rows.map((row) => [String(row.id), row]));
  const indexes = plainIndexes(registry, table);
  const changed = new Set<Key>();
  const known = new Set<Key>();
  for (const id of ids) {
    const oldRow = before.get(id);
    const newRow = after.get(id);
    for (const index of indexes) {
      const oldValues = new Set(oldRow ? index.values(oldRow) : []);
      const newValues = new Set(newRow ? index.values(newRow) : []);
      for (const value of new Set([...oldValues, ...newValues])) {
        const key = indexKey(index.name, value);
        if (oldValues.has(value)) known.add(key);
        if (
          !index.project ||
          !oldRow ||
          !newRow ||
          !oldValues.has(value) ||
          !newValues.has(value) ||
          index.project(oldRow, value) !== index.project(newRow, value)
        )
          changed.add(key);
      }
    }
  }
  for (const key of previous)
    if (!known.has(key) || ids.some((id) => !before.has(id))) changed.add(key);
  return [...changed];
}

/** Joined-predicate memberships of the changed rows, read from the committed graph. */
export async function relatedMemberships(
  db: Database,
  registry: KernelRegistry,
  changes: readonly IndexChange[],
): Promise<Map<ReadIndex, readonly IndexMembership[]>> {
  const result = new Map<ReadIndex, readonly IndexMembership[]>();
  if (!changes.length) return result;
  const indexes = new Map(
    [...registry.indexes.values()]
      .flat()
      .filter((index) => index.related)
      .map((index) => [index.name, index]),
  );
  for (const index of indexes.values()) {
    if (
      !changes.some((change) =>
        index.related!.tables.some(
          (table) => getTableName(table) === change.table,
        ),
      )
    )
      continue;
    result.set(index, await index.related!.load(db, changes));
  }
  return result;
}

/** Membership keys; `matching` keeps only rows inside the predicate. */
export const membershipKeys = (
  memberships: ReadonlyMap<ReadIndex, readonly IndexMembership[]>,
  matching: boolean,
): Key[] =>
  [...memberships].flatMap(([index, rows]) =>
    rows.flatMap((row) =>
      !matching || row.matches
        ? row.values.map((value) => indexKey(index.name, value))
        : [],
    ),
  );
