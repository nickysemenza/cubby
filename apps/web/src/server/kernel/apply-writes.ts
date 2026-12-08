import type { KernelGap } from "@cubby/schemas/kernel/stage";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";

import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db/database";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import { isEntityShortcodeCollision } from "~/server/entity-kernel/repo/entity-identity-writer";
import { findPgError } from "~/server/errors/db-errors";

import { physicalValues } from "./bulk-write";
import { rawError, type ClaimedScope } from "./claim";
import type { Computed } from "./compute";
import type { IndexChange, Key, Outcome, ScopeRef } from "./define";
import { difference, type Difference } from "./diff";
import { enterWriteTransaction, HouseholdWriteBusyError } from "./gate";
import { canonicalJson, scopeId } from "./keys";
import { releasesBaseline, type PublicationIntent } from "./publication-intent";
import { idColumn, KernelContractError } from "./reads";

export type ApplyQuery = Pick<
  RepositoryQueryClient,
  "execute" | "insert" | "select" | "update" | "delete"
>;

/** An input moved after the load: write nothing, keep the scope dirty. */
export class KernelConflict extends Error {
  override name = "KernelConflict";
}

/**
 * A guarded write the guard refused: the transaction rolls back like a lost
 * race, so the claim is released and nothing it wrote survives.
 */
export class KernelRefusal extends KernelConflict {
  override name = "KernelRefusal";
}

/**
 * Runs inside the publication transaction before a plan's writes; the check
 * it returns runs after them and throws {@link KernelRefusal} to roll back.
 */
export type ApplyGuard = (
  tx: Database,
  computed: Computed,
  diff: Difference,
) => Promise<() => Promise<void>>;

export type ApplyOptions = {
  /** Why these scopes publish; every policy branch below asks it by name. */
  intent: PublicationIntent;
  guard?: ApplyGuard;
};

/** Baseline-hidden computations of held scopes, by scope id. */
export type Proposals = ReadonlyMap<string, Computed>;

export type Plan = {
  computed: Computed;
  claim: ClaimedScope;
  diff: Difference;
  match?: import("./define").KeyedMatch;
  heldBaseline: boolean;
  /** The publication settles the scope's Drift proposal. */
  clearDrift: boolean;
  gaps: KernelGap[];
};

export type PendingPublication = {
  computed: Computed;
  claim: ClaimedScope;
  /** Latest seq attributable to committed sibling pages, for the fence only. */
  fenceSeq?: number;
};

/** The scope's difference under the intent's baseline policy. */
export const differenceFor = (item: Computed, options: ApplyOptions) =>
  difference(item, { releaseBaseline: releasesBaseline(options.intent) });

export const emptyDifference = (): Difference => ({
  inserts: [],
  updates: [],
  removals: [],
  rejections: [],
  bindingsAdd: [],
  bindingsRemove: [],
  merges: [],
});

export const outcome = (
  scope: ScopeRef,
  status: Outcome["status"],
  gaps: readonly KernelGap[] = [],
  error?: UnparsedError,
): Outcome => ({
  scope,
  status,
  gaps,
  ...(error !== undefined && { error: rawError(error), cause: error }),
});

/** A conflict keeps its cause for an approval to classify; its diagnostics stay unset. */
export const conflictOutcome = (scope: ScopeRef, cause: unknown): Outcome => ({
  scope,
  status: "conflict",
  gaps: [],
  cause,
});

/** Busy-gate errors raised by {@link admitApply}, and no other busy error. */
const admissionRefusals = new WeakSet<object>();
export const gateBusyAtAdmission = (error: unknown) =>
  error instanceof Object && admissionRefusals.has(error);

/**
 * A lost race against another writer. A busy gate is not one: no input moved,
 * so it counts against no scope even though it wraps a lock timeout.
 */
export const isConflict = (error: UnparsedError) =>
  !gateBusyAtAdmission(error) &&
  (error instanceof KernelConflict ||
    isEntityShortcodeCollision(error, "Entity") ||
    ["40001", "40P01", "55P03"].includes(findPgError(error)?.code ?? ""));

/**
 * Why a publication returned `conflict`: a guard's refusal, a retryable
 * database conflict the caller's serialization recovery must see, the write
 * gate, or fenced inputs that moved.
 */
