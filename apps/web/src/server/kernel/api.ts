/**
 * The kernel's runtime entry (ADR 0029 section 3). Repositories, commands,
 * imports and MCP tools call these functions, which run against the
 * production module list. Declarations live in `declare.ts`.
 *
 * Every static import below stays off the domain graph, so any file may
 * import this module statically: the kernel itself, which loads every
 * domain module, loads on the first call through {@link productionKernel}.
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
import { inKernelApply } from "~/server/db/kernel-apply-context";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";

import type { AskWaiters } from "./ask";
import { memberAskRetryGaps } from "./ask-retry-publication";
import { MAX_SCOPE_ATTEMPTS, cancelClaimable } from "./claim";
import { computeBatch } from "./compute";
import { retireDeadFieldKeys } from "./dead-field-keys";
import { settleDeadRecordKeys } from "./dead-record-keys";
import type { DecisionWriters } from "./decide";
import type {
  AskKind,
  ColumnRef,
  DecisionInForce,
  DecisionInput,
  DecisionRef,
  Desired,
  EvidenceRow,
  FactRef,
  KernelChange,
  MachineryPass,
  Outcome,
  ReadIndex,
  ScopeRef,
} from "./define";
import type { MergeVerdict } from "./identity";
import type { Kernel } from "./kernel";
import {
  scheduleMachineryPass as schedulePass,
  type ScheduleMachineryPassOptions,
} from "./pass";
import { loadProductionKernel as productionKernel } from "./production-loader";
import type { MachineryListRow } from "./projection";
import type { OwnedReferenceRepoint } from "./repoint";
import type { KernelRun, KernelRunOptions } from "./runner";
import type { NeedsYouOptions, RunAskSummary } from "./work";

export {
  checkWorkItemConsistency,
  rebuildWorkItems,
  syncWorkItemsForScopes,
  workItemConsumers,
  type WorkItemConsistencyReport,
} from "~/server/kernel/work-item-projection";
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
  AskAbandonedError,
  AskExhaustedError,
  AskRejectedError,
  AskUnknownError,
  bringExternalAsksForward,
  cancelExternalAsk,
  claimExternalAsk,
  markExternalAskSent,
  queueAsk,
  readAskAnswer,
  registerUnknownAskWait,
  releaseExternalAsk,
  renewExternalAsk,
  retireObsoleteAsks,
  settleExternalAsk,
  withAskDbLimiter,
  type AskWaiters,
  type ExternalAskClaim,
} from "./ask";
export {
  enterHouseholdGate,
  entityGateLane,
  householdWrite,
  HOUSEHOLD_GATE_RETRY_MS,
  HouseholdWriteBusyError,
  isHouseholdWriteBusy,
} from "./gate";
export { OwnedColumnWriteError } from "~/server/db/owned-columns";
export type { MergeVerdict } from "./identity";
export { resolveForRead, resolveForWrite } from "./resolve";
export {
  MACHINERY_DONE,
  machineryActorSql,
  machineryListFields,
  machineryStageSql,
  type MachineryListRow,
} from "./projection";
export type { Kernel } from "./kernel";
export {
  DEFAULT_APPROVE_DRIFT_BUDGET_MS,
  DEFAULT_APPROVE_DRIFT_LIMIT,
  reviewedDrift,
} from "./drift-review";
export { awaitRunAsks, cancelRunAsks, retryRunAsks } from "./requesters";
export { releaseFundingWaits } from "./claim";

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

export interface ReconcileMemberMutationOptions {
  /** Noun phrase naming the edited record, e.g. `"purchase"` or `"shipment"`. */
  recordLabel: string;
  /** Noun phrase naming the owning scope, e.g. `"purchase event"` or `"bank event"`. */
  scopeLabel: string;
  /** Refuse `waiting` outcomes that carry gaps (e.g. transfer leg edits). */
  refuseGaps?: boolean;
  waitMs?: number;
  runId?: string;
  followUp?: boolean;
}

/**
 * Verify that every reconciled scope applied a member or agent mutation.
 * Inside a transaction a scope held by another worker reports `waiting` with no
 * gaps, and a merged scope reports `clean`: neither ran, so the row is
 * unchanged and a non-system caller must not be told the edit saved.
 */
