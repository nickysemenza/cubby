/**
 * Which writes the `derived_capture` trigger records, derived from the stored
 * derived declarations so a new input cannot go unwatched: the trigger DDL,
 * the commit-time drain wake and the drain all read this one map.
 */
import {
  entityStoredDerivedDeclarations,
  type StoredInput,
} from "~/server/db/derived-declarations";

/** A membership has no id. Coalesce changes by observation, retaining
 * every affected import even after the membership has disappeared. */
export const membershipKey = (table: string) =>
  table === "TransactionImportRecord" ? "statementRowId" : undefined;

/**
 * High-churn telemetry, heartbeat, and operational columns on open-captured
 * tables that no derived projection or data-quality evaluator reads. Filtered
 * against every explicitly named `readColumns` and match column below so any
 * future declaration that begins reading one automatically re-enables capture.
 */
const NON_SEMANTIC_DERIVED_CAPTURE_COLUMNS: Readonly<
  Record<string, readonly string[]>
> = {
  DeviceInstall: [
    "appleIntelligenceAvailable",
    "automaticWork",
    "backgroundAlerts",
    "bundle",
    "lastSeenAt",
    "osVersion",
    "pushLastError",
    "pushRegistration",
    "remotePaused",
    "updatedAt",
  ],
  Email: [
    "executionPolicy",
    "funnelPreviewState",
    "historyId",
    "labelIds",
    "latestOutcomeDetail",
    "projectionComputedAt",
    "searchExpiresAt",
    "searchOrigin",
    "updatedAt",
  ],
  Run: [
    "auditedAt",
    "coordinatorStartedAt",
    "dispatchError",
    "dispatchEventId",
    "heartbeatAt",
    "imported",
    "liveProgress",
    "ordersSeen",
    "progress",
    "progressEventIds",
    "progressHistory",
    "skipped",
    "updated",
    "updatedAt",
  ],
};

export function nonSemanticDerivedCaptureColumns(
  table: string,
): readonly string[] {
  return NON_SEMANTIC_DERIVED_CAPTURE_COLUMNS[table] ?? [];
}

export type DerivedCaptureTable = {
  /** Columns whose change a reader declares; null means every column. */
  readonly watched: readonly string[] | null;
  /** Columns every all-column reader excludes. */
  readonly ignored: readonly string[];
  /**
   * Match values, as {@link previousKey}s, whose pre-write values reach a
   * moved or deleted row's old target.
   */
  readonly previous: readonly string[];
  /** Set when a bulk update can name its rows; see {@link stableOwnerKinds}. */
  readonly ownerKinds?: readonly string[];
};

/**
 * Where an input's match values sit in a row's JSON, as a jsonpath after
 * `$.`: the column, or the declared key inside it. The capture trigger
 * records the pre-write values under this key.
 */
export const previousKey = (input: StoredInput, column: string) =>
  input.json
    ? "elements" in input.json
      ? `${column}[*]`
      : [
          column,
          ...(input.json.array ?? []).map((key, index, keys) =>
            index === keys.length - 1 ? `${key}[*]` : key,
          ),
          input.json.key,
        ].join(".")
    : column;

/** The single source → target column pair an input matches on. */
const singleMatch = (input: StoredInput) => {
  const entries = Object.entries(input.match);
  return entries.length === 1 ? entries[0]! : null;
};

/**
 * The columns a narrow input reads: its declared columns plus the columns
 * that decide which rows it reads (match and `where`), so repointing a row
 * counts as a change. Null for an input that reads every column.
 */
export const readColumns = (input: StoredInput): readonly string[] | null =>
  input.columns
    ? [
        ...new Set([
          ...input.columns,
          ...Object.keys(input.match),
          ...Object.keys(input.where ?? {}),
        ]),
      ].filter((column) => column !== "id")
    : null;

/**
 * The owner kinds of a table whose every reader matches only its `entityId` to
 * a record of one declared `entityKind`. An update that keeps both then
 * reaches exactly the owners its rows name now, so the trigger may record a
 * bulk update by row. Only `DataException` opts in: a bulk edit of its reasons
 * used to recheck every record of every kind.
 */
const stableOwnerKinds = (
  table: string,
  inputs: readonly StoredInput[],
): readonly string[] | undefined => {
  if (table !== "DataException") return undefined;
  const kinds = new Set<string>();
  for (const {
    match,
    where,
    json,
    path,
    paths,
    peers,
    targetWhere,
  } of inputs) {
    if (json || path || paths || peers || targetWhere) return undefined;
    if (Object.keys(match).length !== 1 || match.entityId !== "id")
      return undefined;
    if (!where?.entityKind || Object.keys(where).length !== 1) return undefined;
    kinds.add(where.entityKind);
  }
  return [...kinds].sort();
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
    const named = new Set(inputs.flatMap((input) => readColumns(input) ?? []));
    const previous = new Set<string>();
    const matchedColumns = new Set<string>();
    for (const input of inputs) {
      const match = singleMatch(input);
      if (match && (match[0] !== "id" || input.json) && !input.targetWhere) {
        previous.add(previousKey(input, match[0]));
        matchedColumns.add(match[0]);
      }
      for (const col of Object.keys(input.where ?? {})) {
        matchedColumns.add(col);
      }
      for (const col of input.previous ?? []) {
        previous.add(col);
        matchedColumns.add(col);
      }
    }
    const ignored = open.length
      ? [
          ...new Set([
            ...open
              .map((input) => new Set(input.except ?? []))
              .reduce((all, next) => {
                // Each set above is fresh, so narrowing the first in place is safe.
                for (const column of all)
                  if (!next.has(column)) all.delete(column);
                return all;
              }),
            ...nonSemanticDerivedCaptureColumns(table),
          ]),
        ]
          .filter((column) => !named.has(column) && !matchedColumns.has(column))
          .sort()
      : [];
    // An unwatched column never reaches the trigger's changed list, so it
    // could move an owner unseen.
    const ownerKinds =
      open.length && !ignored.length
        ? stableOwnerKinds(table, inputs)
        : undefined;
    tables.set(table, {
      watched: open.length ? null : [...named].sort(),
      ignored,
      previous: [...previous].sort(),
      ...(ownerKinds ? { ownerKinds } : {}),
    });
  }
  cached = tables;
  return tables;
}
