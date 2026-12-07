/**
 * Evidence rows by key (ADR 0029, "Invalidation and publication"). An
 * evidence kind's `keys(row)` names what each row is read by. `Reads.facts`
 * finds the rows of requested keys directly in the evidence table: through
 * the kind's declared `lookup` predicates over indexed columns or, for a
 * table whose key-to-row mapping is state rather than a function of the row
 * (an order observation re-keyed by a Vendor merge), through its stored
 * GIN-indexed `factKeys` column.
 */
import {
  arrayOverlaps,
  getTableColumns,
  getTableName,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { textArrayParam } from "~/server/db/helpers/array-param";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";

import type { ColumnValues, EvidenceKind, EvidenceLookup, Key } from "./define";
import { rowKey } from "./keys";

type Q = Pick<RepositoryQueryClient, "execute" | "update">;

/** The stored `factKeys` column of an evidence table, when it keeps one. */
export function storedFactKeys(evidence: EvidenceKind): PgColumn | undefined {
  const column = getTableColumns(evidence.table).factKeys;
  return column?.getSQLType() === "text" && column.dimensions === 1
    ? column
    : undefined;
}

/** The keys a row is read by: its stored keys, or the kind's own spelling. */
export function rowFactKeys(evidence: EvidenceKind, row: ColumnValues): Key[] {
  if (storedFactKeys(evidence)) {
    const stored = row.factKeys;
    return Array.isArray(stored) ? stored.map(String) : [];
  }
  // SAFETY: rows come from `select().from(evidence.table)`.
  return evidence.keys(row as never);
}

/** The predicate selecting every row read by one of `keys`. */
export function factLookupWhere(
  evidence: EvidenceKind,
  keys: readonly Key[],
): SQL {
  const stored = storedFactKeys(evidence);
  if (stored) return arrayOverlaps(stored, textArrayParam(keys));
  const id = getTableColumns(evidence.table).id!;
  // Every row is read by its own row key.
  const lookup: EvidenceLookup = {
    [rowKey(getTableName(evidence.table), "")]: (values) =>
      sql`${id} = ANY(CAST(${textArrayParam(values)} AS ${sql.raw(id.getSQLType())}[]))`,
    ...evidence.lookup,
  };
  const prefixes = Object.keys(lookup).sort((a, b) => b.length - a.length);
  const byPrefix = new Map<string, string[]>();
  for (const key of keys) {
    const prefix = prefixes.find((candidate) => key.startsWith(candidate));
    if (prefix === undefined)
      throw new Error(
        `Evidence ${evidence.kind} declares no lookup for key ${key}`,
      );
    byPrefix.set(prefix, [
      ...(byPrefix.get(prefix) ?? []),
      key.slice(prefix.length),
    ]);
  }
  const predicates = [...byPrefix].map(([prefix, values]) =>
    lookup[prefix]!(values),
  );
  return predicates.length === 1
    ? predicates[0]!
    : sql`(${sql.join(
        predicates.map((predicate) => sql`(${predicate})`),
        sql` OR `,
      )})`;
}

/**
 * Store the keys of rows appended or rewritten in this transaction, and
 * return the keys they were read by before. Kinds without a stored column
 * read the keys from the rows themselves: the `before` image when the writer
 * reported one, otherwise the current row (an immutable observation's keys
 * never change).
 */
export async function storeFactKeys(
  q: Q,
  evidence: EvidenceKind,
  rows: readonly ColumnValues[],
  before: ReadonlyMap<string, ColumnValues> = new Map(),
): Promise<{ previous: Key[]; next: Key[] }> {
  const next = rows.flatMap((row) =>
    // SAFETY: rows come from `select().from(evidence.table)`.
    evidence.keys(row as never),
  );
  const stored = storedFactKeys(evidence);
  if (!stored) {
    const previous = rows.flatMap((row) => {
      const prior = before.get(String(row.id));
      // SAFETY: `before` holds rows selected from the same evidence table.
      return prior ? evidence.keys(prior as never) : [];
    });
    return { previous, next };
  }
  const previous = rows.flatMap((row) =>
    Array.isArray(row.factKeys) ? row.factKeys.map(String) : [],
  );
  const changed = rows.filter((row) => {
    // SAFETY: rows come from `select().from(evidence.table)`.
    const keys = [...new Set(evidence.keys(row as never))].sort();
    const current = Array.isArray(row.factKeys)
      ? [...new Set(row.factKeys.map(String))].sort()
      : [];
    return keys.join("\u0000") !== current.join("\u0000");
  });
  if (changed.length) {
    const id = getTableColumns(evidence.table).id!;
    await q.execute(sql`
      UPDATE ${evidence.table} SET ${sql.identifier(stored.name)} = next.keys
      FROM jsonb_to_recordset(${JSON.stringify(
        changed.map((row) => ({
          id: String(row.id),
          // SAFETY: rows come from `select().from(evidence.table)`.
          keys: [...new Set(evidence.keys(row as never))].sort(),
        })),
      )}::jsonb) AS next(id uuid, keys text[])
      WHERE ${id} = next.id`);
  }
  return { previous, next };
}
