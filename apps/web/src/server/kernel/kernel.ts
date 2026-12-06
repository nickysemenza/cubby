/**
 * One kernel bound to one registry. Production binds the explicit module
 * list in `modules.ts`, loaded on first use so domain modules can import the
 * kernel's declarations without a cycle; tests bind their own modules.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  FIELDS_SCOPE,
  QUALITY_SCOPE,
  recordScopeKey,
  type MachineryCapability,
} from "@cubby/schemas/kernel/capability";
import type { Machinery } from "@cubby/schemas/kernel/machinery";
import type { NeedsYouPage, RunWork } from "@cubby/schemas/kernel/work";
import { getTableName, inArray } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db/database";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { registerOwnedColumns } from "~/server/db/owned-columns";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";

import { append } from "./append";
import { withAsk, type AskWaiters } from "./ask";
import { decide, type DecisionWriters } from "./decide";
import type {
  AskKind,
  ColumnRef,
  ColumnValues,
  DecisionInput,
  DecisionRef,
  DomainModule,
  EvidenceRow,
  FactRef,
  Key,
  Outcome,
  Pass,
  ScopeRef,
} from "./define";
import { markDirty, replaceFactKeys, type DirtiedScopes } from "./dirty";
import {
  approveDrift,
  approveReviewedDrift,
  previewDrift,
  type ApproveReviewedDriftOptions,
  type ReviewedDrift,
  type ApprovalOutcome,
  type ReviewedApproval,
} from "./drift";
import { enterHouseholdGate, householdWrite } from "./gate";
import { mergeRecords, type MergeVerdict } from "./identity";
import { membershipKeys, reindexRows, relatedMemberships } from "./index-keys";
import { rowKey, tableKey, columnKey } from "./keys";
import { machinery } from "./machinery";
import {
  scheduleMachineryPass,
  type ScheduleMachineryPassOptions,
} from "./pass";
import { loadMachineryRows, type MachineryListRow } from "./projection";
import { idColumn } from "./reads";
import {
  buildRegistry,
  ownedColumns,
  validateReviewDeclarations,
  type KernelRegistry,
} from "./registry";
import { repointOwnedReference, type OwnedReferenceRepoint } from "./repoint";
import { reconcileNow, runKernel, type KernelRun } from "./runner";
import { wakeAfterCommit } from "./wake";
import { readNeedsYou, readRunWork, type NeedsYouOptions } from "./work";

export type Kernel = {
  readonly registry: KernelRegistry;
  machineryCapability(entity: string): MachineryCapability | null;
  needsYou(db: Database, options?: NeedsYouOptions): Promise<NeedsYouPage>;
  runWork(db: Database, runId: string): Promise<RunWork>;
  append(
    db: Database,
    rows: readonly EvidenceRow[],
    options?: { runId?: string | null; changedKeys?: readonly string[] },
  ): Promise<FactRef[]>;
  decide(
    db: Database,
    actor: ActorContext,
    decisions: readonly DecisionInput[],
    writers?: DecisionWriters,
  ): Promise<DecisionRef[]>;
  reconcileNow(
    db: Database,
    scopes: readonly ScopeRef[],
    options?: {
      waitMs?: number;
      runId?: string;
      sweep?: boolean;
      followUp?: boolean;
      revive?: ActorContext;
    },
  ): Promise<Outcome[]>;
  machinery(
    db: Database,
    viewer: ActorContext,
    ref: { entity: string; id: string },
    options?: { field?: string },
  ): Promise<Machinery>;
  withAsk<I, O>(
    db: Database,
    kind: AskKind<I, O>,
    input: I,
    options?: AskWaiters,
  ): Promise<O>;
  /**
   * Emit keys for an entity writer's authored or catalog columns that some
   * reconciler reads, inside the writer's transaction. The shared entity
   * writers call it; a `created` record also starts its `fields` and
   * `quality` scopes.
   */
  emitWrites(
    db: Database,
    write: {
      table: PgTable | string;
      ids: readonly string[];
      columns: readonly string[];
      discovers?: readonly ScopeRef[];
      entity?: string;
      created?: boolean;
      /**
       * The written rows' values before the write, for a writer that can
       * report them: their read-index memberships are raised too, whether or
       * not a stored membership exists.
       */
      before?: readonly ColumnValues[];
      /**
       * Every written row's complete current values (a `returning()` of all
       * columns with no later write), so they are not read again.
       */
      after?: readonly ColumnValues[];
    },
  ): Promise<number>;
  /** Raise derived keys under the household write gate the caller holds. */
  raiseKeys(
    q: Pick<RepositoryQueryClient, "execute">,
    keys: readonly Key[],
    reason: string,
  ): Promise<DirtiedScopes>;
  /**
   * Take the household write gate before an authored writer locks the rows
   * its `emitWrites` will key: kernel locks follow the gate, so a writer that
   * held a row while waiting for the gate could deadlock a gated apply.
   */
  lockWrites(
    db: Database,
    write: {
      table: PgTable | string;
      ids: readonly string[];
      columns: readonly string[];
    },
  ): Promise<void>;
  /**
   * Merge two records outside a reconcile (a member's `same`, or the money
   * lane's proven match) under the household write gate, settling ownership
   * and dirtying every affected scope.
   */
  merge(
    db: Database,
    merge: {
      target: ColumnRef;
      a: string;
      b: string;
      basis: "proof" | "decision";
      keepId?: string;
      actor?: ActorContext;
    },
  ): Promise<MergeVerdict>;
  approveDrift(
    db: Database,
    actor: ActorContext,
    scope: ScopeRef,
    proposalHash: string,
  ): Promise<ApprovalOutcome>;
  approveReviewedDrift(
    db: Database,
    actor: ActorContext,
    reviewed: readonly ReviewedDrift[],
    group: boolean,
    keepRecorded?: boolean,
    options?: ApproveReviewedDriftOptions,
  ): Promise<ReviewedApproval>;
  previewDrift: (
    ...args: [Database, ScopeRef, string, string | null, boolean]
  ) => ReturnType<typeof previewDrift>;
  scheduleMachineryPass(
    db: Database,
    pass: Pass,
    options?: ScheduleMachineryPassOptions,
  ): Promise<boolean>;
  repointOwnedReference(
    tx: Database,
    request: OwnedReferenceRepoint,
  ): Promise<number>;
  /** The batched list binding: stage, actor, first gap and ETA for a page. */
  listRows(
    db: Database,
    capability: MachineryCapability,
    ids: readonly string[],
  ): Promise<Map<string, MachineryListRow>>;
  /** Run due kernel work within a time budget; returns units run. */
  run(db: Database, options: { budgetMs: number }): Promise<KernelRun>;
};

