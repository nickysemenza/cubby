/**
 * Declared index keys of written rows (ADR 0029 section 5). Predicate reads
 * record index membership keys, including empty reads. Creates and removals
 * raise the affected memberships. Updates to a projected index raise a key
 * only when the membership or projected value changes. Joined predicates
 * use memberships from the committed graph before and after the write.
 *
 * A reconciler publication and a repoint hold both rows. An authored writer
 * reports its rows' before images with the write: an index membership is
 * derived from row values, so nothing about it is stored.
 */
import { getTableName } from "drizzle-orm";

import type { Database } from "~/server/db/database";

import type {
  ColumnValues,
  IndexChange,
  IndexMembership,
  Key,
  ReadIndex,
} from "./define";
import { indexKey } from "./keys";
import type { KernelRegistry } from "./registry";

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

/**
 * The index keys an authored write moved: every membership of a row created
 * or removed, and each membership or projection that differs between a row's
 * before image and its current value. A row reported without a before image
 * raises every membership it holds now.
 */
export function rowIndexChanges(
  registry: KernelRegistry,
  table: string,
  ids: readonly string[],
  rows: readonly ColumnValues[],
  beforeRows: readonly ColumnValues[] = [],
): Key[] {
  const indexes = plainIndexes(registry, table);
  if (!ids.length || !indexes.length) return [];
  const before = new Map(beforeRows.map((row) => [String(row.id), row]));
  const after = new Map(rows.map((row) => [String(row.id), row]));
  const changed = new Set<Key>();
  for (const id of ids) {
    const oldRow = before.get(id);
    const newRow = after.get(id);
    for (const index of indexes) {
      const oldValues = new Set(oldRow ? index.values(oldRow) : []);
      const newValues = new Set(newRow ? index.values(newRow) : []);
      for (const value of new Set([...oldValues, ...newValues]))
        if (
          !index.project ||
          !oldRow ||
          !newRow ||
          !oldValues.has(value) ||
          !newValues.has(value) ||
          index.project(oldRow, value) !== index.project(newRow, value)
        )
          changed.add(indexKey(index.name, value));
    }
  }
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
