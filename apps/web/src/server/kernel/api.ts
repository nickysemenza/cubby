/**
 * The kernel's one entry module (ADR 0029 section 3). Domain modules import
 * the declarations; repositories, commands, imports and MCP tools call the
 * runtime functions, which run against the production module list.
 */
import type { ActorContext } from "@cubby/schemas/context";
import type { MachineryCapability } from "@cubby/schemas/kernel/capability";
import { type Machinery } from "@cubby/schemas/kernel/machinery";
import { kernelGapKind } from "@cubby/schemas/kernel/stage";
import type { NeedsYouPage, RunWork } from "@cubby/schemas/kernel/work";
import { sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";

import type { AskWaiters } from "./ask";
export { retireObsoleteAsks, withAskDbLimiter } from "./ask";
import { memberAskRetryGaps } from "./ask-retry-publication";
import { MAX_SCOPE_ATTEMPTS, cancelClaimable } from "./claim";
import { computeBatch } from "./compute";
import type { DecisionWriters } from "./decide";
import type { DecisionInForce, Desired } from "./define";
import type {
  AskKind,
  ColumnRef,
  ColumnValues,
  DecisionInput,
  DecisionRef,
  EvidenceRow,
  FactRef,
  Key,
  MachineryPass,
  Outcome,
  ScopeRef,
} from "./define";
import type { MergeVerdict } from "./identity";
import { productionKernel, type Kernel } from "./kernel";
import type { ScheduleMachineryPassOptions } from "./pass";
import type { MachineryListRow } from "./projection";
import type { OwnedReferenceRepoint } from "./repoint";
import type { KernelRun } from "./runner";
import { wakeAfterCommit } from "./wake";
import {
  countNeedsYou as countNeedsYouOnRegistry,
  readRunAskSummary,
  type NeedsYouOptions,
  type RunAskSummary,
} from "./work";
export {
  checkWorkItemConsistency,
  rebuildWorkItems,
  syncWorkItemsForScopes,
  workItemConsumers,
  type WorkItemConsistencyReport,
} from "~/server/kernel/work-item-projection";

export {
  defineAsk,
  defineEvidence,
  defineModule,
  definePass,
  defineReconciler,
  evidenceRow,
  source,
  writes,
  type AskKind,
  type Binding,
  type Claim,
  type ClaimLimit,
  type ColumnRef,
  type AnsweredValue,
  type DecisionInForce,
  type DecisionInput,
  type DecisionRef,
  type Desired,
  type Disposition,
  type DomainModule,
  type DriftPolicy,
  type EvidenceKind,
  type EvidenceRow,
  type FactRef,
  type GapOptions,
  type Key,
  type MachineryPass,
  type MachineryPassClaim,
  type MergePort,
  type Missing,
  type Outcome,
  type Pass,
  type PassResult,
  type Produced,
  type ProduceContext,
  type Pure,
  type Reconciler,
  type RemovePort,
  type ScopeRef,
  type SourceRef,
} from "./define";
export {
  checkPassPageTime,
  limitPassPageTransaction,
  PassPageBudgetError,
  rethrowPassPageControl,
  runClaimedPages,
  runDispatchedPass,
  withPassPageTransaction,
  type DispatchedPassTarget,
  type PassPageTransaction,
  type ScheduleMachineryPassOptions,
} from "./pass";
export type { DecisionWriters, StoredDecision } from "./decide";
export {
  knownScopeKeys,
  recordOwners,
  rowRule,
  uuidValues,
  valuesAsScopeKeys,
  type DependentRule,
  type Dependents,
} from "./dependents";
export { isDriftGap } from "./held-gap";
export { ASK_OUTCOME_FIELD, askSubject } from "./ask-gap";
export type { Reads, ScopeReads } from "./reads";
export { effectiveBindings } from "./reads";
export { bindingWrites, bindingWritesFor } from "./registry";
export {
  readAskAnswer,
  registerUnknownAskWait,
  AskAbandonedError,
  AskExhaustedError,
  AskRejectedError,
  AskUnknownError,
  type AskWaiters,
} from "./ask";
export {
  enterHouseholdGate,
  entityGateLane,
  householdWrite,
  HouseholdWriteBusyError,
} from "./gate";
export { OwnedColumnWriteError } from "~/server/db/owned-columns";
export {
  entityMerge,
  policyRemoval,
  resolveForRead,
  resolveForWrite,
  type MergeVerdict,
} from "./identity";
export {
  columnKey,
  decisionKey,
  driftSubject,
  hashCanonical,
  indexKey,
  ownerKey,
  recordIdentity,
  recordSubject,
  rowKey,
  scopeOwnerKey,
} from "./keys";
export {
  MACHINERY_DONE,
  machineryActorSql,
  machineryListFields,
  machineryStageSql,
  type MachineryListRow,
} from "./projection";
export { createKernel, type Kernel } from "./kernel";

/** The Work queue's non-member kernel candidates. */
export async function scopeGapRecords(
  memberPartyId: string | null,
  selectedCause?: { reconciler?: string; gapKind?: string; workClass?: string },
  options?: {
    record?: { entity: string; shortcode: string };
    workClass?: import("@cubby/schemas/kernel/stage").GapWorkClass;
  },
): Promise<import("drizzle-orm").SQL> {
  const { scopeGapRecordsSql } = await import("./work");
  const { registry } = await productionKernel();
  return scopeGapRecordsSql(registry, {
    excludePublishedQuality: true,
    selectedCause,
    retryMemberPartyId: memberPartyId,
    ...(options?.workClass ? { workClass: options.workClass } : {}),
    ...(options?.record
      ? {
          record: options.record,
          entities: [options.record.entity],
        }
      : {}),
  });
}

/** Discover non-member kernel causes from the maintained `WorkItem` index. */
export async function listWorkCauseKeys(
  db: Database,
  memberPartyId: string | null,
) {
  const { rows } = await repositoryQueries(db).execute<{
    reconciler: string;
    gapKind: string;
  }>(sql`
    SELECT DISTINCT w."scopeKind" AS reconciler, w."gapKind"
    FROM "WorkItem" w
    WHERE NOT w."isPublishedQuality"
      AND NOT w."isWorkKey"
      AND (NOT w."memberScoped" OR w."memberPartyId" = ${memberPartyId}::uuid)
    UNION
    SELECT 'quality', ${kernelGapKind.enum.evidence}::text
    UNION
    SELECT DISTINCT gap->>'feature', gap->>'kind' FROM (${memberAskRetryGaps(memberPartyId)}) retry
    UNION
    SELECT d."scopeKind", ${kernelGapKind.enum.decision}::text
    FROM "ScopeDirty" d JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
    WHERE d.attempts > ${MAX_SCOPE_ATTEMPTS} AND s."errorClass" = 'isolated'
      AND s."mergedIntoKey" IS NULL AND (NOT starts_with(d."scopeKey", 'work:')
        OR (d."scopeKind" = 'bankEvent' AND starts_with(d."scopeKey", 'work:payment-notice:') AND EXISTS (
          SELECT 1 FROM "Email" e WHERE d."scopeKey" = 'work:payment-notice:' || e.id::text
            AND ${notDeleted("e")} AND e."ledgerPartyId" = ${memberPartyId}::uuid
        )))
    ORDER BY 1, 2
  `);
  return z
    .array(z.object({ reconciler: z.string(), gapKind: kernelGapKind }))
    .parse(rows);
}

/** Append evidence rows; returns the facts inserted (a duplicate inserts nothing). */
export async function append(
  db: Database,
  rows: readonly EvidenceRow[],
  options?: { runId?: string | null; changedKeys?: readonly string[] },
): Promise<FactRef[]> {
  return (await productionKernel()).append(db, rows, options);
}

/** Record decisions; a field decision on an authored entity runs `writers.field` in the same transaction. */
export async function decide(
  db: Database,
  actor: ActorContext,
  decisions: readonly DecisionInput[],
  writers?: DecisionWriters,
): Promise<DecisionRef[]> {
  return (await productionKernel()).decide(db, actor, decisions, writers);
}

/** Run scopes now for a waiting member, with the 2 s member lock timeout. */
export async function reconcileNow(
  db: Database,
  scopes: readonly ScopeRef[],
  options?: {
    waitMs?: number;
    runId?: string;
    sweep?: boolean;
    followUp?: boolean;
    revive?: ActorContext;
  },
): Promise<Outcome[]> {
  return (await productionKernel()).reconcileNow(db, scopes, options);
}

/** Automated Sweeps leave a scope's existing retry deadline to the runner. */
export async function scopeCoolingDown(db: Database, scope: ScopeRef) {
  const { rows } = await repositoryQueries(db).execute<{ cooling: number }>(sql`
    SELECT 1 AS cooling FROM "ScopeDirty"
    WHERE "scopeKind" = ${scope.kind} AND "scopeKey" = ${scope.key}
      AND attempts >= ${MAX_SCOPE_ATTEMPTS} AND "availableAt" > now()
  `);
  return rows.length !== 0;
}

/** Inspect a scope's normal pure result and pending hosted calls without filing work or applying writes. */
export async function inspectScopes(
  db: Database,
  kind: string,
  keys: readonly string[],
  assignments: ReadonlyMap<
    string,
    ReadonlyMap<string, DecisionInForce>
  > = new Map(),
): Promise<{ key: string; desired: Desired; hosted: Desired["asks"] }[]> {
  const { registry } = await productionKernel();
  const reconciler = registry.reconcilers.get(kind);
  if (!reconciler) throw new Error(`Unknown scope ${kind}`);
  const hosted = new Map<Desired, Desired["asks"]>();
  const inspected = await computeBatch(
    repositoryQueries(db),
    registry,
    {
      ...reconciler,
      reconcile(input, c) {
        const calls: { kind: AskKind; input: unknown }[] = [];
        const desired = reconciler.reconcile(input, {
          ...c,
          decision(channel, subject, slot) {
            return (
              (channel === "assignment" && slot
                ? assignments.get(subject)?.get(slot)
                : undefined) ?? c.decision(channel, subject, slot)
            );
          },
          answer(ask, value, options) {
            const result = c.answer(ask, value, options);
            if (ask.hosted && result.status === "missing")
              calls.push({ kind: ask, input: value });
            return result;
          },
        });
        hosted.set(desired, calls);
        return desired;
      },
    },
    keys.map((key) => ({ kind, key })),
    { db, locked: false, hideBaseline: false },
  );
  return inspected.map((row) => {
    if (!row.desired || row.error)
      throw row.error ?? new Error("Missing inspected scope");
    return {
      key: row.scope.key,
      desired: row.desired,
      hosted: hosted.get(row.desired) ?? [],
    };
  });
}

/** A record's machinery from one snapshot, checked against the viewer. */
export async function machinery(
  db: Database,
  viewer: ActorContext,
  ref: { entity: string; id: string },
  options?: { field?: string },
): Promise<Machinery> {
  return (await productionKernel()).machinery(db, viewer, ref, options);
}

export async function withAsk<I, O>(
  db: Database,
  kind: AskKind<I, O>,
  input: I,
  options?: AskWaiters,
): Promise<O> {
  return (await productionKernel()).withAsk(db, kind, input, options);
}

/**
 * Emit keys for authored or catalog columns a reconciler reads, inside the
 * writer's transaction. The shared entity writers call this themselves.
 */
export async function emitWrites(
  db: Database,
  write: {
    table: PgTable | string;
    ids: readonly string[];
    columns: readonly string[];
    discovers?: readonly ScopeRef[];
    entity?: string;
    created?: boolean;
    before?: readonly ColumnValues[];
    after?: readonly ColumnValues[];
  },
): Promise<number> {
  return (await productionKernel()).emitWrites(db, write);
}

/**
 * Raise keys a writer derived from rows it changed, dirtying the scopes that
 * read them and waking the runner after commit when it dirtied one. The
 * transaction already holds the household write gate.
 */
export async function raiseKeys(
  db: RepositoryQueryInput,
  keys: readonly Key[],
  reason: string,
): Promise<number> {
  const dirtied = await (
    await productionKernel()
  ).raiseKeys(repositoryQueries(db), keys, reason);
  if (dirtied.count) await wakeAfterCommit(db, dirtied);
  return dirtied.count;
}

/** Take the household write gate before a writer locks the rows `emitWrites` will key. */
export async function lockWrites(
  db: Database,
  write: {
    table: PgTable | string;
    ids: readonly string[];
    columns: readonly string[];
  },
): Promise<void> {
  return (await productionKernel()).lockWrites(db, write);
}

/** Merge two records under the write gate, settling which scope owns the survivor. */
export async function merge(
  db: Database,
  request: {
    target: ColumnRef;
    a: string;
    b: string;
    basis: "proof" | "decision";
    keepId?: string;
    actor?: ActorContext;
  },
): Promise<MergeVerdict> {
  return (await productionKernel()).merge(db, request);
}

export {
  DEFAULT_APPROVE_DRIFT_BUDGET_MS,
  DEFAULT_APPROVE_DRIFT_LIMIT,
  reviewedDrift,
} from "./drift";
export async function previewDrift(
  ...args: Parameters<Kernel["previewDrift"]>
) {
  return (await productionKernel()).previewDrift(...args);
}

export async function approveReviewedDrift(
  ...args: Parameters<Kernel["approveReviewedDrift"]>
) {
  return (await productionKernel()).approveReviewedDrift(...args);
}

/** Schedule a machinery pass in HouseholdMachineryDO after commit and return whether it is live. */
export async function scheduleMachineryPass(
  db: Database,
  pass: MachineryPass | string,
  options?: ScheduleMachineryPassOptions,
): Promise<boolean> {
  const kernel = await productionKernel();
  const registered =
    typeof pass === "string" ? kernel.registry.passes.get(pass) : pass;
  if (!registered) throw new Error(`Unknown pass ${pass}`);
  return kernel.scheduleMachineryPass(db, registered, options);
}

/** The batched list binding for one entity's page of records. */
export async function loadMachineryRows(
  db: Database,
  capability: MachineryCapability,
  ids: readonly string[],
): Promise<Map<string, MachineryListRow>> {
  return (await productionKernel()).listRows(db, capability, ids);
}

/** Request cancellation of an ask or a pass; a live holder stops at its next renewal or fence. */
export async function cancelWork(
  db: Database,
  target:
    | { table: "Ask"; id: string }
    | { table: "Pass"; name: string; key: string },
): Promise<void> {
  if (target.table === "Pass") {
    const { cancelMachineryPassRpc } =
      await import("~/server/machinery/client");
    await cancelMachineryPassRpc(target.name, target.key);
    return;
  }
  await cancelClaimable(repositoryQueries(db), target);
}

/** Run due kernel work within the queue or cron time budget. */
export async function runProductionKernel(
  db: Database,
  options: { budgetMs: number },
): Promise<KernelRun> {
  return (await productionKernel()).run(db, options);
}

/** Repoint a reconciler-owned foreign key inside a merge/removal policy transaction. */
export async function repointOwnedReference(
  tx: Database,
  request: OwnedReferenceRepoint,
): Promise<number> {
  return (await productionKernel()).repointOwnedReference(tx, request);
}
export type { OwnedReferenceRepoint } from "./repoint";

/** The registered owner of a column property, or null for an authored column. */
export async function columnOwner(
  table: PgTable,
  column: string,
): Promise<string | null> {
  const kernel = await productionKernel();
  return (
    [...kernel.registry.reconcilers.values()].find((reconciler) =>
      reconciler.writes.some(
        (target) => target.table === table && target.columns.includes(column),
      ),
    )?.scope ?? null
  );
}

/** A registered entity's machinery capability, or null when it has none. */
export async function machineryCapability(
  entity: string,
): Promise<MachineryCapability | null> {
  return (await productionKernel()).machineryCapability(entity);
}

/** Fast Needs-you count for the authenticated member (used by `workQueue.status`). */
export async function countNeedsYou(
  db: Database,
  memberPartyId: string | null = null,
): Promise<number> {
  const { registry } = await productionKernel();
  if (!memberPartyId)
    return countNeedsYouOnRegistry(db, registry, { memberPartyId });
  const { retainedOrderIdentityOffers } =
    await import("~/server/domains/purchase-import/repo/reconciliation-publication");
  const offers = await retainedOrderIdentityOffers(db, memberPartyId);
  return countNeedsYouOnRegistry(db, registry, {
    memberPartyId,
    additional: offers,
  });
}

/** Public records awaiting a member's input, oldest first. */
export async function needsYou(
  db: Database,
  options?: NeedsYouOptions,
): Promise<NeedsYouPage> {
  const partyId = options?.memberPartyId;
  if (
    !partyId ||
    (options.actor && options.actor !== "you") ||
    (options.entities && !options.entities.includes("purchase"))
  )
    return (await productionKernel()).needsYou(db, options);
  const { retainedOrderIdentityOffers } =
    await import("~/server/domains/purchase-import/repo/reconciliation-publication");
  const offers = await retainedOrderIdentityOffers(db, partyId);
  return (await productionKernel()).needsYou(db, {
    ...options,
    additional: [
      ...(options.additional ?? []),
      ...offers.filter(
        (offer) =>
          !options.selected ||
          options.selected.some(
            (record) =>
              offer.entity === record.entity &&
              offer.shortcode === record.shortcode,
          ),
      ),
    ],
  });
}

/** The scopes, asks and Pass instances carrying a Run, from one snapshot. */
export async function runWork(db: Database, runId: string): Promise<RunWork> {
  return (await productionKernel()).runWork(db, runId);
}

/** One-statement ask counts for a Run, matching `runWork`'s ask classifications. */
export function runAskSummary(
  db: Database,
  runId: string,
): Promise<RunAskSummary> {
  return readRunAskSummary(db, runId);
}

export {
  queueAsk,
  claimExternalAsk,
  markExternalAskSent,
  renewExternalAsk,
  releaseExternalAsk,
  bringExternalAsksForward,
  cancelExternalAsk,
  settleExternalAsk,
  type ExternalAskClaim,
} from "./ask";
export { awaitRunAsks, cancelRunAsks, retryRunAsks } from "./requesters";
export { releaseFundingWaits } from "./claim";

export { defineReadIndex } from "./define";
export type { ReadIndex, IndexChange, IndexMembership } from "./define";