export function assertMemberMutationReconciled(
  outcomes: readonly Outcome[],
  actor: Pick<ActorContext, "channel">,
  options: Pick<
    ReconcileMemberMutationOptions,
    "recordLabel" | "scopeLabel" | "refuseGaps"
  >,
): void {
  const failure = outcomes.find(
    (outcome) => outcome.status === "failed" || outcome.status === "conflict",
  );
  if (failure)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      failure.error ??
        `The ${options.scopeLabel} changed while applying the decision.`,
    );
  if (options.refuseGaps) {
    const waitingWithGaps = outcomes.find(
      (outcome) => outcome.status === "waiting" && outcome.gaps.length > 0,
    );
    if (waitingWithGaps)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        waitingWithGaps.gaps[0]?.input ??
          waitingWithGaps.error ??
          `The ${options.scopeLabel} cannot be changed.`,
      );
  }
  if (
    actor.channel !== "system" &&
    outcomes.some(
      (outcome) =>
        outcome.status === "clean" ||
        (outcome.status === "waiting" && !outcome.gaps.length),
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `The ${options.recordLabel} edit was not applied because its ${options.scopeLabel} is busy reconciling. Retry the edit.`,
    );
}

/**
 * Run scopes now for a member or agent record update and refuse failed,
 * conflicted, or unapplied (`clean` / unblocked `waiting`) outcomes.
 */
export async function reconcileMemberMutation(
  db: Database,
  scopes: readonly ScopeRef[],
  actor: ActorContext,
  options: ReconcileMemberMutationOptions,
): Promise<Outcome[]> {
  if (!scopes.length) return [];
  const outcomes = await reconcileNow(db, scopes, {
    revive: actor,
    ...(options.waitMs !== undefined ? { waitMs: options.waitMs } : {}),
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    ...(options.followUp !== undefined ? { followUp: options.followUp } : {}),
  });
  assertMemberMutationReconciled(outcomes, actor, options);
  return outcomes;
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
 * Report a change a writer made outside a reconciler's publication, inside
 * its transaction; the kernel derives the keys and dirties their readers.
 * The shared entity writers report their own writes.
 */
export async function changed(
  db: Database,
  change: KernelChange,
): Promise<number> {
  return (await productionKernel()).changed(db, change);
}

/** Take the household write gate before a writer locks the rows a `changed` report will key. */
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
  const registered =
    typeof pass === "string"
      ? (await productionKernel()).registry.passes.get(pass)
      : pass;
  if (!registered) throw new Error(`Unknown pass ${pass}`);
  return schedulePass(db, registered, options);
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
  options: KernelRunOptions,
): Promise<KernelRun> {
  return (await productionKernel()).run(db, options);
}

/**
 * Retire the `fields` keys of records a removal or merge just removed, inside
 * its transaction under the household write gate.
 */
export async function retireRemovedFieldKeys(
  tx: Database,
  entity: string,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  const { registry } = await productionKernel();
  await retireDeadFieldKeys(tx, registry, { entity, ids });
}

/**
 * Settle every other scope's active keys on records a member removal or merge
 * just removed, inside its transaction under the household write gate: a
 * merged record's keys follow its survivor, a deleted record's are rejected.
 * The kernel's own apply settles the keys of what it removes or merges.
 */
export async function settleRemovedRecordKeys(
  tx: Database,
  entity: string,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length || inKernelApply()) return;
  const { registry } = await productionKernel();
  await settleDeadRecordKeys(tx, registry, { entity, ids });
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
  const [{ registry }, { countNeedsYou: countOnRegistry }] = await Promise.all([
    productionKernel(),
    import("./work"),
  ]);
  if (!memberPartyId) return countOnRegistry(db, registry, { memberPartyId });
  const offers = (
    await Promise.all(
      registry.needsYouOffers.map((provider) =>
        provider.load(db, memberPartyId),
      ),
    )
  ).flat();
  return countOnRegistry(db, registry, {
    memberPartyId,
    additional: offers,
  });
}

/** Public records awaiting a member's input, oldest first. */
export async function needsYou(
  db: Database,
  options?: NeedsYouOptions,
): Promise<NeedsYouPage> {
  const kernel = await productionKernel();
  const partyId = options?.memberPartyId;
  if (!partyId || (options.actor && options.actor !== "you"))
    return kernel.needsYou(db, options);
  const providers = kernel.registry.needsYouOffers.filter(
    (provider) =>
      !options.entities ||
      provider.entities.some((entity) => options.entities!.includes(entity)),
  );
  if (!providers.length) return kernel.needsYou(db, options);
  const offers = (
    await Promise.all(providers.map((provider) => provider.load(db, partyId)))
  ).flat();
  return kernel.needsYou(db, {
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
export async function runAskSummary(
  db: Database,
  runId: string,
): Promise<RunAskSummary> {
  return (await import("./work")).readRunAskSummary(db, runId);
}

/** Records holding standing facts, ordered by dependent scope count. */
export async function dependentScopeCounts(
  db: Database,
  input: { indexes: readonly ReadIndex[]; limit: number },
) {
  const [{ registry }, { readDependentScopeCounts }] = await Promise.all([
    productionKernel(),
    import("./work"),
  ]);
  return readDependentScopeCounts(db, registry, input);
}