export function createKernel(modules: readonly DomainModule[]): Kernel {
  const bound = buildRegistry(modules);
  const readsColumns = (name: string, columns: readonly string[]) =>
    bound
      .readers(name)
      .some((reader) =>
        reader.columns.some((column) => columns.includes(column)),
      );
  return {
    registry: bound,
    machineryCapability: (entity) => bound.machinery.get(entity) ?? null,
    needsYou: (db, options) => readNeedsYou(db, bound, options),
    runWork: (db, runId) => readRunWork(db, bound, runId),
    append: (db, rows, options) => append(db, bound, rows, options),
    async decide(db, actor, decisions, writers) {
      const moneyEntities = new Set(
        [...bound.reconcilers.values()]
          .filter((reconciler) => reconciler.lane === "money")
          .flatMap((reconciler) =>
            reconciler.writes.map((target) => target.entity ?? target.name),
          ),
      );
      const removesMoney = decisions.some(
        (decision) =>
          decision.channel === "rejection" &&
          decision.kind === "reject" &&
          moneyEntities.has(
            decision.subject.slice(0, decision.subject.indexOf(":")),
          ),
      );
      const refs = removesMoney
        ? await householdWrite(db, (tx) =>
            decide(tx, bound, actor, decisions, writers),
          )
        : await decide(db, bound, actor, decisions, writers);
      return refs;
    },
    reconcileNow: (db, scopes, options) =>
      reconcileNow(db, bound, scopes, options),
    machinery: (db, viewer, ref, options) =>
      machinery(db, bound, viewer, ref, options),
    withAsk: (db, kind, input, options) =>
      withAsk(db, bound, kind, input, options),
    raiseKeys: (q, keys, reason) =>
      keys.length
        ? markDirty(q, bound, { keys: [...new Set(keys)], reason })
        : Promise.resolve({ count: 0, routine: false }),
    async lockWrites(db, write) {
      if (write.ids.length) await enterHouseholdGate(db);
    },
    async emitWrites(db, write) {
      const { recordPiWrites } = await import("~/server/db/pi-write-context");
      await recordPiWrites(db, write.ids);
      const name =
        typeof write.table === "string"
          ? write.table
          : getTableName(write.table);
      if (
        write.ids.length &&
        bound.passes.has("derived.snapshot") &&
        (write.created || write.columns.length)
      ) {
        const { requestSnapshotForWrite } =
          await import("~/server/generic/derived/repo/rebuild");
        const before = new Map(
          (write.before ?? []).map((row) => [String(row.id), row]),
        );
        const changed =
          write.after?.length &&
          write.after.length === write.ids.length &&
          before.size === write.ids.length
            ? write.columns.filter((column) =>
                write.after!.some((row) => {
                  const old = before.get(String(row.id));
                  return (
                    !old ||
                    !(column in old) ||
                    !(column in row) ||
                    !Object.is(old[column], row[column])
                  );
                }),
              )
            : write.columns;
        if (write.created || changed.length) {
          await requestSnapshotForWrite(
            db,
            name,
            changed,
            !!write.created,
            (tx) => wakeAfterCommit(tx, { routine: true }),
          );
          const { searchableEntitySchema } =
            await import("@cubby/schemas/search");
          const searchable = write.entity
            ? searchableEntitySchema.safeParse(write.entity)
            : null;
          const needsRecipeTotalsCatchUp =
            name === "Recipe" ||
            name === "RecipeSection" ||
            name === "RecipeSectionIngredient";
          if (searchable?.success || needsRecipeTotalsCatchUp) {
            const { requestDerivedCatchUp } =
              await import("~/server/generic/derived/repo/rebuild");
            const dirtySearchRefs =
              searchable?.success && !write.created && write.ids.length <= 20
                ? write.ids.map((entityId) => ({
                    entityKind: searchable.data,
                    entityId,
                  }))
                : undefined;
            await requestDerivedCatchUp(db, { dirtySearchRefs });
          }
        }
      }
      const read = readsColumns(name, write.columns);
      const capability = write.entity
        ? bound.machinery.get(write.entity)
        : undefined;
      const started: ScopeRef[] =
        write.created && capability && write.entity
          ? write.ids.flatMap((id) => [
              ...(capability.fields
                ? [
                    {
                      kind: FIELDS_SCOPE,
                      key: recordScopeKey(write.entity!, id),
                    },
                  ]
                : []),
              ...(capability.quality
                ? [
                    {
                      kind: QUALITY_SCOPE,
                      key: recordScopeKey(write.entity!, id),
                    },
                  ]
                : []),
            ])
          : [];
      const discovers = [...(write.discovers ?? []), ...started];
      const evidenceKeys: string[] = [];
      // One read of the written rows serves every evidence kind and index of
      // the table: nothing below writes them.
      let written: Promise<ColumnValues[]> | undefined = write.after
        ? Promise.resolve([...write.after])
        : undefined;
      const writtenRows = (table: PgTable) =>
        (written ??= repositoryQueries(db)
          .select()
          .from(table)
          .where(inArray(idColumn(table), [...write.ids])));
      for (const evidence of bound.evidence.values()) {
        if (getTableName(evidence.table) !== name || !write.ids.length)
          continue;
        const q = repositoryQueries(db);
        const rows = await writtenRows(evidence.table);
        const indexed = rows.map((row) => {
          // SAFETY: selected from this evidence kind's own table.
          const typed = row as Parameters<typeof evidence.keys>[0];
          discovers.push(...evidence.discovers(typed));
          return {
            kind: evidence.kind,
            id: String(row.id),
            keys: evidence.keys(typed),
          };
        });
        evidenceKeys.push(
          ...(await replaceFactKeys(q, evidence.kind, write.ids, indexed)),
          ...indexed.flatMap((row) => row.keys),
        );
      }
      const indexed =
        (bound.indexes.get(name) ?? []).find((index) => !index.related)
          ?.table ??
        [...bound.indexes.values()]
          .flat()
          .flatMap((index) => index.related?.tables ?? [])
          .find((table) => getTableName(table) === name);
      if (indexed && write.ids.length) {
        const rows = await writtenRows(indexed);
        const before = new Map(
          (write.before ?? []).map((row) => [String(row.id), row]),
        );
        const present = new Set(rows.map((row) => String(row.id)));
        const changes = [
          ...rows.map((row) => ({
            table: name,
            columns: write.columns,
            id: String(row.id),
            before: before.get(String(row.id)) ?? null,
            after: row,
          })),
          ...[...before.values()]
            .filter((row) => !present.has(String(row.id)))
            .map((row) => ({
              table: name,
              columns: write.columns,
              id: String(row.id),
              before: row,
              after: null,
            })),
        ];
        evidenceKeys.push(
          ...(await reindexRows(
            repositoryQueries(db),
            bound,
            name,
            write.ids,
            rows,
            write.before,
          )),
          ...membershipKeys(
            await relatedMemberships(
              db,
              bound,
              changes.filter((change) => !change.before),
            ),
            true,
          ),
          // An authored writer reports after its write, so a joined
          // predicate's membership reads the graph after it: a row that left
          // the predicate (it or a joined row updated, soft- or hard-deleted)
          // no longer matches. A row with a before image raises every value
          // it joined before or after, whether or not it matched.
          ...membershipKeys(
            await relatedMemberships(
              db,
              bound,
              changes.filter((change) => change.before),
            ),
            false,
          ),
        );
      }
      if (!read && !discovers.length && !evidenceKeys.length) return 0;
      const dirtied = await markDirty(repositoryQueries(db), bound, {
        keys: [
          ...new Set([
            ...evidenceKeys,
            ...(read
              ? [
                  tableKey(name),
                  ...write.columns.map((column) => columnKey(name, column)),
                  ...write.ids.map((id) => rowKey(name, id)),
                ]
              : []),
          ]),
        ],
        discovers,
        reason: `write:${name}`,
      });
      if (dirtied.count) await wakeAfterCommit(db, dirtied);
      return dirtied.count;
    },
    merge: (db, merge) =>
      householdWrite(
        db,
        async (tx) => {
          const verdict = await withKernelApply(null, () =>
            mergeRecords(tx, bound, merge),
          );
          if (verdict.merged) {
            const dirtied = await markDirty(repositoryQueries(tx), bound, {
              keys: verdict.keys,
              discovers: verdict.scopes,
              reason: "merge",
              routine: false,
            });
            if (dirtied.count) await wakeAfterCommit(tx, dirtied);
          }
          return verdict;
        },
        { mode: "member" },
      ),
    approveDrift: (db, actor, scope, proposalHash) =>
      approveDrift(db, bound, actor, scope, proposalHash),
    approveReviewedDrift: (
      db,
      actor,
      reviewed,
      group,
      keepRecorded?: boolean,
      options?: ApproveReviewedDriftOptions,
    ) =>
      approveReviewedDrift(
        db,
        bound,
        actor,
        reviewed,
        group,
        keepRecorded,
        options,
      ),
    previewDrift: (db, scope, proposalHash, memberPartyId, group) =>
      previewDrift(db, bound, scope, proposalHash, memberPartyId, group),
    scheduleMachineryPass,
    repointOwnedReference: (tx, request) =>
      [...bound.reconcilers.values()].some(
        (reconciler) =>
          reconciler.lane === "money" &&
          reconciler.writes.some(
            (target) =>
              target.table === request.table &&
              target.columns.includes(request.column),
          ),
      )
        ? householdWrite(tx, (gated) =>
            repointOwnedReference(gated, bound, request),
          )
        : repointOwnedReference(tx, bound, request),
    listRows: (db, capability, ids) =>
      loadMachineryRows(db, bound, capability, ids),
    run: (db, options) => runKernel(db, bound, options),
  };
}

let production: Promise<Kernel> | null = null;

/** The production kernel over every module in `modules.ts`. */
export function productionKernel(): Promise<Kernel> {
  // A failed load is retried by the next caller instead of cached.
  production ??= import("./modules")
    .then(({ KERNEL_MODULES }) => {
      const kernel = createKernel(KERNEL_MODULES);
      validateReviewDeclarations([...kernel.registry.reconcilers.values()]);
      registerOwnedColumns(ownedColumns(kernel.registry));
      return kernel;
    })
    .catch((error: unknown) => {
      production = null;
      throw error;
    });
  return production;
}