export function publicationConflict(
  cause: unknown,
): "refused" | "retry" | "busy" | "moved" {
  if (cause instanceof KernelRefusal) return "refused";
  if (gateBusyAtAdmission(cause)) return "busy";
  if (["40001", "40P01", "55P03"].includes(findPgError(cause)?.code ?? ""))
    return "retry";
  return "moved";
}

/**
 * Admit an apply transaction. A lock timeout in admission is the gate held by
 * another apply, so it surfaces as the busy-gate error rather than a conflict.
 * Only this error is treated as busy: a timeout after admission lost a race.
 */
export async function admitApply(
  q: ApplyQuery,
  options: Parameters<typeof enterWriteTransaction>[1],
) {
  try {
    await enterWriteTransaction(q, options);
  } catch (error) {
    // A nonblocking admission reports the busy gate itself; a blocking one
    // times out waiting for it.
    if (error instanceof HouseholdWriteBusyError) {
      admissionRefusals.add(error);
      throw error;
    }
    if (findPgError(error)?.code === "55P03") {
      const busy = new HouseholdWriteBusyError(error);
      admissionRefusals.add(busy);
      throw busy;
    }
    throw error;
  }
}

/** The tables of the new rows `entry` references by id, among `pending`. */
function newReferences(
  entry: Difference["inserts"][number],
  pending: ReadonlyMap<string, unknown>,
): string[] {
  const columns = getTableColumns(entry.target.table);
  return getTableConfig(entry.target.table).foreignKeys.flatMap((fk) => {
    const reference = fk.reference();
    const foreign = getTableName(reference.foreignTable);
    return reference.columns.flatMap((column, index) => {
      if (reference.foreignColumns[index]?.name !== "id") return [];
      const property = Object.keys(columns).find(
        (key) => columns[key]!.name === column.name,
      );
      return property &&
        pending.has(`${foreign}:${String(entry.values[property])}`)
        ? [foreign]
        : [];
    });
  });
}

/**
 * Foreign keys order the inserts: one statement per table in table order, and
 * dependency waves within a table that links to its own new rows. Row waves
 * order everything when the new rows' tables reference each other in a cycle.
 */
export function orderedInserts(
  inserts: Difference["inserts"],
): Difference["inserts"][] {
  const all = new Map(
    inserts.map((entry) => [`${entry.target.name}:${entry.id}`, entry]),
  );
  const tables = new Map<string, Difference["inserts"]>();
  const after = new Map<string, Set<string>>();
  for (const entry of inserts) {
    const rows = tables.get(entry.target.name) ?? [];
    rows.push(entry);
    tables.set(entry.target.name, rows);
    const needs = after.get(entry.target.name) ?? new Set<string>();
    for (const table of newReferences(entry, all))
      if (table !== entry.target.name) needs.add(table);
    after.set(entry.target.name, needs);
  }
  const groups: Difference["inserts"][] = [];
  const done = new Set<string>();
  while (done.size < tables.size) {
    const ready = [...tables.keys()].filter(
      (table) =>
        !done.has(table) && [...after.get(table)!].every((d) => done.has(d)),
    );
    if (!ready.length) return insertWaves(inserts);
    for (const table of ready) {
      done.add(table);
      groups.push(...insertWaves(tables.get(table)!));
    }
  }
  return groups;
}

/** Dependency waves preserve foreign keys, including links within one table. */
function insertWaves(inserts: Difference["inserts"]): Difference["inserts"][] {
  const pending = new Map(
    inserts.map((entry) => [`${entry.target.name}:${entry.id}`, entry]),
  );
  const groups: Difference["inserts"][] = [];
  while (pending.size) {
    const ready = [...pending.values()].filter(
      (entry) => !newReferences(entry, pending).length,
    );
    if (!ready.length)
      throw new KernelContractError(
        "New reconciled records contain a foreign-key cycle",
      );
    const byTable = new Map<string, Difference["inserts"]>();
    for (const entry of ready) {
      pending.delete(`${entry.target.name}:${entry.id}`);
      const rows = byTable.get(entry.target.name) ?? [];
      rows.push(entry);
      byTable.set(entry.target.name, rows);
    }
    groups.push(...byTable.values());
  }
  return groups;
}

