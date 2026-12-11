/**
 * Which writes the `derived_capture` trigger records, derived from the stored
 * derived declarations so a new input cannot go unwatched: the trigger DDL,
 * the commit-time drain wake and the drain all read this one map.
 */
import {
  entityStoredDerivedDeclarations,
  type StoredInput,
} from "~/server/db/derived-declarations";

export type DerivedCaptureTable = {
  /** Columns whose change a reader declares; null means every column. */
  readonly watched: readonly string[] | null;
  /** Columns every all-column reader excludes. */
  readonly ignored: readonly string[];
  /** Non-`id` match columns whose pre-write values reach a moved row's old target. */
  readonly previous: readonly string[];
};

/** The single source → target column pair an input matches on. */
const singleMatch = (input: StoredInput) => {
  const entries = Object.entries(input.match);
  return entries.length === 1 ? entries[0]! : null;
};

let cached: ReadonlyMap<string, DerivedCaptureTable> | undefined;

/** Every captured input table, sorted by name. */
export function derivedCaptureTables(): ReadonlyMap<
  string,
  DerivedCaptureTable
> {
  if (cached) return cached;
  const byTable = new Map<string, StoredInput[]>();
  for (const declaration of entityStoredDerivedDeclarations())
    for (const input of declaration.inputs)
      if (input.capture !== false)
        byTable.set(input.table, [...(byTable.get(input.table) ?? []), input]);
  const tables = new Map<string, DerivedCaptureTable>();
  for (const table of [...byTable.keys()].sort()) {
    const inputs = byTable.get(table)!;
    const open = inputs.filter((input) => !input.columns);
    const named = new Set(inputs.flatMap((input) => input.columns ?? []));
    const ignored = open.length
      ? [
          ...open
            .map((input) => new Set(input.except ?? []))
            .reduce(
              (all, next) => new Set([...all].filter((c) => next.has(c))),
            ),
        ]
          .filter((column) => !named.has(column))
          .sort()
      : [];
    const previous = new Set<string>();
    for (const input of inputs) {
      const match = singleMatch(input);
      if (match && match[0] !== "id" && !input.json && !input.targetWhere)
        previous.add(match[0]);
    }
    tables.set(table, {
      watched: open.length ? null : [...named].sort(),
      ignored,
      previous: [...previous].sort(),
    });
  }
  cached = tables;
  return tables;
}
