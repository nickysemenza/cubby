/**
 * The keys a reported change raises without reading a row (ADR 0029 section
 * 4). A writer states what changed; this module spells the keys from the
 * registry's declarations, so no writer names a key. Evidence and read-index
 * keys of written rows need the rows themselves; the kernel adds them.
 */
import { getTableName } from "drizzle-orm";

import type { KernelChange, Key } from "./define";
import { identityKeys } from "./identity-keys";
import { columnKey, indexKey, rowKey, tableKey } from "./keys";
import type { KernelRegistry } from "./registry";

export type RowChange = Extract<KernelChange, { table: unknown }>;

/** The table name a row change reports. */
export const changedTable = (change: RowChange): string =>
  typeof change.table === "string" ? change.table : getTableName(change.table);

/**
 * A row change's direct keys: its table, columns and rows when a reconciler
 * reads one of the columns, and its rows alone when a reconciler's `discover`
 * reads the table's row keys.
 */
export function rowChangeKeys(
  registry: KernelRegistry,
  change: RowChange,
): Key[] {
  const name = changedTable(change);
  const read = registry
    .readers(name)
    .some((reader) =>
      reader.columns.some((column) => change.columns.includes(column)),
    );
  const isEvidence = [...registry.evidence.values()].some(
    (evidence) => getTableName(evidence.table) === name,
  );
  const rows =
    read || isEvidence || registry.discoveryTables.has(name)
      ? change.ids.map((id) => rowKey(name, id))
      : [];
  return read
    ? [
        tableKey(name),
        ...change.columns.map((column) => columnKey(name, column)),
        ...rows,
      ]
    : rows;
}

/** The keys and dirty reason of an identity or reaffirmed-index change. */
export function factChangeKeys(
  registry: KernelRegistry,
  change: Exclude<KernelChange, RowChange>,
): { keys: Key[]; reason: string } {
  if ("identities" in change)
    return {
      keys: identityKeys(registry, change.identities),
      reason: "identity",
    };
  return {
    keys: change.values.map((value) => indexKey(change.index.name, value)),
    reason: change.reason,
  };
}