/**
 * Set-based compare-and-set updates: one statement per table and column set,
 * each row updated only while its columns still hold the values the load saw.
 * A row that moved is a conflict.
 */
export function coalesceUpdates(updates: Difference["updates"]) {
  const tables = new Map<string, Map<string, Difference["updates"][number]>>();
  for (const entry of updates) {
    const rows = tables.get(entry.target.name) ?? new Map();
    const existing = rows.get(entry.id);
    if (existing) {
      const set = { ...existing.set, ...entry.set };
      for (const [column, value] of Object.entries(entry.set)) {
        if (
          !Object.hasOwn(existing.set, column) ||
          canonicalJson(existing.set[column]) === canonicalJson(value)
        )
          continue;
        const combined = entry.target.coalesceUpdate?.(column, [
          existing.set[column],
          value,
        ]);
        if (combined === undefined)
          throw new KernelContractError(
            `Conflicting declarations for ${entry.target.name}.${column}`,
          );
        set[column] = combined;
      }
      rows.set(entry.id, {
        ...entry,
        set,
        seen: { ...existing.seen, ...entry.seen },
      });
    } else rows.set(entry.id, entry);
    tables.set(entry.target.name, rows);
  }
  return [...tables.values()].flatMap((table) => [...table.values()]);
}

export async function updateRecords(
  q: ApplyQuery,
  updates: Difference["updates"],
): Promise<Map<string, unknown>> {
  const tables = new Map<string, Difference["updates"]>();
  const touchedAt = new Map<string, unknown>();
  for (const entry of updates) {
    const rows = tables.get(entry.target.name) ?? [];
    rows.push(entry);
    tables.set(entry.target.name, rows);
  }
  for (const group of tables.values()) {
    const target = group[0]!.target;
    const columns = getTableColumns(target.table);
    const props = [
      ...new Set(group.flatMap((entry) => Object.keys(entry.set))),
    ].sort();
    const rows = group.map((entry) => ({
      id: entry.id,
      nextValues: physicalValues(target.table, entry.set),
      seen: physicalValues(target.table, entry.seen),
    }));
    const sets = props.map((prop) => {
      const name = columns[prop]!.name;
      return sql`${sql.identifier(name)} = CASE WHEN incoming.value->'nextValues' ? ${name} THEN desired.${sql.identifier(name)} ELSE t.${sql.identifier(name)} END`;
    });
    const conditions = props.map((prop) => {
      const column = columns[prop]!;
      const name = column.name;
      // A loaded timestamp is a JS Date, which keeps milliseconds only; a
      // stored microsecond value must not read as a concurrent change.
      const [stored, loaded] = column.getSQLType().startsWith("timestamp")
        ? [
            sql`date_trunc('milliseconds', t.${sql.identifier(name)})`,
            sql`date_trunc('milliseconds', seen.${sql.identifier(name)})`,
          ]
        : [sql`t.${sql.identifier(name)}`, sql`seen.${sql.identifier(name)}`];
      return sql`(NOT (incoming.value->'seen' ? ${name}) OR ${stored} IS NOT DISTINCT FROM ${loaded})`;
    });
    const touched =
      columns.updatedAt && !props.includes("updatedAt")
        ? sql`, "updatedAt" = now()`
        : sql``;
    const returningUpdatedAt = columns.updatedAt
      ? columns.updatedAt.getSQLType().includes("with time zone")
        ? sql`, to_char(t.${sql.identifier(columns.updatedAt.name)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`
        : sql`, to_char(t.${sql.identifier(columns.updatedAt.name)}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`
      : sql``;
    const result = await q.execute<{ id: string; updatedAt?: string | null }>(
      sql`
      UPDATE ${target.table} t SET ${sql.join(sets, sql`, `)}${touched}
      FROM jsonb_array_elements(${canonicalJson(rows)}::jsonb) AS incoming(value)
      CROSS JOIN LATERAL jsonb_populate_record(NULL::${target.table}, incoming.value->'nextValues') AS desired
      CROSS JOIN LATERAL jsonb_populate_record(NULL::${target.table}, incoming.value->'seen') AS seen
      WHERE t.${sql.identifier(idColumn(target.table).name)} = (incoming.value->>'id')::uuid AND ${sql.join(conditions, sql` AND `)} RETURNING t.${sql.identifier(idColumn(target.table).name)} AS id${returningUpdatedAt}`,
    );
    if (result.rows.length !== group.length)
      throw new KernelConflict(
        `${target.name}: a record changed since the load`,
      );
    if (columns.updatedAt) {
      const asDate = group.some((entry) => entry.row.updatedAt instanceof Date);
      for (const row of result.rows) {
        if (row.updatedAt !== undefined && row.updatedAt !== null)
          touchedAt.set(
            `${target.name}:${row.id}`,
            asDate ? new Date(row.updatedAt) : row.updatedAt,
          );
      }
    }
  }
  return touchedAt;
}

