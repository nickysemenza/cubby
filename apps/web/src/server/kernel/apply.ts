import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import {
  bindingBasis,
  type KernelAuditProvenance,
} from "@cubby/schemas/kernel/machinery";
/**
 * Apply (ADR 0029 section 6). Loading and computing happen before the
 * transaction opens; the apply transaction takes the household write gate in
 * its first statement, then reads each read key's `KeyRev`, locks the scope's
 * `ScopeDirty` row, and writes nothing for a scope whose `rev` or `seq`
 * moved since its load. A conflict spends no attempt; after three in a row
 * the scope runs locked: load, compute and apply in one bounded transaction.
 */
import {
  HELD_BASELINE_INPUT,
  resolveStage,
  nextActor,
  kernelStage,
} from "@cubby/schemas/kernel/stage";
import type { KernelGap, KernelGapAction } from "@cubby/schemas/kernel/stage";
import {
  runPurpose,
  runTrigger,
  type SweepFamily,
} from "@cubby/schemas/run-fields";
import { getTableColumns, getTableName, sql, type SQL } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db/database";
import { withDatabaseOperationPhase } from "~/server/db/db-observability";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  orderedTextArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  evidenceBinding,
  recordKey,
  scopeState,
} from "~/server/db/kernel-schema";
import {
  repositoryParentDatabase,
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import { isShortcodeEntity } from "~/server/entity-kernel/repo/entity-identity";
import { isEntityShortcodeCollision } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  findPgError,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import { recordChange } from "~/server/generic/changes/repo/change";
import { classifyWorkFailure } from "~/server/kernel/failure";
import { int8, decodeRows } from "~/server/kernel/sql-scalars";
import { isoText } from "~/server/kernel/sql-time";
import { WorkTargetError } from "~/server/kernel/work-errors";
import {
  syncWorkItemsForScopes,
  workItemConsumers,
  type WorkItemConsumer,
} from "~/server/kernel/work-item-projection";
import { call, leased, runEffect } from "~/server/lib/effect-runtime";
import { withTrace } from "~/server/observability/tracing";

import {
  askGapState,
  askIsStuck,
  askBlockedGap,
  askSettled,
  type AskCondition,
} from "./ask-gap";
import { auditApply } from "./audit";
import { insertRows, insertRowsStatement, physicalValues } from "./bulk-write";
import {
  ClaimLapsedError,
  LOCKED_RUN_AFTER_CONFLICTS,
  MAX_SCOPE_ATTEMPTS,
  rawError,
  renewScopeClaims,
  settleFailure,
  settleTransientScopes,
  type ClaimedScope,
} from "./claim";
import {
  computeBatch,
  recordEntity,
  usedInputs,
  type Computed,
} from "./compute";
import { noteKernelRoundActivity, withScopeWorkClass } from "./context";
import type {
  ColumnRef,
  ColumnValues,
  Key,
  IndexChange,
  Outcome,
  Reconciler,
  ScopeRef,
} from "./define";
import {
  addedOwnership,
  difference,
  isEmptyDifference,
  type Difference,
} from "./diff";
import { markDirty, readGatedKeyRevs } from "./dirty";
import { driftGaps, proposalOf, recordDrifts, currentDriftPlan } from "./drift";
import {
  driftPlan,
  driftRuling,
  noChangeDrift,
  fillsEmpty,
  newAttachments,
  needsAttachmentApproval,
  protectsHistory,
  type DriftPlan,
} from "./drift-ruling";
import {
  enterWriteTransaction,
  HOUSEHOLD_GATE_RETRY_MS,
  HouseholdWriteBusyError,
  type WriteMode,
} from "./gate";
import { DRIFT_GAP_INPUTS, gapClass, isDriftGap } from "./held-gap";
import { mergeRecords, removeRecords, reviveRetiredRecords } from "./identity";
import { identityKeys } from "./identity-keys";
import {
  changedRowIndexKeys,
  membershipKeys,
  relatedMemberships,
  rowIndexKeys,
  storeIndexFacts,
} from "./index-keys";
import {
  canonicalJson,
  decisionKey,
  columnKey,
  bindingEventKey,
  bindingFactKey,
  ownerKey,
  recordOwnerKeys,
  scopeId,
  scopeDecisionKey,
  scopeOwnerKey,
  recordSubject,
  rowKey,
  tableKey,
} from "./keys";
import {
  KernelContractError,
  LockedReadChangedError,
  idColumn,
  identityProperty,
  rowIdentity,
} from "./reads";
import type { KernelRegistry } from "./registry";
import {
  scopeDependencyChanges,
  scopeDependencyPages,
  publishedScopeDependencyKeys,
} from "./scope-dependencies";
import { acceptanceBasis, hasAcceptedOutput } from "./scope-history";
import { ASK } from "./vocab";
import { wakeAfterCommit, wakeAtDeadline } from "./wake";

type Q = Pick<
  RepositoryQueryClient,
  "execute" | "insert" | "select" | "update" | "delete"
>;

/** An input moved after the load: write nothing, keep the scope dirty. */
class KernelConflict extends Error {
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
  /** Drift approval: the scope's baseline bindings give way to the derivation. */
  releaseBaseline: boolean;
  approval?: DriftPlan;
  /** Per-scope drift approvals for batched class approval, keyed by `scopeId(scope)`. */
  approvals?: ReadonlyMap<string, DriftPlan>;
  guard?: ApplyGuard;
  /** A selected record in a member Sweep uses current rules with review intact. */
  sweep?: boolean;
  /** The owning Pass has reached a member-authorized unfinished row. */
  followUp?: boolean;
};

const isApprovalApply = (options: ApplyOptions) =>
  Boolean(options.approval || options.approvals?.size);

const approvalPlanFor = (options: ApplyOptions, scope: ScopeRef) =>
  options.approvals?.get(scopeId(scope)) ?? options.approval;

/** Baseline-hidden computations of held scopes, by scope id. */
type Proposals = ReadonlyMap<string, Computed>;

/**
 * A lost race against another writer. A busy gate is not one: no input moved,
 * so it counts against no scope even though it wraps a lock timeout.
 */
const isConflict = (error: UnparsedError) =>
  !gateBusyAtAdmission(error) &&
  (error instanceof KernelConflict ||
    error instanceof LockedReadChangedError ||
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

/** Busy-gate errors raised by {@link admitApply}, and no other busy error. */
const admissionRefusals = new WeakSet<object>();
const gateBusyAtAdmission = (error: unknown) =>
  error instanceof Object && admissionRefusals.has(error);

/**
 * Admit an apply transaction. A lock timeout in admission is the gate held by
 * another apply, so it surfaces as the busy-gate error rather than a conflict.
 * Only this error is treated as busy: a timeout after admission lost a race.
 */
async function admitApply(
  q: Q,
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
function orderedInserts(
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
function coalesceUpdates(updates: Difference["updates"]) {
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

async function updateRecords(q: Q, updates: Difference["updates"]) {
  const tables = new Map<string, Difference["updates"]>();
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
    const result = await q.execute<{ id: string }>(sql`
      UPDATE ${target.table} t SET ${sql.join(sets, sql`, `)}${touched}
      FROM jsonb_array_elements(${canonicalJson(rows)}::jsonb) AS incoming(value)
      CROSS JOIN LATERAL jsonb_populate_record(NULL::${target.table}, incoming.value->'nextValues') AS desired
      CROSS JOIN LATERAL jsonb_populate_record(NULL::${target.table}, incoming.value->'seen') AS seen
      WHERE t.${sql.identifier(idColumn(target.table).name)} = (incoming.value->>'id')::uuid AND ${sql.join(conditions, sql` AND `)} RETURNING t.${sql.identifier(idColumn(target.table).name)} AS id`);
    if (result.rows.length !== group.length)
      throw new KernelConflict(
        `${target.name}: a record changed since the load`,
      );
  }
}

/** An explicit standing input can authorize only the field that cites it. */
function standingAuthority(computed: Computed, ref: string): boolean {
  return (
    computed.localKeys.has(ref) &&
    computed.reconciler.reads.some(
      (source) =>
        source.type === "table" &&
        source.indexes?.some(
          (index) => index.standing && ref.startsWith(`index:${index.name}:`),
        ),
    )
  );
}

/** A new record whose supplied values all carry current field authority. */
function citesDecisions(
  computed: Computed,
  insert: Difference["inserts"][number],
): boolean {
  const decisionIds = new Set(
    computed.decisions.map((decision) => decision.id),
  );
  const record = computed.desired!.records.find(
    (record) =>
      record.target.name === insert.target.name &&
      record.naturalKey === insert.naturalKey,
  );
  return (
    !!record &&
    Object.keys(record.values).every((field) => {
      const ref = record.provenance[field] ?? "";
      return decisionIds.has(ref) || standingAuthority(computed, ref);
    })
  );
}

function holdsBaseline(
  computed: Computed,
  proposed: Difference,
  options: ApplyOptions,
  drifted: ReadonlySet<string>,
): boolean {
  const desired = computed.desired!;
  const decisionIds = new Set(
    computed.decisions.map((decision) => decision.id),
  );
  const fieldAuthorized = (ref: string) =>
    decisionIds.has(ref) || standingAuthority(computed, ref);
  return (
    desired.disagreements.length > 0 ||
    // A stored proposal holds the scope, baseline or not, while anything it
    // could propose remains: records, bindings, ownership or non-fill asks.
    (!isApprovalApply(options) &&
      !options.releaseBaseline &&
      drifted.has(scopeId(computed.scope)) &&
      (!isEmptyDifference(proposed) ||
        newAttachments(computed).length > 0 ||
        computed.missing.some((missing) => !missing.fill))) ||
    (!isApprovalApply(options) &&
      !options.releaseBaseline &&
      protectsHistory(computed) &&
      (proposed.inserts.some(
        (insert) =>
          !insert.target.projection && !citesDecisions(computed, insert),
      ) ||
        proposed.removals.some(
          (removal) => !decisionIds.has(removal.decision ?? ""),
        ) ||
        proposed.merges.length > 0 ||
        proposed.rejections.length > 0 ||
        needsAttachmentApproval(computed) ||
        computed.missing.some((missing) => !missing.fill) ||
        proposed.updates.some((update) =>
          Object.keys(update.set).some((field) => {
            // An empty value a fillable column gains is a fill, not a rewrite.
            if (fillsEmpty(computed, update, field)) return false;
            const desiredRecord = desired.records.find(
              (record) =>
                record.target.name === update.target.name &&
                record.naturalKey === update.naturalKey,
            );
            const patch = desired.patches.find(
              (patch) =>
                patch.target.name === update.target.name &&
                patch.id === update.id &&
                Object.hasOwn(patch.values, field),
            );
            return (
              !update.target.projection &&
              !fieldAuthorized(
                desiredRecord?.provenance[field] ??
                  patch?.provenance[field] ??
                  "",
              )
            );
          }),
        ) ||
        proposed.bindingsRemove.some(
          (binding) =>
            binding.basis !== "baseline" &&
            !(
              binding.basis === "decision" &&
              proposed.bindingsAdd.some(
                (added) =>
                  added.basis === "decision" &&
                  added.fact.kind === binding.fact.kind &&
                  added.fact.id === binding.fact.id,
              )
            ),
        ) ||
        proposed.bindingsAdd.some(
          (binding) =>
            binding.basis !== "decision" &&
            !computed.storedBindings.some(
              (stored) =>
                stored.basis === "baseline" &&
                stored.fact.kind === binding.fact.kind &&
                stored.fact.id === binding.fact.id &&
                stored.eventKey === binding.eventKey,
            ),
        )))
  );
}

/**
 * A held scope still applies what current Decisions supply: field updates
 * citing them, new records whose values all cite them, removals they require,
 * and decision-basis bindings with the decision binding each replaces.
 */
function decisionUpdates(computed: Computed, proposed: Difference): Difference {
  const decisionIds = new Set(
    computed.decisions.map((decision) => decision.id),
  );
  const sources = [...computed.desired!.records, ...computed.desired!.patches];
  const byRecord = new Map<string, typeof sources>();
  for (const source of sources) {
    const key = `${source.target.name}\0${source.id}`;
    byRecord.set(key, [...(byRecord.get(key) ?? []), source]);
  }
  const result = emptyDifference();
  for (const update of proposed.updates) {
    const records = byRecord.get(`${update.target.name}\0${update.id}`) ?? [];
    // A patch has the same authority contract as a record: the current
    // Decision must cite this exact proposed field value, not another write.
    const fields = Object.keys(update.set).filter((field) =>
      records.some(
        (record) =>
          Object.hasOwn(record.values, field) &&
          canonicalJson(record.values[field]) ===
            canonicalJson(update.set[field]) &&
          (decisionIds.has(record.provenance[field] ?? "") ||
            standingAuthority(computed, record.provenance[field] ?? "")),
      ),
    );
    if (!fields.length) continue;
    const set = Object.fromEntries(
      fields.map((field) => [field, update.set[field]]),
    );
    result.updates.push({
      ...update,
      set,
      seen: Object.fromEntries(
        fields.map((field) => [field, update.seen[field]]),
      ),
      row: { ...update.row, ...update.seen, ...set },
    });
  }
  // A carried record never references a new record that stays held.
  let inserts = proposed.inserts.filter((insert) =>
    citesDecisions(computed, insert),
  );
  for (let size = -1; size !== inserts.length;) {
    size = inserts.length;
    const held = new Set(
      proposed.inserts
        .filter((insert) => !inserts.includes(insert))
        .map((insert) => insert.id),
    );
    inserts = inserts.filter(
      (insert) =>
        !Object.values(insert.values).some(
          (value) => typeof value === "string" && held.has(value),
        ),
    );
  }
  result.inserts = inserts;
  result.removals = proposed.removals.filter((removal) =>
    decisionIds.has(removal.decision ?? ""),
  );
  const fact = (entry: { fact: { kind: string; id: string } }) =>
    `${entry.fact.kind}:${entry.fact.id}`;
  result.bindingsAdd = proposed.bindingsAdd.filter(
    (binding) => binding.basis === "decision",
  );
  const replaced = new Set(result.bindingsAdd.map(fact));
  result.bindingsRemove = proposed.bindingsRemove.filter(
    (binding) => binding.basis === "decision" && replaced.has(fact(binding)),
  );
  return result;
}

/** What remains of a proposed difference once a held scope applies its decision changes. */
function withoutApplied(proposed: Difference, applied: Difference): Difference {
  const binding = (entry: Difference["bindingsRemove"][number]) =>
    `${entry.fact.kind}:${entry.fact.id}:${entry.basis}:${entry.eventKey}`;
  const added = new Set(applied.bindingsAdd.map(binding));
  const unbound = new Set(applied.bindingsRemove.map(binding));
  const inserted = new Set(
    applied.inserts.map((entry) => `${entry.target.name}:${entry.naturalKey}`),
  );
  const removed = new Set(
    applied.removals.map((entry) => `${entry.target.name}:${entry.id}`),
  );
  return {
    ...proposed,
    inserts: proposed.inserts.filter(
      (entry) => !inserted.has(`${entry.target.name}:${entry.naturalKey}`),
    ),
    updates: proposed.updates.flatMap((entry) => {
      const done = applied.updates.find(
        (update) =>
          update.target.name === entry.target.name && update.id === entry.id,
      );
      const columns = Object.keys(entry.set).filter(
        (column) =>
          !done ||
          !Object.hasOwn(done.set, column) ||
          canonicalJson(done.set[column]) !== canonicalJson(entry.set[column]),
      );
      if (!columns.length) return [];
      const pick = (values: ColumnValues) =>
        Object.fromEntries(columns.map((column) => [column, values[column]]));
      return [{ ...entry, set: pick(entry.set), seen: pick(entry.seen) }];
    }),
    bindingsAdd: proposed.bindingsAdd.filter(
      (entry) => !added.has(binding(entry)),
    ),
    removals: proposed.removals.filter(
      (entry) => !removed.has(`${entry.target.name}:${entry.id}`),
    ),
    bindingsRemove: proposed.bindingsRemove.filter(
      (entry) => !unbound.has(binding(entry)),
    ),
  };
}

// The held publication applies Decision-authorized writes first. The proposal
// covers the selected computation's remaining effects after those writes.
function heldDrift(
  visible: Computed,
  hidden: Computed | undefined,
  proposed: Difference,
  applied: Difference,
): DriftPlan {
  const selected = hidden?.desired
    ? driftPlan(visible, hidden)
    : {
        computed: visible,
        diff: proposed,
        releaseBaseline: false,
        ruling: visible.desired?.disagreements.length
          ? ("disagreement" as const)
          : ("hold" as const),
      };
  const diff = withoutApplied(selected.diff, applied);
  return {
    ...selected,
    diff,
    ruling: selected.releaseBaseline
      ? driftRuling(selected.computed, diff)
      : selected.ruling,
  };
}

type Plan = {
  computed: Computed;
  claim: ClaimedScope;
  diff: Difference;
  match?: import("./define").KeyedMatch;
  heldBaseline: boolean;
  /** The publication settles the scope's Drift proposal. */
  clearDrift: boolean;
  gaps: KernelGap[];
};

function hasAcceptedRecord({ computed, diff }: Plan) {
  return (
    computed.storedBindings.length > 0 ||
    diff.bindingsAdd.length > 0 ||
    computed.owned.some((record) => !record.target.projection) ||
    [...diff.inserts, ...diff.updates].some((entry) => !entry.target.projection)
  );
}

const emptyDifference = (): Difference => ({
  inserts: [],
  updates: [],
  removals: [],
  rejections: [],
  bindingsAdd: [],
  bindingsRemove: [],
  merges: [],
});

/** Output membership keys are known from the plan, before any dirty claim is locked. */
function plannedKeys(
  computed: readonly Computed[],
  options: ApplyOptions,
  registry: KernelRegistry,
): Key[] {
  const keys = new Set<Key>();
  const touch = (target: ColumnRef, row: ColumnValues) => {
    keys.add(tableKey(target.name));
    for (const column of [...target.columns, ...(target.createOnly ?? [])])
      keys.add(columnKey(target.name, column));
    keys.add(rowKey(target.name, String(row.id)));
    keys.add(`record:${recordEntity(target)}:${String(row.id)}`);
    for (const key of target.keys?.(row) ?? []) keys.add(key);
    for (const key of rowIndexKeys(registry, target.name, row)) keys.add(key);
  };
  for (const item of computed) {
    if (!item.desired || item.error) continue;
    for (const attachment of item.desired.attachments ?? [])
      keys.add(`record:${recordEntity(attachment.target)}:${attachment.id}`);
    const diff = difference(item, options);
    for (const entry of diff.inserts)
      touch(entry.target, { ...entry.values, id: entry.id });
    for (const entry of diff.updates) {
      touch(entry.target, entry.row);
      touch(entry.target, { ...entry.row, ...entry.seen });
    }
    for (const entry of diff.removals)
      touch(entry.target, entry.row ?? { id: entry.id });
    for (const entry of [...diff.bindingsAdd, ...diff.bindingsRemove]) {
      keys.add(bindingEventKey(entry.eventKey));
      keys.add(bindingFactKey(entry.fact));
    }
    for (const entry of diff.merges) {
      keys.add(tableKey(entry.target.name));
      for (const id of [entry.survivorId, entry.absorbedId]) {
        keys.add(rowKey(entry.target.name, id));
        keys.add(decisionKey(recordSubject(recordEntity(entry.target), id)));
      }
      for (const binding of item.storedBindings) {
        keys.add(bindingEventKey(binding.eventKey));
        keys.add(bindingFactKey(binding.fact));
      }
    }
  }
  return [...keys];
}

/** A merge can move bindings owned by other scopes; fence those keys before dirty claims too. */
async function mergeOutputKeys(
  q: Q,
  computed: readonly Computed[],
  options: ApplyOptions,
): Promise<Key[]> {
  const merges = computed.flatMap((item) =>
    item.desired && !item.error
      ? difference(item, options).merges.map((merge) => ({
          entity: recordEntity(merge.target),
          ids: [merge.survivorId, merge.absorbedId],
        }))
      : [],
  );
  if (!merges.length) return [];
  const result = await q.execute<{
    event: string;
    kind: string | null;
    id: string | null;
  }>(sql`
    SELECT DISTINCT k."scopeKey" AS event, b."factKind" AS kind, b."factId" AS id
    FROM jsonb_to_recordset(${JSON.stringify(merges)}::jsonb) AS m(entity text, ids jsonb)
    JOIN "RecordKey" k ON k.entity=m.entity AND k."entityId"::text IN (SELECT jsonb_array_elements_text(m.ids))
    LEFT JOIN "EvidenceBinding" b ON b."eventKey"=k."scopeKey"`);
  return result.rows.flatMap((row) => [
    bindingEventKey(row.event),
    ...(row.kind && row.id
      ? [bindingFactKey({ kind: row.kind, id: row.id })]
      : []),
  ]);
}

function indexChanges(
  computed: readonly Computed[],
  options: ApplyOptions,
): IndexChange[] {
  return computed.flatMap((item) =>
    !item.desired || item.error ? [] : changesOf(difference(item, options)),
  );
}

function changesOf(diff: Difference): IndexChange[] {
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
/**
 * Compare the decision a member can make, including its exact actions and
 * cause revision; a cause revision bump restarts the gap. The cause code and
 * roster name its producer, not the decision. A candidates gap is its roster,
 * whatever its wording.
 */
function gapContent({
  since: _since,
  askState: _askState,
  cause: _cause,
  roster,
  ...gap
}: KernelGap) {
  return canonicalJson(roster === "candidates" ? { ...gap, input: null } : gap);
}

/** Scalars decode here; stored gap and basis JSON pass through unwalked. */
const claimedRow = z.object({
  kind: z.string(),
  key: z.string(),
  seq: int8,
  live: z.boolean(),
  attempts: z.number().int(),
  drifted: z.boolean(),
  basis: z.custom<typeof scopeState.$inferSelect.reconciliationBasis>(
    () => true,
  ),
  gaps: z.custom<KernelGap[]>(() => true),
  gapSince: z.string().nullable(),
  links: z.array(z.string()),
});

async function claimedRows(
  q: Q,
  claimed: readonly ClaimedScope[],
  lock: boolean,
) {
  const result = await q.execute(sql`
    SELECT d."scopeKind" AS kind, d."scopeKey" AS key, d.seq, d.attempts,
      (d."claimToken" = wanted.token::uuid AND d."claimDeadline" > now()) AS live,
      EXISTS (
        SELECT 1 FROM "Drift" p
        WHERE p."scopeKind" = d."scopeKind" AND p."scopeKey" = d."scopeKey"
          AND jsonb_array_length(coalesce(p.difference->'disagreements', '[]'::jsonb)) = 0
      ) AS drifted,
      s."reconciliationBasis" AS basis,
      coalesce(s.gaps, '[]'::jsonb) AS gaps,
      ${isoText(sql`coalesce(s."inputsChangedAt", s."reconciledAt")`)} AS "gapSince",
      ARRAY(SELECT a."inputHash" FROM "AskScope" l JOIN "Ask" a ON a.id = l."askId"
        WHERE (l."scopeKind", l."scopeKey") = (d."scopeKind", d."scopeKey")) AS links
    FROM "ScopeDirty" d JOIN unnest(
      ${orderedTextArrayParam(claimed.map((item) => item.kind))},
      ${orderedTextArrayParam(claimed.map((item) => item.key))},
      ${orderedTextArrayParam(claimed.map((item) => item.token))}
    ) AS wanted(kind, key, token) ON d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key
    LEFT JOIN "ScopeState" s ON s."scopeKind" = d."scopeKind" AND s."scopeKey" = d."scopeKey"
    ORDER BY d."scopeKind", d."scopeKey" ${lock ? sql`FOR UPDATE OF d` : sql``}`);
  return new Map(
    decodeRows(result, claimedRow).map((row) => [scopeId(row), row]),
  );
}

type PendingPublication = {
  computed: Computed;
  claim: ClaimedScope;
  /** Latest seq attributable to committed sibling pages, for the fence only. */
  fenceSeq?: number;
};

const gateLaneFor = (reconciler: Pick<Reconciler, "scope" | "lane">) =>
  reconciler.scope === "emailState" ? ("mail" as const) : reconciler.lane;

/** Capture the changes attributable to one page while no other writer can raise its fences. */
async function siblingFences(
  q: Q,
  siblings: readonly PendingPublication[],
  lane?: Parameters<typeof readGatedKeyRevs>[2],
) {
  return {
    revisions: await readGatedKeyRevs(
      q,
      [
        ...new Set(
          siblings.flatMap(({ computed }) => [...computed.keys.keys()]),
        ),
      ],
      lane,
    ),
    claims: await claimedRows(
      q,
      siblings.map(({ claim }) => claim),
      false,
    ),
  };
}

type SiblingFences = Awaited<ReturnType<typeof siblingFences>>;

function advanceSiblingFences(
  siblings: readonly PendingPublication[],
  before: SiblingFences,
  after: SiblingFences,
) {
  for (const sibling of siblings) {
    const keys = new Map(sibling.computed.keys);
    for (const [key, seen] of keys) {
      const next = after.revisions.get(key);
      if (
        next !== undefined &&
        next !== seen &&
        before.revisions.get(key) === seen
      )
        keys.set(key, next);
    }
    sibling.computed = { ...sibling.computed, keys };
    const id = scopeId(sibling.claim);
    const previous = before.claims.get(id);
    const next = after.claims.get(id);
    const fenceSeq = sibling.fenceSeq ?? sibling.claim.seq;
    if (
      previous?.live &&
      next?.live &&
      previous.seq === fenceSeq &&
      next.seq !== fenceSeq
    ) {
      sibling.fenceSeq = next.seq;
      // Settle with the load's seq so a scope dirtied by a sibling runs again.
      sibling.claim = { ...sibling.claim, attempts: next.attempts };
    }
  }
}

/**
 * Read the union's revisions once behind the gate the transaction admitted on
 * entry, then compare every scope against that one input fence.
 */
async function fenceBatch(
  q: Q,
  page: readonly PendingPublication[],
  outputKeys: readonly Key[],
  proposals: Proposals,
) {
  const keys = [
    ...new Set([
      ...page.flatMap(({ computed }) => [...computed.keys.keys()]),
      ...page.map(({ computed }) => scopeDecisionKey(computed.scope)),
      ...[...proposals.values()].flatMap((computed) => [
        ...computed.keys.keys(),
      ]),
      ...outputKeys,
    ]),
  ].sort();
  const revisions = await readGatedKeyRevs(q, keys);
  const current = await claimedRows(
    q,
    page.map(({ claim }) => claim),
    true,
  );
  const active: { computed: Computed; claim: ClaimedScope }[] = [];
  // Scopes with a stored Drift proposal, which only its approval publishes.
  const drifted = new Set<string>();
  const conflicted: ClaimedScope[] = [];
  const outcomes: Outcome[] = [];
  for (const { computed: item, claim, fenceSeq } of page) {
    const row = current.get(scopeId(item.scope));
    if (!row?.live) {
      outcomes.push(outcome(item.scope, "failed", [], new ClaimLapsedError()));
      continue;
    }
    if (
      row.seq !== (fenceSeq ?? claim.seq) ||
      [...item.keys].some(([key, seen]) => (revisions.get(key) ?? 0) !== seen)
    ) {
      conflicted.push(claim);
      outcomes.push(outcome(item.scope, "conflict"));
      continue;
    }
    active.push({ computed: item, claim });
    if (row.drifted) drifted.add(scopeId(item.scope));
  }
  if (conflicted.length) await releaseClaims(q, conflicted, "conflict");
  return { active, outcomes, drifted, current, revisions };
}

const CONFLICT_COUNT = {
  conflict: sql`d.conflicts + 1`,
  busy: sql`d.conflicts`,
  unlock: sql`least(d.conflicts, ${LOCKED_RUN_AFTER_CONFLICTS - 1})`,
} as const;

/**
 * One retry mutation for a batch; a release spends no attempt. `conflict`
 * counts a lost race against these scopes. `busy` keeps the count. `unlock`
 * returns a locked scope that never reached the gate to one conflict short of
 * the locked path.
 */
async function releaseClaims(
  q: Q,
  claims: readonly ClaimedScope[],
  count: keyof typeof CONFLICT_COUNT,
  delayMs = 0,
) {
  if (!claims.length) return;
  // Rows are locked in the order every dirtying writer locks them (kind, then
  // key), so a release never waits on a writer that waits on it.
  await q.execute(sql`
    WITH held AS MATERIALIZED (
      SELECT d."scopeKind", d."scopeKey" FROM "ScopeDirty" d
      JOIN unnest(${orderedTextArrayParam(claims.map((item) => item.kind))}, ${orderedTextArrayParam(claims.map((item) => item.key))}, ${orderedTextArrayParam(claims.map((item) => item.token))}) AS wanted(kind, key, token)
        ON d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key AND d."claimToken" = wanted.token::uuid
      ORDER BY d."scopeKind", d."scopeKey" FOR UPDATE OF d
    )
    UPDATE "ScopeDirty" d SET "claimToken" = NULL, "claimDeadline" = NULL, conflicts = ${CONFLICT_COUNT[count]}
      ${delayMs > 0 ? sql`, "availableAt" = greatest(d."availableAt", now() + make_interval(secs => ${delayMs / 1000}))` : sql``}
    FROM held WHERE d."scopeKind" = held."scopeKind" AND d."scopeKey" = held."scopeKey"`);
}

/** Queue the union of missing envelopes and replace all scope links together. */
async function fileBatchAsks(q: Q, plans: readonly Plan[]) {
  const active = plans.filter((plan) => !plan.heldBaseline);
  if (!active.length) return;
  const wanted = active.flatMap(({ computed }) =>
    computed.missing.map((missing) => ({
      scopeKind: computed.scope.kind,
      scopeKey: computed.scope.key,
      inputHash: missing.inputHash,
      feature: missing.kind.feature,
      producer: missing.kind.producer,
      promptVersion: missing.kind.promptVersion,
      input: missing.envelope,
      maxAttempts: missing.kind.maxAttempts,
      optional: missing.optional,
    })),
  );
  if (wanted.length) {
    await q.execute(sql`
    WITH wanted AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) AS w(
        "scopeKind" text, "scopeKey" text, "inputHash" text, feature text, producer text, "promptVersion" text, input jsonb, "maxAttempts" int)
    ), inserted AS (
      INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, "maxAttempts")
      SELECT DISTINCT ON ("inputHash") "inputHash", feature, producer, "promptVersion", input, "maxAttempts" FROM wanted
      ON CONFLICT ("inputHash") DO NOTHING RETURNING id, "inputHash"
    )
    INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey")
    SELECT coalesce(inserted.id, existing.id), wanted."scopeKind", wanted."scopeKey" FROM wanted
    LEFT JOIN inserted USING ("inputHash") LEFT JOIN "Ask" existing USING ("inputHash")
    ON CONFLICT DO NOTHING`);
    noteKernelRoundActivity("asks");
  }
  // An Ask given up before anything was sent (a refusal before sending spends
  // no attempt) charged nothing and decided nothing; a scope that still needs
  // it re-queues it for its next eligible window rather than leaving it given up.
  const required = wanted.filter((row) => !row.optional);
  if (required.length)
    await q.execute(sql`
    UPDATE "Ask" SET "cancelledAt" = NULL, "lastError" = NULL,
      "availableAt" = least("availableAt", now()), "wakeVersion" = "wakeVersion" + 1
    WHERE "inputHash" = ANY(${textArrayParam([...new Set(required.map((row) => row.inputHash))])})
      AND "cancelledAt" IS NOT NULL AND state = ${ASK.queued} AND attempts = 0
      AND "claimToken" IS NULL`);
  // An Ask whose last link this removes is a Stranded Ask: no runner claims
  // it and no waiter reads it. Delete it while nothing started it; cancelling
  // would read as a member's abandonment once it is filed again. Any link,
  // a cancelled Run's included, keeps it for that Run's retry.
  const retained = active.flatMap(({ computed }) =>
    [...computed.missing, ...computed.answers].map(({ inputHash }) => ({
      scopeKind: computed.scope.kind,
      scopeKey: computed.scope.key,
      inputHash,
    })),
  );
  await q.execute(sql`
    WITH unlinked AS (
      DELETE FROM "AskScope" links USING unnest(${orderedTextArrayParam(active.map((plan) => plan.computed.scope.kind))}, ${orderedTextArrayParam(active.map((plan) => plan.computed.scope.key))}) AS scopes(kind, key)
      WHERE links."scopeKind" = scopes.kind AND links."scopeKey" = scopes.key
        AND links."runId" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "Ask" a JOIN jsonb_to_recordset(${JSON.stringify(retained)}::jsonb) AS w("scopeKind" text, "scopeKey" text, "inputHash" text) ON a."inputHash" = w."inputHash"
          WHERE a.id = links."askId" AND w."scopeKind" = scopes.kind AND w."scopeKey" = scopes.key
        )
      RETURNING links."askId", links."scopeKind", links."scopeKey"
    )
    DELETE FROM "Ask" a WHERE a.id IN (SELECT "askId" FROM unlinked)
      AND ${strandedAsk(sql`a`)}
      AND a.attempts = 0 AND a."claimToken" IS NULL
      AND a.executor IS DISTINCT FROM ${"external"} AND NOT a.hosted
      AND a."sentAt" IS NULL AND a."cancelledAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id
        AND NOT EXISTS (SELECT 1 FROM unlinked u WHERE u."askId" = s."askId"
          AND u."scopeKind" = s."scopeKind" AND u."scopeKey" = s."scopeKey"))`);
}

/**
 * An Ask nothing started or still references by id: queued, unclaimed or
 * past its claim deadline, and no Answer or image job naming it. With no
 * `AskScope` row it is stranded (the delete above, and the one-time cleanup).
 */
const strandedAsk = (a: SQL) =>
  sql`${a}.state = ${ASK.queued} AND (${a}."claimToken" IS NULL OR ${a}."claimDeadline" <= now())
    AND NOT EXISTS (SELECT 1 FROM "Answer" answer WHERE answer."askId" = ${a}.id)
    -- includes-deleted: a deleted image job still names its Ask by id.
    AND NOT EXISTS (SELECT 1 FROM "ImageProcessingJob" job WHERE job."askId" = ${a}.id)`;

/** One state read for every pending ask of this batch. */
async function batchAsks(q: Q, plans: readonly Plan[]) {
  const pending = plans.filter((plan) =>
    plan.gaps.some((gap) => gap.inputHash !== null),
  );
  if (!pending.length) return new Map<string, AskCondition[]>();
  const result = await q.execute<
    AskCondition & { kind: string; key: string }
  >(sql`
    SELECT s."scopeKind" AS kind, s."scopeKey" AS key, a."inputHash", a.state, a.attempts, a."maxAttempts", a."cancelledAt" IS NOT NULL AS cancelled,
      a.hosted, a."lastError"
    FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
    JOIN unnest(${orderedTextArrayParam(pending.map((plan) => plan.computed.scope.kind))}, ${orderedTextArrayParam(pending.map((plan) => plan.computed.scope.key))}) AS wanted(kind, key)
      ON s."scopeKind" = wanted.kind AND s."scopeKey" = wanted.key`);
  const byScope = new Map<string, AskCondition[]>();
  for (const row of result.rows) {
    const id = scopeId(row);
    const list = byScope.get(id) ?? [];
    list.push(row);
    byScope.set(id, list);
  }
  return byScope;
}

/**
 * An input-triggered run keeps accepted baselines. A scope it holds is
 * proposed from the computation approval applies: baseline hidden, then
 * released. Computed before the apply transaction opens.
 */
async function heldProposals(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  computed: readonly Computed[],
  options: ApplyOptions,
): Promise<Proposals> {
  if (isApprovalApply(options) || options.releaseBaseline) return new Map();
  // A scope held only by its stored proposal is computed inside the apply,
  // which reads the proposals under the gate.
  const held = computed.filter((item) => {
    if (item.error !== null || !item.desired) return false;
    if (options.sweep) return true;
    if (item.desired.disagreements.length) return false;
    try {
      return holdsBaseline(item, difference(item, options), options, new Set());
    } catch {
      // SILENT: the apply reports this scope's contract error itself.
      return false;
    }
  });
  if (!held.length) return new Map();
  // On a member sweep (`ordinaryVisit` is undefined), hiding baseline bindings
  // only affects scopes that actually read one; non-baselined scopes already
  // have the exact `keys` and `inputsHash` of their released derivation.
  const needsHidden = held.filter(
    (item) => !options.sweep || item.readBaseline,
  );
  const hidden = needsHidden.length
    ? await computeBatch(
        repositoryQueries(db),
        registry,
        reconciler,
        needsHidden.map((item) => item.scope),
        { db, locked: false, hideBaseline: true },
      )
    : [];
  const hiddenById = new Map(hidden.map((item) => [scopeId(item.scope), item]));
  return new Map(
    held.map((item) => {
      const id = scopeId(item.scope);
      return [id, hiddenById.get(id) ?? item];
    }),
  );
}

/** Choose the scope's publishable writes and its reviewable remainder together. */
async function planScope(
  tx: Database,
  item: { computed: Computed; claim: ClaimedScope },
  options: ApplyOptions,
  drifted: ReadonlySet<string>,
  state: Awaited<ReturnType<typeof claimedRows>> extends Map<string, infer Row>
    ? Row | undefined
    : never,
  hidden: Computed | undefined,
): Promise<{ plan: Plan; proposal?: DriftPlan }> {
  const q = repositoryQueries(tx);
  const proposed =
    approvalPlanFor(options, item.computed.scope)?.diff ??
    difference(item.computed, options);
  const desired = item.computed.desired!;
  const wasHeld = drifted.has(scopeId(item.computed.scope));
  const match =
    !isApprovalApply(options) &&
    !options.releaseBaseline &&
    !desired.disagreements.length
      ? await item.computed.reconciler.drift?.keyedMatch?.(
          tx,
          item.computed,
          proposed,
        )
      : null;
  const heldBaseline =
    !match &&
    (holdsBaseline(item.computed, proposed, options, drifted) ||
      ((wasHeld || options.sweep === true) &&
        !!hidden?.desired &&
        !noChangeDrift(item.computed, hidden)));
  const diff = heldBaseline
    ? decisionUpdates(item.computed, proposed)
    : proposed;
  const drift = heldBaseline
    ? await currentDriftPlan(
        tx,
        heldDrift(item.computed, hidden, proposed, diff),
      )
    : null;
  // A decision can settle the proposed change without accepting the released view.
  const clear =
    drift?.ruling === "clean" &&
    isEmptyDifference(withoutApplied(proposed, diff)) &&
    !newAttachments(item.computed).length &&
    !desired.gaps.some((gap) => gap.inputHash === null && !isDriftGap(gap));
  const proposal =
    drift && !clear
      ? {
          ...drift,
          ruling: drift.ruling === "clean" ? ("hold" as const) : drift.ruling,
        }
      : undefined;
  const fresh = proposal
    ? [
        ...driftGaps(
          proposal.computed,
          proposal.ruling,
          await proposalOf(q, proposal),
          options.sweep === true,
        ),
        ...desired.gaps.filter((gap) => !isDriftGap(gap)),
      ]
    : desired.gaps;
  const gaps = new Map(fresh.map((gap) => [gap.inputHash ?? gap.input, gap]));
  const acceptedOutput = hasAcceptedOutput(
    item.computed.owned,
    item.computed.storedBindings,
  );
  for (const gap of state?.gaps ?? []) {
    const linked =
      gap.inputHash !== null && state?.links.includes(gap.inputHash);
    if (
      linked ||
      (heldBaseline &&
        !isDriftGap(gap) &&
        // Fresh candidates replace the stored roster; on an unbooked scope,
        // fresh standing choices replace the stored ones.
        gap.roster !== "candidates" &&
        (acceptedOutput || gap.roster !== "standing") &&
        !gaps.has(gap.inputHash ?? gap.input))
    )
      gaps.set(gap.inputHash ?? gap.input, gap);
  }
  return {
    proposal,
    plan: {
      ...item,
      diff,
      ...(match && { match }),
      heldBaseline: heldBaseline && !clear,
      clearDrift: !heldBaseline || clear === true,
      gaps: [...gaps.values()],
    },
  };
}

async function queueChangedFollowups(
  q: Q,
  registry: KernelRegistry,
  plans: readonly Plan[],
) {
  const followups: ScopeRef[] = [];
  const selfFollowups: ScopeRef[] = [];
  for (const plan of plans) {
    if (isEmptyDifference(plan.diff)) continue;
    const { emits, changeFollowups } = plan.computed.desired!;
    const scope = plan.computed.scope;
    const isSelf = (target: ScopeRef) => scopeId(target) === scopeId(scope);
    followups.push(...changeFollowups.filter((target) => !isSelf(target)));
    if (emits.some(isSelf) || changeFollowups.some(isSelf))
      selfFollowups.push(scope);
  }
  // Explicit follow-ups follow a published change, not implicit output invalidation.
  const queued = [];
  for (const [discovers, reason] of [
    [followups, "follow-up"],
    [selfFollowups, "self-follow-up"],
  ] as const) {
    if (discovers.length)
      queued.push(
        await withKernelApply(
          null,
          () => markDirty(q, registry, { keys: [], discovers, reason }),
          undefined,
          [],
        ),
      );
  }
  return queued;
}

async function stampScopes(
  q: Q,
  registry: KernelRegistry,
  visits: readonly PendingPublication[],
) {
  if (!visits.length) return [];
  const rows = await q.execute<ScopeRef & { gaps: KernelGap[] }>(sql`
    WITH wanted AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(
        visits.map(({ computed, claim }) => ({
          ...computed.scope,
          seq: claim.seq,
          token: claim.token,
          version: computed.reconciler.version,
          rules: computed.reconciler.rules,
          basis: computed.stampOnly?.legacy ? acceptanceBasis(computed) : null,
          keys:
            claim.kind === FIELDS_SCOPE
              ? [...computed.keys.keys()].filter(
                  (key) => !/^(column|table):/u.test(key),
                )
              : null,
        })),
      )}::jsonb)
        AS w(kind text, key text, seq bigint, token uuid, version int, rules text, basis jsonb, keys jsonb)
    ), retired AS (
      DELETE FROM "Drift" d USING wanted w, "ScopeState" s, "ScopeDirty" claim
      WHERE (d."scopeKind", d."scopeKey") = (w.kind, w.key)
        AND (s."scopeKind", s."scopeKey") = (w.kind, w.key)
        AND (claim."scopeKind", claim."scopeKey", claim.seq, claim."claimToken") =
          (w.kind, w.key, w.seq, w.token)
        AND s.gaps @> jsonb_build_array(jsonb_build_object('input', ${HELD_BASELINE_INPUT}::text))
        AND NOT d.difference @> '{"memberSweep":true}'::jsonb
        AND NOT EXISTS (
          SELECT FROM "EvidenceBinding" b
          WHERE (b."scopeKind", b."scopeKey") = (w.kind, w.key)
            AND b.basis = ${bindingBasis.enum.baseline} AND starts_with(b."eventKey", 'baseline:empty:')
        )
        AND (d.difference ? 'memberSweep' OR NOT EXISTS (
          SELECT FROM "RunStep" step JOIN "Run" r ON r.id = step."runId"
          WHERE ${notDeleted("r")}
            AND r.purpose = ${runPurpose.enum.sweep} AND r.trigger = ${runTrigger.enum.manual}
            AND step.key = 'reconcile_records'
            AND (
              EXISTS (
                SELECT FROM jsonb_array_elements_text(coalesce(step.cursor->'seen', '[]')) seen
                WHERE CASE WHEN pg_input_is_valid(seen, 'jsonb') THEN seen::jsonb END =
                  jsonb_build_array(w.kind, w.key)
              )
              OR EXISTS (
                SELECT FROM jsonb_array_elements(r.input->'families') family
                CROSS JOIN LATERAL jsonb_array_elements(family#>'{scope,scopes}')
                  WITH ORDINALITY AS items(item, position)
                WHERE items.position <= CASE WHEN pg_input_is_valid(step.cursor::text, ${"integer"}) THEN step.cursor::text::int END
                  AND family->>'family' = ${"reconciliation" satisfies SweepFamily}
                  AND item->>'kind' = w.kind AND item->>'key' = w.key
              )
            )
        ))
      RETURNING d."scopeKind" kind, d."scopeKey" key
    ), field_stamps AS (
      SELECT kind, key, keys FROM wanted WHERE keys IS NOT NULL
    ), ${scopeDependencyChanges("field_stamps")}, stamp_inputs AS (
      SELECT w.*, r.kind IS NOT NULL AS retired,
        CASE WHEN r.kind IS NULL THEN s.gaps ELSE coalesce((
          SELECT jsonb_agg(gap ORDER BY position)
          FROM jsonb_array_elements(s.gaps) WITH ORDINALITY AS held(gap, position)
          WHERE gap->>'input' <> ALL(${textArrayParam([...DRIFT_GAP_INPUTS])})
        ), '[]'::jsonb) END AS gaps
      FROM wanted w JOIN "ScopeState" s ON (s."scopeKind", s."scopeKey") = (w.kind, w.key)
      LEFT JOIN retired r USING (kind, key)
    ), stamped AS (
      UPDATE "ScopeState" s SET version = w.version, rules = w.rules,
        "errorClass" = NULL, error = NULL, gaps = w.gaps,
        "nextActor" = CASE WHEN w.retired THEN w.gaps->0->>'actor' ELSE s."nextActor" END,
        "firstGap" = CASE WHEN w.retired THEN w.gaps->0->>'input' ELSE s."firstGap" END,
        stage = CASE WHEN NOT w.retired AND s.stage NOT IN (${kernelStage.enum.working}, ${kernelStage.enum.stuck}) THEN s.stage
          WHEN w.gaps->0->>'actor' = 'you' OR w.gaps->0->>'kind' = ${"decision" satisfies KernelGap["kind"]} THEN ${kernelStage.enum.needs_you}
          WHEN w.gaps = '[]'::jsonb THEN ${kernelStage.enum.done} ELSE ${kernelStage.enum.waiting} END,
        "reconciliationBasis" = coalesce(w.basis, s."reconciliationBasis")
      FROM stamp_inputs w WHERE (s."scopeKind", s."scopeKey") = (w.kind, w.key)
      RETURNING w.kind, w.key, s.gaps
    ), done AS (
      DELETE FROM "ScopeDirty" d USING wanted w
      WHERE (d."scopeKind", d."scopeKey", d.seq, d."claimToken") = (w.kind, w.key, w.seq, w.token)
    ), released AS (
      UPDATE "ScopeDirty" d SET "claimToken" = NULL, "claimDeadline" = NULL, conflicts = 0, attempts = 0, "lastError" = NULL
      FROM wanted w WHERE (d."scopeKind", d."scopeKey", d."claimToken") = (w.kind, w.key, w.token)
        AND d.seq <> w.seq
    ) SELECT * FROM stamped`);
  await syncWorkItemsForScopes(
    q,
    rows.rows.map(({ kind, key }) => ({ kind, key })),
    workItemConsumers(registry),
  );
  return rows.rows.map(({ kind, key, gaps }) =>
    outcome({ kind, key }, gaps.length ? "waiting" : "applied", gaps),
  );
}

function createBatchChangeTracker(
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
  const ownRevisions = (
    id: string,
    revisions: ReadonlyMap<Key, number> | undefined,
  ) => {
    const own = new Map<Key, number>();
    if (!revisions) return own;
    for (const [key, rev] of revisions) {
      const changers = keyChangers.get(key);
      if (changers?.size === 1 && changers.has(id)) own.set(key, rev);
    }
    return own;
  };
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
    ownRevisions,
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

function batchScopeMetadata(
  plans: readonly Plan[],
  recordKeys: readonly {
    scopeKind: string;
    scopeKey: string;
    entity: string;
  }[],
) {
  // A scope's first write of a record has used its routing keys. Publish the
  // new owner without those subscriptions so an alias edit cannot wake it.
  const accepted = new Set(
    recordKeys.map(({ scopeKind, scopeKey, entity }) =>
      JSON.stringify([scopeKind, scopeKey, entity]),
    ),
  );
  return plans.map((plan) => {
    const { scope, reconciler } = plan.computed;
    const routed = reconciler.reads.flatMap((source) =>
      source.type === "table"
        ? (source.indexes ?? []).flatMap((index) =>
            index.routesUntilAccepted &&
            accepted.has(
              JSON.stringify([
                scope.kind,
                scope.key,
                index.routesUntilAccepted,
              ]),
            )
              ? [`index:${index.name}:`]
              : [],
          )
        : [],
    );
    return {
      kind: scope.kind,
      key: scope.key,
      seq: plan.claim.seq,
      token: plan.claim.token,
      keys: [...plan.computed.keys.keys()].filter(
        (key) => !routed.some((prefix) => key.startsWith(prefix)),
      ),
      clearDrift: plan.clearDrift,
    };
  });
}

/** One coherent batch publishes against the same locked input snapshot. */
async function applyBatch(
  tx: Database,
  registry: KernelRegistry,
  page: readonly PendingPublication[],
  options: ApplyOptions,
  proposals: Proposals,
  captureSiblings?: () => Promise<void>,
): Promise<Outcome[]> {
  const q = repositoryQueries(tx);
  const computed = page.map((item) => item.computed);
  const membershipsBefore = await relatedMemberships(
    tx,
    registry,
    indexChanges(computed, options),
  );
  const fenced = await fenceBatch(
    q,
    page,
    [
      ...plannedKeys(computed, options, registry),
      ...membershipKeys(membershipsBefore, false),
      ...(await mergeOutputKeys(q, computed, options)),
    ],
    proposals,
  );
  const ordinary = !isApprovalApply(options) && !options.releaseBaseline;
  const drifted = ordinary ? fenced.drifted : new Set<string>();
  const candidates = ordinary
    ? fenced.active.filter(
        ({ computed: item }) =>
          item.desired &&
          (options.sweep ||
            drifted.has(scopeId(item.scope)) ||
            proposals.has(scopeId(item.scope))),
      )
    : [];
  const shownProposals = new Map(proposals);
  const unshown = candidates.filter(({ computed: item }) => {
    if (options.sweep && !item.readBaseline) {
      shownProposals.set(scopeId(item.scope), item);
      return false;
    }
    const shown = shownProposals.get(scopeId(item.scope));
    return (
      !shown ||
      [...shown.keys].some(
        ([key, revision]) => fenced.revisions.get(key) !== revision,
      )
    );
  });
  if (unshown.length)
    for (const item of await computeBatch(
      q,
      registry,
      unshown[0]!.computed.reconciler,
      unshown.map(({ computed }) => computed.scope),
      { db: tx, locked: false, hideBaseline: true },
    ))
      shownProposals.set(scopeId(item.scope), item);
  const plans: Plan[] = [];
  const drifts: DriftPlan[] = [];
  const outcomes = [
    ...fenced.outcomes,
    ...(await stampScopes(
      q,
      registry,
      fenced.active.filter(({ computed }) => computed.stampOnly),
    )),
  ];
  const first = fenced.active[0]?.computed;
  if (
    first &&
    first.error !== null &&
    !isConflict(first.error) &&
    fenced.active.every(({ computed }) => computed.error === first.error) &&
    classifyWorkFailure(first.error).kind === "transient"
  ) {
    // Never write back onto a transaction whose underlying connection dropped:
    // the dead client cannot settle or commit and must abort cleanly.
    if (isTransientConnectionError(first.error)) throw first.error;
    return [
      ...outcomes,
      ...(await settleTransientBatch(
        q,
        first.reconciler,
        fenced.active.map(({ claim }) => claim),
        first.error,
      )),
    ];
  }
  for (const item of fenced.active) {
    if (item.computed.stampOnly) continue;
    if (isConflict(item.computed.error)) {
      await releaseClaims(q, [item.claim], "conflict");
      outcomes.push(outcome(item.computed.scope, "conflict"));
      continue;
    }
    if (item.computed.error !== null || !item.computed.desired) {
      await recordScopeFailure(
        q,
        item.computed.reconciler,
        item.claim,
        item.computed.error,
        workItemConsumers(registry),
      );
      outcomes.push(
        outcome(item.computed.scope, "failed", [], item.computed.error),
      );
      continue;
    }
    const id = scopeId(item.computed.scope);
    const planned = await planScope(
      tx,
      item,
      options,
      drifted,
      fenced.current.get(id),
      shownProposals.get(id),
    );
    plans.push(planned.plan);
    if (planned.proposal) drifts.push(planned.proposal);
  }
  if (!plans.length) return outcomes;
  await withDatabaseOperationPhase("apply", () =>
    recordDrifts(q, drifts, {
      memberSweep: options.sweep === true,
      deferWorkItemSync: true,
    }),
  );
  if (drifts.some((entry) => entry.ruling === "rewrite")) {
    await wakeAfterCommit(tx);
    noteKernelRoundActivity("drifts");
  }
  const checks = options.guard
    ? await Promise.all(
        plans.map((plan) => options.guard!(tx, plan.computed, plan.diff)),
      )
    : [];
  const combined = emptyDifference();
  for (const plan of plans) {
    combined.inserts.push(...plan.diff.inserts);
    combined.updates.push(...plan.diff.updates);
    combined.removals.push(...plan.diff.removals);
    combined.rejections.push(...plan.diff.rejections);
    combined.bindingsAdd.push(...plan.diff.bindingsAdd);
    combined.bindingsRemove.push(...plan.diff.bindingsRemove);
    combined.merges.push(...plan.diff.merges);
  }
  // Taking ownership of an existing record is part of the change: a held
  // baseline publishes only attachments the scope already owns, and an
  // approval or unprotected run publishes the rest.
  const recordKeys = plans.flatMap((plan) => {
    const fresh = plan.heldBaseline
      ? new Set(newAttachments(plan.computed).map((entry) => entry.id))
      : new Set<string>();
    return addedOwnership(plan.computed, plan.diff).filter(
      (row) => row.minted || !fresh.has(row.entityId),
    );
  });
  const uniqueInserts = new Map<string, Difference["inserts"][number]>();
  for (const entry of combined.inserts) {
    const slot = `${entry.target.name}:${entry.id}`;
    const previous = uniqueInserts.get(slot);
    if (
      previous &&
      (!entry.target.coalesceCreation ||
        canonicalJson(previous.values) !== canonicalJson(entry.values))
    )
      throw new KernelContractError(
        "Two scopes declare conflicting values for one new record",
      );
    uniqueInserts.set(slot, entry);
  }
  combined.inserts = [...uniqueInserts.values()];
  const provenance = new Map<string, KernelAuditProvenance>();
  for (const { computed, match } of plans) {
    const source = {
      scope: computed.scope,
      version: computed.reconciler.version,
      inputs: usedInputs(computed),
      ...(match && { rule: match.rule }),
    };
    if (match?.receipt)
      provenance.set(
        `${match.receipt.entityKind}:${match.receipt.entityId}`,
        source,
      );
    for (const target of [
      ...computed.desired!.patches,
      ...computed.owned.map((row) => ({
        target: row.target,
        id: row.entityId,
      })),
      ...computed.desired!.records,
    ])
      if (!provenance.has(`${recordEntity(target.target)}:${target.id}`))
        provenance.set(
          `${recordEntity(target.target)}:${target.id}`,
          "provenance" in target &&
            computed.scope.kind === "fields" &&
            Object.values(target.provenance).some(
              (ref) => ref === "supported-field-fill",
            )
            ? { ...source, rule: "supported-field-fill" }
            : source,
        );
  }
  const batchChanges = createBatchChangeTracker(plans, recordKeys);
  const {
    changed,
    note: noteChanged,
    insertOwners,
    updateOwners,
    removalOwners,
  } = batchChanges;
  const discovered: ScopeRef[] = plans.flatMap((plan) => [
    ...plan.computed.desired!.emits,
  ]);
  const { piPublicationCheck } = await import("~/server/db/pi-write-context");
  const charge = piPublicationCheck();
  const footprint = new Set<string>();
  const entities = new Set<string>();
  const touch = (
    target: ColumnRef,
    row: ColumnValues,
    owners: Iterable<string>,
    before?: ColumnValues,
  ) => {
    noteChanged(tableKey(target.name), owners);
    for (const column of [...target.columns, ...(target.createOnly ?? [])])
      noteChanged(columnKey(target.name, column), owners);
    const id = rowIdentity(target.table, row);
    if (charge) footprint.add(id);
    noteChanged(rowKey(target.name, id), owners);
    if (target.projection !== "row")
      noteChanged(`record:${recordEntity(target)}:${String(row.id)}`, owners);
    for (const key of target.keys?.(row) ?? []) noteChanged(key, owners);
    const membership = before
      ? changedRowIndexKeys(registry, target.name, before, row)
      : rowIndexKeys(registry, target.name, row);
    for (const key of membership) noteChanged(key, owners);
    if (before) {
      for (const key of target.keys?.(before) ?? []) noteChanged(key, owners);
      discovered.push(...(target.discovers?.(before) ?? []));
    }
    discovered.push(...(target.discovers?.(row) ?? []));
    if (target.entity) entities.add(target.entity);
  };
  await withKernelApply(
    null,
    () =>
      withDatabaseOperationPhase("apply", async () => {
        const now = new Date();
        const revivals = new Set(
          plans.flatMap(({ computed }) =>
            computed.desired!.records.flatMap((record) =>
              record.revives ? [record.id] : [],
            ),
          ),
        );
        const revived = await reviveRetiredRecords(
          tx,
          combined.inserts.filter(
            ({ target, id }) =>
              !target.entity ||
              !isShortcodeEntity(target.entity) ||
              revivals.has(id),
          ),
        );
        for (const entry of combined.inserts)
          if (revived.has(entry.id))
            touch(
              entry.target,
              {
                ...entry.values,
                [identityProperty(entry.target.table)]: entry.id,
              },
              insertOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
            );
        const inserts = combined.inserts.filter(
          (entry) => !revived.has(entry.id),
        );
        const identityEntries = inserts.flatMap((entry) =>
          entry.target.entity && isShortcodeEntity(entry.target.entity)
            ? [
                {
                  owners:
                    insertOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
                  row: {
                    id: entry.id,
                    kind: entry.target.entity,
                    shortcode: entry.values.shortcode,
                    createdAt: now,
                    deletedAt: null,
                  },
                },
              ]
            : [],
        );
        const identities = identityEntries.map((entry) => entry.row);
        await insertRows(q, entityIdentity, identities);
        for (const entry of identityEntries) {
          for (const key of identityKeys(registry, [
            {
              id: entry.row.id,
              kind: entry.row.kind,
              shortcode:
                typeof entry.row.shortcode === "string"
                  ? entry.row.shortcode
                  : null,
            },
          ]))
            noteChanged(key, entry.owners);
        }
        for (const group of orderedInserts(inserts)) {
          const rows = group.map((entry) => ({
            ...entry.values,
            [identityProperty(entry.target.table)]: entry.id,
            ...(entry.target.entity ? { createdAt: now, deletedAt: null } : {}),
          }));
          await insertRows(q, group[0]!.target.table, rows);
          for (let i = 0; i < group.length; i++) {
            const entry = group[i]!;
            touch(
              entry.target,
              rows[i]!,
              insertOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
            );
          }
        }
        await insertRows(q, recordKey, recordKeys);
        for (const row of recordKeys) {
          const owner = scopeId({ kind: row.scopeKind, key: row.scopeKey });
          for (const key of recordOwnerKeys([row])) noteChanged(key, [owner]);
        }
        combined.updates = coalesceUpdates(combined.updates);
        await updateRecords(q, combined.updates);
        // Several scopes may set columns of one row; its membership is one row's.
        const published = new Map<string, Map<string, ColumnValues>>();
        for (const entry of combined.inserts) {
          const rows = published.get(entry.target.name) ?? new Map();
          rows.set(entry.id, { ...entry.values, id: entry.id });
          published.set(entry.target.name, rows);
        }
        for (const entry of combined.updates) {
          const rows = published.get(entry.target.name) ?? new Map();
          rows.set(entry.id, {
            ...entry.row,
            ...rows.get(entry.id),
            ...entry.set,
          });
          published.set(entry.target.name, rows);
        }
        for (const [name, rows] of published)
          await storeIndexFacts(q, registry, name, [...rows.values()]);
        for (const entry of combined.updates) {
          touch(
            entry.target,
            published.get(entry.target.name)!.get(entry.id)!,
            updateOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
            { ...entry.row, ...entry.seen },
          );
        }
        await auditApply(
          tx,
          combined,
          plans.flatMap(({ match }) => (match?.receipt ? [match.receipt] : [])),
        );
        const removals = new Map(
          combined.removals.map((entry) => [
            `${entry.target.name}:${entry.id}`,
            entry,
          ]),
        );
        for (const group of orderedInserts(
          combined.removals.map((entry) => ({
            target: entry.target,
            id: entry.id,
            naturalKey: entry.id,
            values: entry.row ?? { id: entry.id },
          })),
        ).reverse()) {
          await removeRecords(
            tx,
            group[0]!.target,
            group.map((entry) => entry.id),
          );
          for (const entry of group)
            touch(
              entry.target,
              removals.get(`${entry.target.name}:${entry.id}`)?.row ?? {
                id: entry.id,
              },
              removalOwners.get(`${entry.target.name}:${entry.id}`) ?? [],
            );
        }
        for (const plan of plans) {
          const owner = scopeId(plan.computed.scope);
          for (const entry of plan.diff.removals) {
            noteChanged(ownerKey(recordEntity(entry.target), entry.id), [
              owner,
            ]);
            noteChanged(scopeOwnerKey(plan.computed.scope), [owner]);
          }
          for (const entry of plan.diff.rejections)
            noteChanged(ownerKey(recordEntity(entry.target), entry.id), [
              owner,
            ]);
        }
        if (combined.removals.length)
          await q.execute(sql`
      DELETE FROM "RecordKey" k USING jsonb_to_recordset(${JSON.stringify(plans.flatMap((plan) => plan.diff.removals.map((entry) => ({ kind: plan.computed.scope.kind, key: plan.computed.scope.key, entity: recordEntity(entry.target), id: entry.id }))))}::jsonb) AS r(kind text, key text, entity text, id uuid)
      WHERE k."scopeKind" = r.kind AND k."scopeKey" = r.key AND k.entity = r.entity AND k."entityId" = r.id`);
        if (combined.rejections.length) {
          const rejected = await q.execute<{ kind: string; key: string }>(sql`
      UPDATE "RecordKey" k SET "rejectedAt" = coalesce(k."rejectedAt", now())
      FROM jsonb_to_recordset(${JSON.stringify(combined.rejections.map((entry) => ({ entity: recordEntity(entry.target), id: entry.id })))}::jsonb) AS r(entity text, id uuid)
      WHERE k.entity = r.entity AND k."entityId" = r.id
      RETURNING k."scopeKind" AS kind, k."scopeKey" AS key`);
          const rejectionPlanOwners = plans
            .filter((plan) => plan.diff.rejections.length > 0)
            .map((plan) => scopeId(plan.computed.scope));
          for (const owner of rejected.rows)
            noteChanged(scopeOwnerKey(owner), rejectionPlanOwners);
        }
        for (const plan of plans) {
          const owner = scopeId(plan.computed.scope);
          for (const merge of plan.diff.merges) {
            const verdict = await mergeRecords(tx, registry, {
              target: merge.target,
              a: merge.survivorId,
              b: merge.absorbedId,
              keepId: merge.keepId,
              basis: merge.basis,
            });
            if (verdict.merged) {
              for (const key of verdict.keys) noteChanged(key, [owner]);
              discovered.push(...verdict.scopes);
              if (merge.target.entity) entities.add(merge.target.entity);
            } else if (isApprovalApply(options) || options.releaseBaseline) {
              // An approval applies the reviewed merge or nothing.
              throw new KernelRefusal(
                `${plan.computed.scope.kind} ${plan.computed.scope.key}: merge refused (${verdict.reason === "decided" ? `decided: ${verdict.channels.join(", ")}` : verdict.reason})`,
              );
            } else
              switch (verdict.reason) {
                case "unknown-record":
                  plan.gaps.push({
                    kind: "evidence",
                    input: "both records to exist before they can merge",
                    actor: "agent",
                    workClass: "evidence_wait",
                    holdKind: null,
                    cause: "kernel.merge-refused",
                    roster: "stable",
                    since: null,
                    until: null,
                    inputHash: null,
                    actions: [],
                  });
                  break;
                case "not-minted":
                case "decided": {
                  const [first, second] = [
                    recordSubject(recordEntity(merge.target), merge.survivorId),
                    recordSubject(recordEntity(merge.target), merge.absorbedId),
                  ].sort();
                  const actions: KernelGapAction[] = [
                    {
                      channel: "identity",
                      kind: "same",
                      subject: first!,
                      field: second!,
                      label: "Same record",
                    },
                    {
                      channel: "identity",
                      kind: "distinct",
                      subject: first!,
                      field: second!,
                      label: "Different records",
                    },
                  ];
                  plan.gaps.push({
                    kind: "decision",
                    input: "whether these two records are the same",
                    ...gapClass(plan.computed.scope, {
                      kind: "decision",
                      actor: "you",
                      actions,
                    }),
                    cause: "kernel.merge-refused",
                    roster: "stable",
                    since: null,
                    until: null,
                    inputHash: null,
                    actions,
                  });
                  break;
                }
                default: {
                  const unreachable: never = verdict;
                  throw new Error(
                    `Unhandled merge verdict: ${String(unreachable)}`,
                  );
                }
              }
          }
        }
        if (combined.bindingsRemove.length)
          await q.execute(sql`
      DELETE FROM "EvidenceBinding" b USING jsonb_to_recordset(${JSON.stringify(combined.bindingsRemove.map((entry) => ({ kind: entry.fact.kind, id: entry.fact.id, basis: entry.basis })))}::jsonb) AS r(kind text, id text, basis text)
      WHERE b."factKind" = r.kind AND b."factId" = r.id AND b.basis = r.basis`);
        await insertRows(
          q,
          evidenceBinding,
          plans.flatMap((plan) =>
            plan.diff.bindingsAdd.map((entry) => ({
              factKind: entry.fact.kind,
              factId: entry.fact.id,
              basis: entry.basis,
              eventKey: entry.eventKey,
              scopeKind: plan.computed.scope.kind,
              scopeKey: plan.computed.scope.key,
            })),
          ),
          sql`
      ON CONFLICT ("factKind", "factId", basis) DO UPDATE SET "eventKey" = excluded."eventKey", "scopeKind" = excluded."scopeKind", "scopeKey" = excluded."scopeKey"`,
        );
        for (const plan of plans) {
          const owner = scopeId(plan.computed.scope);
          for (const binding of [
            ...plan.diff.bindingsAdd,
            ...plan.diff.bindingsRemove,
          ]) {
            noteChanged(bindingEventKey(binding.eventKey), [owner]);
            noteChanged(bindingFactKey(binding.fact), [owner]);
          }
        }
      }),
    provenance,
    plans.map((plan) => plan.computed.scope),
  );

  if (footprint.size) await charge?.([], [...footprint], tx);

  const membershipsAfter = await relatedMemberships(
    tx,
    registry,
    plans.flatMap((plan) => changesOf(plan.diff)),
  );
  const lockedMembershipKeys = new Set(
    membershipKeys(membershipsBefore, false),
  );
  const previousChangedMemberships = new Map(
    [...membershipsBefore].map(([index, rows]) => {
      const affected = new Set(
        (membershipsAfter.get(index) ?? []).map((row) => row.id),
      );
      return [index, rows.filter((row) => affected.has(row.id))] as const;
    }),
  );
  const relatedKeys = [
    ...membershipKeys(previousChangedMemberships, true),
    ...membershipKeys(membershipsAfter, true),
  ];
  if (relatedKeys.some((key) => !lockedMembershipKeys.has(key)))
    throw new KernelConflict(
      "Joined predicate membership moved after its fence",
    );
  const relatedOwners = plans
    .filter((plan) => changesOf(plan.diff).length > 0)
    .map((plan) => scopeId(plan.computed.scope));
  for (const key of relatedKeys) noteChanged(key, relatedOwners);
  for (const check of checks) await check();
  for (const plan of plans) await plan.match?.verify();
  for (const plan of plans) {
    const { reconciler, scope } = plan.computed;
    if (reconciler.publishGaps)
      plan.gaps = await reconciler.publishGaps(tx, scope, plan.gaps);
    const { kind, key } = scope;
    if (
      kind !== "bankEvent" ||
      !key.startsWith("work:payment-notice:") ||
      plan.heldBaseline ||
      plan.gaps.length
    )
      continue;
    const { publishBankPaymentNotice, paymentNoticeCohort } =
      await import("~/server/domains/financial-transaction/repo/payment-notice");
    const conflict = await publishBankPaymentNotice(tx, key);
    if (conflict)
      plan.gaps.push({
        kind: "decision",
        actor: "agent",
        workClass: "agent_work",
        holdKind: null,
        cause: "bankEvent.notice.payment-conflict",
        roster: "stable",
        input: conflict,
        cohort: paymentNoticeCohort,
        inputHash: null,
        since: null,
        until: null,
        actions: [],
        relatedSubjects: [`email:${key.slice("work:payment-notice:".length)}`],
      });
  }
  await withDatabaseOperationPhase("dependencies", async () => {
    await fileBatchAsks(q, plans);
    const asks = await batchAsks(q, plans);
    const downstream = await markDirty(q, registry, {
      keys: [...changed],
      discovers: discovered,
      excludes: plans.map((plan) => plan.computed.scope),
      reason: `output:${plans[0]!.computed.scope.kind}`,
      captureRevisions: true,
    });
    const metadata = batchScopeMetadata(plans, recordKeys);
    // Only keys exclusively changed by a plan itself advance its acceptance
    // basis; keys written by a sibling in the same batch must leave this plan
    // at its pre-write revision and re-dirty it so batching stays equivalent
    // to serial execution.
    const staleSiblings = batchChanges.staleSiblings(metadata);
    const states = plans.map((plan) => {
      const { computed, claim } = plan;
      const id = scopeId(computed.scope);
      const pending = asks.get(id) ?? [];
      const optionalAsks = new Set(
        computed.missing
          .filter((entry) => entry.optional)
          .map((entry) => entry.inputHash),
      );
      const ownRevisions = batchChanges.ownRevisions(id, downstream.revisions);
      // A settled ask (given up, or rejected for its content) is no gap:
      // the record shows it with its reason, and nothing waits on it.
      const current = fenced.current.get(id);
      const priorGaps = new Map(
        current?.gaps.map((gap) => [gapContent(gap), gap]),
      );
      const gaps = plan.gaps
        .flatMap((gap) => {
          if (plan.heldBaseline && gap.askState !== undefined) return [gap];
          const ask = gap.inputHash
            ? pending.find((entry) => entry.inputHash === gap.inputHash)
            : undefined;
          if (!ask) return [gap];
          if (askSettled(ask)) return [];
          if (ask.cancelled && optionalAsks.has(ask.inputHash)) return [];
          const member = askBlockedGap(ask, gap.input, gap.since);
          return [member ?? { ...gap, askState: askGapState(ask) }];
        })
        .map((gap) => {
          if (isDriftGap(gap)) return gap;
          const previous = priorGaps.get(gapContent(gap));
          const since =
            previous?.since ??
            gap.since ??
            (previous ? current?.gapSince : null) ??
            claim.dirtiedAt.toISOString();
          return { ...gap, since };
        });
      return {
        scopeKind: computed.scope.kind,
        scopeKey: computed.scope.key,
        version: computed.reconciler.version,
        rules: computed.reconciler.rules,
        gaps,
        inputs: usedInputs(computed),
        reconciliationBasis: plan.heldBaseline
          ? (fenced.current.get(id)?.basis ?? null)
          : hasAcceptedRecord(plan) || fenced.current.get(id)?.basis?.facts
            ? acceptanceBasis(computed, ownRevisions)
            : null,
        stage: resolveStage({
          ended: false,
          stuck: pending.some(askIsStuck),
          working: false,
          gaps,
        }),
        nextActor: nextActor(gaps),
        firstGap: gaps[0]?.input ?? null,
        inputsHash: computed.inputsHash,
        durationMs: Math.round(computed.durationMs),
        errorClass: null,
        error: null,
        reconciledAt: new Date(),
        inputsChangedAt: claim.dirtiedAt,
      };
    });
    // A requested follow-up is a new turn even if its scope is on a later page.
    await captureSiblings?.();
    const siblingInvalidations = staleSiblings.length
      ? [
          await markDirty(q, registry, {
            keys: [],
            discovers: staleSiblings,
            reason: `output:${plans[0]!.computed.scope.kind}`,
          }),
        ]
      : [];
    const queued = await queueChangedFollowups(q, registry, plans);
    const dirtied = [downstream, ...siblingInvalidations, ...queued].filter(
      (entry) => entry && entry.count,
    );
    if (dirtied.length)
      await wakeAfterCommit(tx, {
        routine: dirtied.every((entry) => entry?.routine),
      });
    const deadlines = states.map(({ gaps }) =>
      gaps.reduce<string | null>(
        (first, gap) =>
          gap.kind === "time" && gap.until && (!first || gap.until < first)
            ? gap.until
            : first,
        null,
      ),
    );
    const firstDeadline = deadlines.filter((at) => at !== null).sort()[0];
    if (firstDeadline)
      await wakeAtDeadline(tx, new Date(firstDeadline), "kernel.time-gap");
    const dependencies = metadata.map((entry, index) => {
      const plan = plans[index]!;
      return {
        ...entry,
        keys: publishedScopeDependencyKeys(
          plan.computed.reconciler.reads,
          entry.keys,
          {
            accepted: !plan.heldBaseline && hasAcceptedRecord(plan),
            gaps: states[index]!.gaps,
          },
        ),
      };
    });
    let start = 0;
    for (const page of scopeDependencyPages(dependencies)) {
      const end = start + page.length;
      const stateWrite = insertRowsStatement(
        scopeState,
        states.slice(start, end),
        sql`ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
        version = excluded.version, rules = excluded.rules, gaps = CASE WHEN "ScopeState"."mergedIntoKey" IS NOT NULL THEN '[]'::jsonb ELSE excluded.gaps END, inputs = excluded.inputs, stage = CASE WHEN "ScopeState"."mergedIntoKey" IS NOT NULL THEN ${kernelStage.enum.ended} ELSE excluded.stage END,
        "reconciliationBasis" = excluded."reconciliationBasis",
        "nextActor" = CASE WHEN "ScopeState"."mergedIntoKey" IS NOT NULL THEN NULL ELSE excluded."nextActor" END, "firstGap" = CASE WHEN "ScopeState"."mergedIntoKey" IS NOT NULL THEN NULL ELSE excluded."firstGap" END, "inputsHash" = excluded."inputsHash", "durationMs" = excluded."durationMs",
        "errorClass" = NULL, error = NULL, "reconciledAt" = excluded."reconciledAt", "inputsChangedAt" = excluded."inputsChangedAt"`,
      );
      if (!stateWrite)
        throw new KernelContractError("An applied batch needs scope state");
      // Updates and removals stay inside the same publication transaction and
      // touch disjoint dependency rows. Follow-ups have already raised seq.
      await q.execute(sql`
        WITH wanted AS MATERIALIZED (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(page.map((scope, i) => ({ ...scope, deadline: deadlines[start + i] })))}::jsonb)
            AS w(kind text, key text, seq bigint, token uuid, keys jsonb, "clearDrift" boolean, deadline timestamptz)
        ), ${scopeDependencyChanges("wanted")}, written_state AS (
          ${stateWrite} RETURNING 1
        ), cleared_drift AS (
          DELETE FROM "Drift" d USING wanted
          WHERE wanted."clearDrift" AND d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key
          RETURNING 1
        ), done AS (
          DELETE FROM "ScopeDirty" d USING wanted
          WHERE d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key AND d.seq = wanted.seq AND d."claimToken" = wanted.token
            AND wanted.deadline IS NULL
          RETURNING d."scopeKind", d."scopeKey"
        ), released AS (
          -- A publication ends the scope's run of conflicts.
          UPDATE "ScopeDirty" d SET "claimToken" = NULL, "claimDeadline" = NULL, conflicts = 0, "lastError" = NULL,
            "availableAt" = CASE WHEN d.seq = wanted.seq THEN wanted.deadline ELSE d."availableAt" END,
            reason = CASE WHEN d.seq = wanted.seq THEN 'time-gap' ELSE d.reason END,
            attempts = 0
          FROM wanted
          WHERE d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key AND d."claimToken" = wanted.token
            AND (d.seq <> wanted.seq OR wanted.deadline IS NOT NULL)
          RETURNING 1
        ) SELECT count(*) AS states FROM written_state`);
      start = end;
    }
    const workItemScopes = [
      ...plans.map((plan) => plan.computed.scope),
      ...drifts.map((entry) => entry.computed.scope),
      ...recordKeys
        .filter((row) => row.entity === "purchase")
        .map((row) => ({
          kind: "purchaseEvent",
          key: `work:purchase:${row.entityId}`,
        })),
      ...combined.removals
        .filter((entry) => recordEntity(entry.target) === "purchase")
        .map((entry) => ({
          kind: "purchaseEvent",
          key: `work:purchase:${entry.id}`,
        })),
      ...combined.rejections
        .filter((entry) => recordEntity(entry.target) === "purchase")
        .map((entry) => ({
          kind: "purchaseEvent",
          key: `work:purchase:${entry.id}`,
        })),
      ...[...combined.bindingsAdd, ...combined.bindingsRemove]
        .filter(
          (binding) =>
            binding.fact.kind === "orderObservation" &&
            Boolean(binding.eventKey),
        )
        .map((binding) => ({
          kind: "purchaseEvent",
          key: binding.eventKey,
        })),
    ];
    await syncWorkItemsForScopes(
      q,
      workItemScopes,
      workItemConsumers(registry),
    );
    if (entities.size)
      await recordChange(tx, { kind: "source", categories: [...entities] });
  });
  return [
    ...outcomes,
    ...plans.map((plan) => {
      const disagreements = plan.computed.desired?.disagreements ?? [];
      return {
        ...outcome(
          plan.computed.scope,
          plan.gaps.length ? "waiting" : "applied",
          plan.gaps,
        ),
        ...(disagreements.length && { disagreements }),
      };
    }),
  ];
}

/** Record a failed run: the claim settles through the classifier; the state keeps the raw error. */
async function recordScopeFailure(
  q: Q,
  reconciler: Reconciler,
  claimed: ClaimedScope,
  error: UnparsedError,
  consumers?: readonly WorkItemConsumer[],
): Promise<void> {
  const failure = await settleFailure(
    q,
    { table: "ScopeDirty", kind: claimed.kind, key: claimed.key },
    claimed.token,
    claimed.attempts,
    error,
  );
  if (failure.kind === "interrupted") return;
  const revivalFailed =
    (failure.kind === "failed" || failure.kind === "isolated") &&
    claimed.attempts >= MAX_SCOPE_ATTEMPTS;
  await q
    .insert(scopeState)
    .values({
      scopeKind: claimed.kind,
      scopeKey: claimed.key,
      version: reconciler.version,
      rules: reconciler.rules,
      stage: revivalFailed ? "stuck" : "waiting",
      errorClass: failure.kind,
      error: rawError(error),
    })
    .onConflictDoUpdate({
      target: [scopeState.scopeKind, scopeState.scopeKey],
      set: {
        errorClass: failure.kind,
        error: rawError(error),
        ...(revivalFailed && { stage: "stuck" as const }),
      },
    });
  await syncWorkItemsForScopes(
    q,
    [{ kind: claimed.kind, key: claimed.key }],
    consumers,
  );
}

const outcome = (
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
const conflictOutcome = (scope: ScopeRef, cause: unknown): Outcome => ({
  scope,
  status: "conflict",
  gaps: [],
  cause,
});

/** A locked fallback uses the same set-based writer with one scope. */
async function applyOne(
  tx: Database,
  registry: KernelRegistry,
  computed: Computed,
  claimed: ClaimedScope,
  options: ApplyOptions,
  proposals: Proposals,
): Promise<Outcome> {
  return (
    await applyBatch(
      tx,
      registry,
      [{ computed, claim: claimed }],
      options,
      proposals,
    )
  )[0]!;
}

async function settleTransientBatch(
  q: Q,
  reconciler: Reconciler,
  claimed: readonly ClaimedScope[],
  cause: UnparsedError,
): Promise<Outcome[]> {
  const error = rawError(cause);
  await settleTransientScopes(
    q,
    claimed,
    reconciler.version,
    reconciler.rules,
    cause,
  );
  return claimed.map(({ kind, key }) => ({
    ...outcome({ kind, key }, "failed"),
    cause,
    error,
  }));
}

/** Settle claimed scopes whose whole apply transaction failed. */
async function settleBatchFailure(
  db: Database,
  reconciler: Reconciler,
  claimed: readonly ClaimedScope[],
  error: UnparsedError,
  mode: WriteMode,
): Promise<Outcome[]> {
  const surfaced =
    mode === "member" && findPgError(error)?.code === "55P03"
      ? new HouseholdWriteBusyError(error)
      : error;
  // When running inside a caller's transaction whose connection dropped,
  // rethrow so the outer transaction aborts instead of querying a dead client.
  if (
    repositoryParentDatabase(db) !== undefined &&
    isTransientConnectionError(surfaced)
  )
    throw surfaced;
  const q = repositoryQueries(db);
  if (classifyWorkFailure(surfaced).kind === "transient")
    return settleTransientBatch(q, reconciler, claimed, surfaced);
  const outcomes: Outcome[] = [];
  for (const scope of claimed) {
    await recordScopeFailure(q, reconciler, scope, surfaced);
    outcomes.push(
      outcome({ kind: scope.kind, key: scope.key }, "failed", [], surfaced),
    );
  }
  return outcomes;
}

/**
 * A scope whose record merged into another scope's survivor is Ended: it
 * writes nothing again and its runs become the survivor's, so evidence that
 * still reaches it dirties the survivor.
 */
async function redirectMergedScopes(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  claimed: readonly ClaimedScope[],
  mode: WriteMode,
): Promise<Map<string, Outcome>> {
  const ended = new Map<string, Outcome>();
  if (!claimed.length) return ended;
  const rows = await repositoryQueries(db).execute<{
    key: string;
    into: string;
  }>(sql`
    SELECT "scopeKey" AS key, "mergedIntoKey" AS into FROM "ScopeState"
    WHERE "scopeKind" = ${reconciler.scope} AND "mergedIntoKey" IS NOT NULL
      AND "scopeKey" IN (SELECT value FROM jsonb_array_elements_text(${JSON.stringify(claimed.map((scope) => scope.key))}::jsonb))`);
  if (!rows.rows.length) return ended;
  const absorbed = rows.rows.map((row) =>
    claimed.find((entry) => entry.key === row.key)!,
  );
  try {
    await repositoryTransactionDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      await markDirty(q, registry, {
        keys: [],
        discovers: rows.rows.map((row) => ({
          kind: reconciler.scope,
          key: row.into,
        })),
        reason: `merged:${reconciler.scope}`,
        routine: false,
      });
      await q.execute(sql`
        DELETE FROM "ScopeDirty" d USING unnest(${orderedTextArrayParam(absorbed.map((scope) => scope.kind))}, ${orderedTextArrayParam(absorbed.map((scope) => scope.key))}, ${orderedTextArrayParam(absorbed.map((scope) => scope.token))}) AS wanted(kind, key, token)
        WHERE d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key AND d."claimToken" = wanted.token::uuid`);
      for (const row of rows.rows)
        ended.set(
          row.key,
          outcome({ kind: reconciler.scope, key: row.key }, "clean"),
        );
      await wakeAfterCommit(tx);
    });
  } catch (error) {
    if (error instanceof HouseholdWriteBusyError && mode !== "member") {
      await releaseClaims(
        repositoryQueries(db),
        absorbed,
        "unlock",
        HOUSEHOLD_GATE_RETRY_MS,
      );
      for (const row of rows.rows)
        ended.set(
          row.key,
          outcome({ kind: reconciler.scope, key: row.key }, "conflict"),
        );
      return ended;
    }
    throw error;
  }
  return ended;
}

/**
 * Compute claimed scopes outside any transaction, then apply them. Scopes
 * past three conflicts run locked, one per transaction, until one finds the
 * gate busy.
 */
export async function runClaimedScopes(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  claimedScopes: readonly ClaimedScope[],
  options: ApplyOptions & { mode: WriteMode; hideBaseline?: boolean },
): Promise<Outcome[]> {
  return runEffect(
    leased(
      20_000,
      call(() => renewScopeClaims(repositoryQueries(db), claimedScopes)),
      call(() =>
        withScopeWorkClass(
          options.mode === "background" && claimedScopes[0]?.routine === true,
          () => runHeldScopes(db, registry, reconciler, claimedScopes, options),
        ),
      ),
    ),
  );
}

function ordinaryVisit(options: ApplyOptions, claims: readonly ClaimedScope[]) {
  if (options.sweep || isApprovalApply(options) || options.releaseBaseline)
    return undefined;
  return {
    followups: new Set(
      claims
        .filter(
          (claim) =>
            options.followUp ||
            claim.reason === "self-follow-up" ||
            claim.reason === "self-stored-answer-follow-up" ||
            (claim.reason === "stored-answer-follow-up" &&
              claim.kind !== "fields"),
        )
        .map((claim) => claim.key),
    ),
    writes: new Set(
      claims
        .filter(
          ({ reason }) =>
            reason === "decision" ||
            reason === "identity" ||
            reason === "merge" ||
            reason === "reference-repoint" ||
            reason?.startsWith("merged:") ||
            reason?.startsWith("write:") ||
            reason?.startsWith("output:"),
        )
        .map(({ key }) => key),
    ),
    storedAnswersOnly: new Set(
      claims
        .filter(
          ({ reason }) =>
            reason === "stored-answer-follow-up" ||
            reason === "self-stored-answer-follow-up",
        )
        .map((claim) => claim.key),
    ),
  };
}

async function runHeldScopes(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  claimedScopes: readonly ClaimedScope[],
  options: ApplyOptions & { mode: WriteMode; hideBaseline?: boolean },
): Promise<Outcome[]> {
  const ended = await redirectMergedScopes(
    db,
    registry,
    reconciler,
    claimedScopes,
    options.mode,
  );
  const claimed = claimedScopes.filter((scope) => !ended.has(scope.key));
  const locked = claimed.filter(
    (scope) => scope.conflicts >= LOCKED_RUN_AFTER_CONFLICTS,
  );
  const loose = claimed.filter(
    (scope) => scope.conflicts < LOCKED_RUN_AFTER_CONFLICTS,
  );
  const outcomes: Outcome[] = [...ended.values()];
  // A busy gate ends the batch's locked runs: the rest would find it busy
  // too. Each released scope drops to one conflict short of the locked path,
  // so its next claim publishes in a batch whose bounded gate wait queues
  // behind the holder. A scope that still loses its race there returns to the
  // locked path on that conflict, so it gets a locked attempt at least every
  // other claim, and each one fails only while another apply holds the gate.
  const busy: ClaimedScope[] = [];
  for (const scope of locked) {
    const result = busy.length
      ? GATE_BUSY
      : await runLocked(db, registry, reconciler, scope, options);
    if (result === GATE_BUSY) busy.push(scope);
    else outcomes.push(result);
  }
  if (busy.length) {
    await releaseClaims(
      repositoryQueries(db),
      busy,
      "unlock",
      // A waiting member retries within its own deadline.
      options.mode === "background" ? HOUSEHOLD_GATE_RETRY_MS : 0,
    );
    outcomes.push(
      ...busy.map(({ kind, key }) => outcome({ kind, key }, "conflict")),
    );
  }
  if (!loose.length) return outcomes;
  const computed = await computeBatch(
    repositoryQueries(db),
    registry,
    reconciler,
    loose.map((scope) => ({ kind: scope.kind, key: scope.key })),
    {
      db,
      locked: false,
      hideBaseline: options.hideBaseline ?? false,
      visit: ordinaryVisit(options, loose),
    },
  );
  return [
    ...outcomes,
    ...(await applyComputed(
      db,
      registry,
      reconciler,
      computed,
      loose,
      options,
    )),
  ];
}

/** A locked run that never got the gate; its caller releases it. */
const GATE_BUSY = Symbol("gate busy");

// Leave room under the background deadline for fences, output writes and gate admission.
const BACKGROUND_PUBLICATION_WEIGHT = 10_000;

function backgroundPublicationPages(computed: readonly Computed[]) {
  const weights = computed.map(
    ({ keys, desired }) =>
      keys.size +
      16 *
        ((desired?.records.length ?? 0) +
          (desired?.patches.length ?? 0) +
          (desired?.retired.length ?? 0) +
          (desired?.attachments?.length ?? 0) +
          (desired?.merges.length ?? 0) +
          (desired?.bindings.length ?? 0)),
  );
  if (
    weights.reduce((total, weight) => total + weight, 0) <=
    BACKGROUND_PUBLICATION_WEIGHT
  )
    return [];

  const parents = computed.map((_, index) => index);
  const rootOf = (index: number) => {
    while (parents[index] !== index) index = parents[index]!;
    return index;
  };
  const ownerByOutput = new Map<string, number>();
  const touch = (index: number, key: string) => {
    const previous = ownerByOutput.get(key);
    if (previous === undefined) ownerByOutput.set(key, index);
    else parents[rootOf(index)] = rootOf(previous);
  };
  for (const [
    index,
    { desired, owned, storedBindings },
  ] of computed.entries()) {
    if (!desired) continue;
    // A shared creation or attachment can be referenced by several scopes.
    for (const row of [
      ...desired.records,
      ...desired.patches,
      ...(desired.attachments ?? []),
    ])
      touch(index, rowKey(row.target.name, row.id));
    for (const row of owned)
      touch(index, rowKey(row.target.name, row.entityId));
    for (const entry of desired.merges) {
      touch(index, rowKey(entry.target.name, entry.survivor));
      touch(index, rowKey(entry.target.name, entry.absorbed));
    }
    for (const binding of [...storedBindings, ...desired.bindings])
      touch(index, bindingFactKey(binding.fact));
  }

  const components = new Map<number, number[]>();
  for (const index of computed.keys()) {
    const root = rootOf(index);
    const component = components.get(root) ?? [];
    component.push(index);
    components.set(root, component);
  }
  const pages: number[][] = [];
  let page: number[] = [];
  let weight = 0;
  for (const component of components.values()) {
    const next = component.reduce((total, index) => total + weights[index]!, 0);
    if (page.length && weight + next > BACKGROUND_PUBLICATION_WEIGHT) {
      pages.push(page);
      page = [];
      weight = 0;
    }
    page.push(...component);
    weight += next;
  }
  if (page.length) pages.push(page);
  return pages.length > 1 ? pages : [];
}

/**
 * Apply one coherent, bounded batch under one write gate and revision fence.
 * `claimed[i]` is `computed[i]`'s claim.
 */
export async function applyComputed(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  computed: readonly Computed[],
  claimed: readonly ClaimedScope[],
  options: ApplyOptions & { mode: WriteMode; proposals?: Proposals },
): Promise<Outcome[]> {
  if (!computed.length) return [];
  const proposals =
    options.proposals ??
    (await heldProposals(db, registry, reconciler, computed, options));
  const pending = computed.map((item, index) => ({
    computed: item,
    claim: claimed[index]!,
  }));
  const pageIndexes =
    options.mode === "background" && !repositoryParentDatabase(db)
      ? backgroundPublicationPages(computed)
      : [];
  if (!pageIndexes.length)
    return applyPage(db, registry, reconciler, pending, [], options, proposals);

  const pages = pageIndexes.map((page) => page.map((index) => pending[index]!));
  const outcomes = new Map<string, Outcome>();
  let transient: { cause: UnparsedError } | undefined;
  for (const [index, page] of pages.entries()) {
    const results = transient
      ? await settleTransientBatch(
          repositoryQueries(db),
          reconciler,
          page.map(({ claim }) => claim),
          transient.cause,
        )
      : await applyPage(
          db,
          registry,
          reconciler,
          page,
          pages.slice(index + 1).flat(),
          options,
          proposals,
        );
    for (const result of results) {
      outcomes.set(scopeId(result.scope), result);
      if (
        result.status === "failed" &&
        classifyWorkFailure(result.cause).kind === "transient"
      )
        transient = { cause: result.cause };
    }
  }
  return computed.map((item) => outcomes.get(scopeId(item.scope))!);
}

async function applyPage(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  page: readonly PendingPublication[],
  siblings: readonly PendingPublication[],
  options: ApplyOptions & { mode: WriteMode },
  proposals: Proposals,
): Promise<Outcome[]> {
  const computed = page.map((item) => item.computed);
  const claimed = page.map((item) => item.claim);
  let before: SiblingFences | undefined;
  let after: SiblingFences | undefined;
  try {
    const results = await repositoryTransactionDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      const lane = gateLaneFor(reconciler);
      await admitApply(q, {
        lane,
        mode: options.mode,
      });
      if (siblings.length) before = await siblingFences(q, siblings, lane);
      try {
        return await repositoryTransactionDatabase(tx, (nested) =>
          applyBatch(
            nested,
            registry,
            page,
            options,
            proposals,
            siblings.length
              ? async () => {
                  after = await siblingFences(
                    repositoryQueries(nested),
                    siblings,
                    lane,
                  );
                }
              : undefined,
          ),
        );
      } catch (error) {
        if (!isConflict(error)) throw error;
        after = undefined;
        await releaseClaims(q, claimed, "conflict");
        return computed.map((item) => conflictOutcome(item.scope, error));
      }
    });
    if (before && after) advanceSiblingFences(siblings, before, after);
    return results;
  } catch (error) {
    const { PiCohortEvidenceWait } =
      await import("~/server/db/pi-write-context");
    if (error instanceof PiCohortEvidenceWait) throw error;
    if (gateBusyAtAdmission(error)) {
      await releaseClaims(repositoryQueries(db), claimed, "busy");
      return computed.map((item) => conflictOutcome(item.scope, error));
    }
    if (isConflict(error)) {
      await releaseClaims(repositoryQueries(db), claimed, "conflict");
      return computed.map((item) => conflictOutcome(item.scope, error));
    }
    const failure = classifyWorkFailure(error, { publication: true });
    if (
      computed.length > 1 &&
      (failure.kind === "isolated" || failure.kind === "failed")
    ) {
      const isolated: Outcome[] = [];
      for (let i = 0; i < computed.length; i++)
        isolated.push(
          ...(await applyPage(
            db,
            registry,
            reconciler,
            [page[i]!],
            siblings,
            options,
            proposals,
          )),
        );
      return isolated;
    }
    const surfaced =
      failure.kind === "failed" || failure.kind === "isolated"
        ? new WorkTargetError(rawError(error), { cause: error })
        : error;
    return settleBatchFailure(db, reconciler, claimed, surfaced, options.mode);
  }
}

/**
 * The fallback after three conflicts: take the gate, then load with each
 * key's revision read behind it, lock the dirty row, compute and apply, all in
 * one bounded transaction. Producer calls never happen here: a missing answer
 * is filed as an ask.
 */
async function runLocked(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  claimed: ClaimedScope,
  options: ApplyOptions & { mode: WriteMode; hideBaseline?: boolean },
): Promise<Outcome | typeof GATE_BUSY> {
  const scope = { kind: claimed.kind, key: claimed.key };
  const [prepared] = await computeBatch(
    repositoryQueries(db),
    registry,
    reconciler,
    [scope],
    {
      db,
      locked: false,
      hideBaseline: options.hideBaseline ?? false,
      visit: ordinaryVisit(options, [claimed]),
    },
  );
  const proposals = await heldProposals(
    db,
    registry,
    reconciler,
    [prepared!],
    options,
  );
  try {
    const traced = await withTrace(
      "kernel.scope.locked_retry",
      async (span) => {
        span.setAttribute("kernel.scope.kind", scope.kind);
        span.setAttribute("kernel.scope.mode", options.mode);
        let phase = "begin";
        let started = performance.now();
        const advance = (next: string) => {
          const now = performance.now();
          span.setAttribute(`kernel.scope.phase.${phase}_ms`, now - started);
          phase = next;
          started = now;
        };
        try {
          const result = await repositoryTransactionDatabase(db, async (tx) => {
            const q = repositoryQueries(tx);
            const lane = gateLaneFor(reconciler);
            advance("gate");
            await admitApply(q, {
              lane,
              mode: options.mode,
              nonblockingGate: options.mode === "background",
            });
            advance("revisions");
            const memberships = await relatedMemberships(
              tx,
              registry,
              indexChanges([prepared!], options),
            );
            // Every requested key, 0 when absent: a key the reload needs
            // outside this set is a newly needed key.
            const lockedRevisions = await readGatedKeyRevs(
              q,
              [
                ...new Set([
                  ...prepared!.keys.keys(),
                  ...plannedKeys([prepared!], options, registry),
                  ...membershipKeys(memberships, false),
                  ...(await mergeOutputKeys(q, [prepared!], options)),
                ]),
              ].sort(),
              lane,
            );
            advance("compute");
            const [computed] = await computeBatch(
              q,
              registry,
              reconciler,
              [scope],
              {
                db: tx,
                locked: true,
                lockedRevisions,
                visit: ordinaryVisit(options, [claimed]),
                hideBaseline: options.hideBaseline ?? false,
              },
            );
            if (computed!.error !== null) throw computed!.error;
            advance("verify");
            const currentMemberships = await relatedMemberships(
              tx,
              registry,
              indexChanges([computed!], options),
            );
            if (
              [
                ...plannedKeys([computed!], options, registry),
                ...membershipKeys(currentMemberships, false),
              ].some((key) => !lockedRevisions.has(key))
            )
              throw new LockedReadChangedError();
            const [current] = decodeRows(
              await q.execute(
                sql`SELECT seq FROM "ScopeDirty" WHERE "scopeKind"=${scope.kind} AND "scopeKey"=${scope.key}`,
              ),
              z.object({ seq: int8 }),
            );
            advance("publish");
            const result = await applyOne(
              tx,
              registry,
              computed!,
              { ...claimed, seq: current?.seq ?? claimed.seq },
              options,
              proposals,
            );
            advance("commit");
            return result;
          });
          span.setAttribute("kernel.scope.outcome", result.status);
          return { result };
        } catch (error) {
          span.setAttribute("kernel.scope.failure_phase", phase);
          span.setAttribute(
            "kernel.scope.outcome",
            gateBusyAtAdmission(error)
              ? "gate_busy"
              : isConflict(error)
                ? "conflict"
                : "error",
          );
          const code = findPgError(error)?.code;
          if (code) span.setAttribute("kernel.scope.sqlstate", code);
          // Keep errors handled by the retry path out of the span's raw payload.
          return { error };
        } finally {
          advance("finished");
        }
      },
    );
    if ("error" in traced) throw traced.error;
    return traced.result;
  } catch (error) {
    if (gateBusyAtAdmission(error)) return GATE_BUSY;
    if (isConflict(error) || error instanceof HouseholdWriteBusyError) {
      // A busy error raised after admission retries this one scope after
      // other applies, counted as the lost race it is.
      await releaseClaims(
        repositoryQueries(db),
        [claimed],
        "conflict",
        error instanceof HouseholdWriteBusyError ? HOUSEHOLD_GATE_RETRY_MS : 0,
      );
      return outcome(scope, "conflict");
    }
    const [failed] = await settleBatchFailure(
      db,
      reconciler,
      [claimed],
      error,
      options.mode,
    );
    return failed!;
  }
}