export function indexChanges(
  computed: readonly Computed[],
  options: ApplyOptions,
): IndexChange[] {
  return computed.flatMap((item) =>
    !item.desired || item.error ? [] : changesOf(differenceFor(item, options)),
  );
}

export function changesOf(diff: Difference): IndexChange[] {
  return [
    ...diff.inserts.map((entry) => ({
      table: entry.target.name,
      id: entry.id,
      before: null,
      after: { ...entry.values, id: entry.id },
    })),
    ...diff.updates.map((entry) => ({
      table: entry.target.name,
      id: entry.id,
      before: { ...entry.row, ...entry.seen },
      after: entry.row,
    })),
    ...diff.removals.map((entry) => ({
      table: entry.target.name,
      id: entry.id,
      before: entry.row,
      after: null,
    })),
  ];
}

export function createBatchChangeTracker(
  plans: readonly Plan[],
  recordKeys: readonly {
    scopeKind: string;
    scopeKey: string;
    entity: string;
    entityId: string;
    minted: boolean;
  }[],
) {
  const changed = new Set<Key>();
  const keyChangers = new Map<Key, Set<string>>();
  const note = (key: Key, owners: Iterable<string>) => {
    changed.add(key);
    let set = keyChangers.get(key);
    if (!set) {
      set = new Set<string>();
      keyChangers.set(key, set);
    }
    for (const owner of owners) set.add(owner);
  };
  const addOwner = (
    map: Map<string, Set<string>>,
    slot: string,
    owner: string,
  ) => {
    let set = map.get(slot);
    if (!set) {
      set = new Set<string>();
      map.set(slot, set);
    }
    set.add(owner);
  };
  const insertOwners = new Map<string, Set<string>>();
  const updateOwners = new Map<string, Set<string>>();
  const removalOwners = new Map<string, Set<string>>();
  for (const plan of plans) {
    const owner = scopeId(plan.computed.scope);
    for (const entry of plan.diff.inserts)
      addOwner(insertOwners, `${entry.target.name}:${entry.id}`, owner);
    for (const entry of plan.diff.updates)
      addOwner(updateOwners, `${entry.target.name}:${entry.id}`, owner);
    for (const entry of plan.diff.removals)
      addOwner(removalOwners, `${entry.target.name}:${entry.id}`, owner);
  }
  for (const row of recordKeys) {
    if (!row.minted)
      note(`record:${row.entity}:${row.entityId}`, [
        scopeId({ kind: row.scopeKind, key: row.scopeKey }),
      ]);
  }
  const invalidatedBySibling = (id: string, keys: readonly Key[]) =>
    keys.some((key) => {
      if (!key.startsWith("binding:")) return false;
      const changers = keyChangers.get(key);
      return (
        changers !== undefined && [...changers].some((owner) => owner !== id)
      );
    });
  return {
    changed,
    note,
    insertOwners,
    updateOwners,
    removalOwners,
    invalidatedBySibling,
    staleSiblings(
      metadata: readonly { kind: string; key: string; keys: readonly Key[] }[],
    ) {
      return plans
        .filter((plan, index) =>
          invalidatedBySibling(
            scopeId(plan.computed.scope),
            metadata[index]!.keys,
          ),
        )
        .map((plan) => plan.computed.scope);
    },
  };
}

export function batchScopeMetadata(plans: readonly Plan[]) {
  return plans.map((plan) => ({
    kind: plan.computed.scope.kind,
    key: plan.computed.scope.key,
    seq: plan.claim.seq,
    token: plan.claim.token,
    keys: [...plan.computed.keys.keys()],
    clearDrift: plan.clearDrift,
  }));
}
