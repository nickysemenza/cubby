import { drainProgress } from "@cubby/schemas/kernel/background-work";
import { askState } from "@cubby/schemas/kernel/machinery";
import {
  schedulerStatus,
  type SchedulerAskQueue,
  type SchedulerGateLane,
  type SchedulerLaneSummary,
  type SchedulerPassActionTarget,
  type SchedulerPassHistoryItem,
  type SchedulerPassQueue,
  type SchedulerScopeQueue,
  type SchedulerStatus,
} from "@cubby/schemas/kernel/scheduler-status";
import { kernelStage } from "@cubby/schemas/kernel/stage";
import type {
  ActiveRunSummary,
  MachineryDirtyStatus,
} from "@cubby/schemas/provider-gate";
import { sql } from "drizzle-orm";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { cubbyDriftCheckWhere } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { rebuildDeclarations } from "~/server/generic/derived/repo/rebuild";
import {
  catchUpCursor,
  DERIVED_CATCH_UP_PASS,
  DERIVED_SNAPSHOT_PASS,
  snapshotCursor,
} from "~/server/generic/derived/repo/snapshot-state";
import { askHasLiveWaiter, scopeClaimOrder } from "~/server/kernel/claim";
import {
  allocateFairSlots,
  createFairShareState,
} from "~/server/kernel/fair-share";
import { productionKernel } from "~/server/kernel/kernel";
import { askRoutineSql } from "~/server/kernel/pass-timing";
import { askGateLane, type KernelRegistry } from "~/server/kernel/registry";
import { isoText } from "~/server/kernel/sql-time";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import type {
  DrainProgressState,
  PassHistoryEntry,
  ScheduledPassEntry,
} from "~/server/machinery/household/rpc";

const LANES: readonly SchedulerGateLane[] = [
  "money",
  "catalog",
  "mail",
  "media",
];
const ASK_BATCH_SIZE = 4;
const SCOPE_BATCH_SIZE = 32;
const PASS_CAPACITY = 8;
const COORDINATOR_CAPACITY = 4;
const RECENT_PASS_LIMIT = 20;

interface ScopeAggregateRow {
  kind: string;
  immediateReady: number;
  routineReady: number;
  claimed: number;
  waiting: number;
  oldestReadyAt: string | null;
}

interface StuckScopeRow {
  kind: string;
  stuck: number;
}

interface AskAggregateRow {
  feature: string;
  immediateQueued: number;
  routineQueued: number;
  claimed: number;
  external: number;
  oldestQueuedAt: string | null;
}

interface DriftAggregateRow {
  kind: string;
  pending: number;
}

function scopeGateLane(
  registry: KernelRegistry,
  scopeKind: string,
): SchedulerGateLane {
  if (scopeKind === "emailState") return "mail";
  const reconciler = registry.reconcilers.get(scopeKind);
  return reconciler?.lane === "catalog" ? "catalog" : "money";
}

function passGateLane(
  registry: KernelRegistry,
  passName: string,
): SchedulerGateLane {
  const declared = registry.passes.get(passName)?.gateLane;
  if (declared) return declared;
  if (
    passName.startsWith("image.") ||
    passName.startsWith("photo-embedding.")
  ) {
    return "media";
  }
  if (
    passName.startsWith("embedding.") ||
    passName.startsWith("location.") ||
    passName.startsWith("derived.")
  ) {
    return "catalog";
  }
  if (passName.startsWith("mail.") || passName.includes("mailbox")) {
    return "mail";
  }
  return "money";
}

function passGroupWeight(entries: readonly ScheduledPassEntry[]): number {
  let maxWeight = 1;
  for (const entry of entries) {
    const w = !entry.routine
      ? entry.priority > 0
        ? 4
        : 3
      : entry.priority > 0
        ? 2
        : 1;
    if (w > maxWeight) maxWeight = w;
  }
  return maxWeight;
}

function describePassDetail(
  name: string,
  entries: readonly ScheduledPassEntry[],
): string | null {
  const active =
    entries.find((e) => e.state === "running") ??
    entries.find((e) => e.state === "waiting") ??
    entries.find((e) => e.state === "due") ??
    entries.find((e) => e.state === "failed");
  if (!active) return null;

  const waitSuffix =
    active.state === "waiting" && active.waitCause
      ? ` · ${active.waitCause}`
      : "";

  if (name === DERIVED_SNAPSHOT_PASS) {
    try {
      const cursor = snapshotCursor(active.cursor);
      if (cursor.target) {
        const decl = rebuildDeclarations().find(
          (entry) => entry.target === cursor.target,
        );
        const phase = decl?.rebuildPhase ?? "facts";
        const pages = cursor.pages > 0 ? ` (${cursor.pages} pages)` : "";
        return `${phase} · ${cursor.target}${pages}${waitSuffix}`;
      }
    } catch {
      // SILENT: older pass cursor shapes fall back to omitting detail.
    }
  }

  if (name === DERIVED_CATCH_UP_PASS) {
    try {
      const cursor = catchUpCursor(active.cursor);
      if (cursor.dirtySearchRefs.length > 0) {
        return `search · ${cursor.dirtySearchRefs.length} updated${waitSuffix}`;
      }
      if (cursor.phase === "recipe_totals") {
        return `recipe totals${waitSuffix}`;
      }
      const searchDecl = rebuildDeclarations().filter(
        (entry) => entry.rebuildPhase === "search",
      )[cursor.kindIndex];
      return `search${searchDecl ? ` · ${searchDecl.entity}` : ""}${waitSuffix}`;
    } catch {
      // SILENT: older pass cursor shapes fall back to omitting detail.
    }
  }

  if (active.state === "waiting" && active.waitCause) {
    return active.waitCause;
  }
  return null;
}

function pickActionTarget(
  entries: readonly ScheduledPassEntry[],
): SchedulerPassActionTarget | null {
  const rank = (entry: ScheduledPassEntry): number => {
    if (entry.state === "failed") return 0;
    if (entry.state === "waiting") return 1;
    if (entry.state === "due" && entry.routine) return 2;
    return 3;
  };
  const candidate = [...entries]
    .filter(
      (entry) =>
        entry.state === "failed" ||
        entry.state === "waiting" ||
        (entry.state === "due" && entry.routine),
    )
    .sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key))[0];
  if (!candidate) return null;
  return {
    name: candidate.name,
    key: candidate.key,
    state: candidate.state,
    routine: candidate.routine,
    canRetry: candidate.state === "failed" || candidate.state === "waiting",
    canPromote:
      candidate.routine &&
      (candidate.state === "due" || candidate.state === "waiting"),
    lastError: candidate.lastError,
  };
}

interface MachinerySnapshot {
  available: boolean;
  dirty: {
    neonHasDirty: boolean;
    lastNotifiedAt: string | null;
    lastDrainedAt: string | null;
  };
  drain: SchedulerStatus["drain"];
  passes: ScheduledPassEntry[];
  recentPasses: PassHistoryEntry[];
  activeRuns: number;
}

async function readMachineryState(): Promise<MachinerySnapshot> {
  const stub = getHouseholdMachineryStub();
  if (!stub) {
    return {
      available: false,
      dirty: {
        neonHasDirty: false,
        lastNotifiedAt: null,
        lastDrainedAt: null,
      },
      drain: null,
      passes: [],
      recentPasses: [],
      activeRuns: 0,
    };
  }
  const sinceMs = Date.now() - 24 * 60 * 60_000;
  const [dirtyRes, drainRes, passesRes, historyRes, runsRes] =
    await Promise.allSettled([
      retryDoCall<MachineryDirtyStatus>(() => stub.dirtyStatus(), {
        maxAttempts: 2,
      }),
      retryDoCall<DrainProgressState | null>(() => stub.drainProgress(), {
        maxAttempts: 2,
      }),
      retryDoCall<ScheduledPassEntry[]>(() => stub.listScheduledPasses(), {
        maxAttempts: 2,
      }),
      retryDoCall<PassHistoryEntry[]>(() => stub.passHistory(sinceMs), {
        maxAttempts: 2,
      }),
      retryDoCall<ActiveRunSummary[]>(
        () => stub.listRuns({ includeFinished: false, limit: 20 }),
        { maxAttempts: 2 },
      ),
    ]);

  const parsedDrain =
    drainRes.status === "fulfilled" && drainRes.value
      ? drainProgress.safeParse(drainRes.value)
      : null;

  return {
    available:
      dirtyRes.status === "fulfilled" || passesRes.status === "fulfilled",
    dirty:
      dirtyRes.status === "fulfilled"
        ? {
            neonHasDirty: dirtyRes.value.neonHasDirty,
            lastNotifiedAt: dirtyRes.value.lastNotifiedAt,
            lastDrainedAt: dirtyRes.value.lastDrainedAt,
          }
        : {
            neonHasDirty: false,
            lastNotifiedAt: null,
            lastDrainedAt: null,
          },
    drain: parsedDrain?.success ? parsedDrain.data : null,
    passes: passesRes.status === "fulfilled" ? passesRes.value : [],
    recentPasses: historyRes.status === "fulfilled" ? historyRes.value : [],
    activeRuns:
      runsRes.status === "fulfilled"
        ? runsRes.value.filter((run) => run.status === "running").length
        : 0,
  };
}

export async function readSchedulerStatus(
  db: Database,
): Promise<SchedulerStatus> {
  const now = new Date();
  const q = repositoryQueries(db);

  const [{ registry }, machinery, scopeRows, stuckRows, askRows, driftRows] =
    await Promise.all([
      productionKernel(),
      readMachineryState(),
      q.execute<ScopeAggregateRow>(sql`
      SELECT
        "scopeKind" AS kind,
        count(*) FILTER (
          WHERE ("claimToken" IS NULL OR "claimDeadline" <= now())
            AND "availableAt" <= now()
            AND "admittedAt" IS NOT NULL
        )::int AS "immediateReady",
        count(*) FILTER (
          WHERE ("claimToken" IS NULL OR "claimDeadline" <= now())
            AND "availableAt" <= now()
            AND "admittedAt" IS NULL
        )::int AS "routineReady",
        count(*) FILTER (
          WHERE "claimToken" IS NOT NULL AND "claimDeadline" > now()
        )::int AS claimed,
        count(*) FILTER (
          WHERE ("claimToken" IS NULL OR "claimDeadline" <= now())
            AND "availableAt" > now()
        )::int AS waiting,
        ${isoText(sql`min("availableAt") FILTER (WHERE ("claimToken" IS NULL OR "claimDeadline" <= now()) AND "availableAt" <= now())`)} AS "oldestReadyAt"
      FROM "ScopeDirty"
      GROUP BY "scopeKind"
    `),
      q.execute<StuckScopeRow>(sql`
      SELECT "scopeKind" AS kind, count(*)::int AS stuck
      FROM "ScopeState"
      WHERE stage = ${kernelStage.enum.stuck}
      GROUP BY "scopeKind"
    `),
      q.execute<AskAggregateRow>(sql`
      SELECT
        a.feature,
        count(*) FILTER (
          WHERE a.state = ${askState.enum.queued}
            AND a."cancelledAt" IS NULL
            AND a.executor IS NULL
            AND NOT a.hosted
            AND a.attempts < a."maxAttempts"
            AND ${askHasLiveWaiter(sql`a`)}
            AND a."availableAt" <= now()
            AND (a."claimToken" IS NULL OR a."claimDeadline" <= now())
            AND NOT (${askRoutineSql(sql`a`)})
        )::int AS "immediateQueued",
        count(*) FILTER (
          WHERE a.state = ${askState.enum.queued}
            AND a."cancelledAt" IS NULL
            AND a.executor IS NULL
            AND NOT a.hosted
            AND a.attempts < a."maxAttempts"
            AND ${askHasLiveWaiter(sql`a`)}
            AND a."availableAt" <= now()
            AND (a."claimToken" IS NULL OR a."claimDeadline" <= now())
            AND (${askRoutineSql(sql`a`)})
        )::int AS "routineQueued",
        count(*) FILTER (
          WHERE a."cancelledAt" IS NULL
            AND a."claimToken" IS NOT NULL
            AND a."claimDeadline" > now()
            AND a.state IN (${askState.enum.queued}, ${askState.enum.sent})
        )::int AS claimed,
        count(*) FILTER (
          WHERE a.state = ${askState.enum.queued}
            AND a."cancelledAt" IS NULL
            AND (a.executor IS NOT NULL OR a.hosted)
        )::int AS external,
        ${isoText(sql`min(a."availableAt") FILTER (WHERE a.state = ${askState.enum.queued} AND a."cancelledAt" IS NULL AND a.attempts < a."maxAttempts" AND ${askHasLiveWaiter(sql`a`)} AND a."availableAt" <= now() AND (a."claimToken" IS NULL OR a."claimDeadline" <= now()))`)} AS "oldestQueuedAt"
      FROM "Ask" a
      WHERE a.state IN (${askState.enum.queued}, ${askState.enum.sent})
        AND a."cancelledAt" IS NULL
      GROUP BY a.feature
    `),
      q.execute<DriftAggregateRow>(sql`
      SELECT p."scopeKind" AS kind, count(*)::int AS pending
      FROM "Drift" p
      JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
      WHERE ${cubbyDriftCheckWhere(sql`s."firstGap"`)}
      GROUP BY p."scopeKind"
    `),
    ]);

  const scopeAggByKind = new Map(scopeRows.rows.map((r) => [r.kind, r]));
  const stuckByKind = new Map(stuckRows.rows.map((r) => [r.kind, r.stuck]));
  const askAggByFeature = new Map(askRows.rows.map((r) => [r.feature, r]));

  const orderedReconcilers = scopeClaimOrder(registry);
  const scopes: SchedulerScopeQueue[] = orderedReconcilers.map((reconciler) => {
    const agg = scopeAggByKind.get(reconciler.scope);
    return {
      kind: reconciler.scope,
      lane: scopeGateLane(registry, reconciler.scope),
      rank: registry.rank(reconciler.scope),
      immediateReady: agg?.immediateReady ?? 0,
      routineReady: agg?.routineReady ?? 0,
      claimed: agg?.claimed ?? 0,
      waiting: agg?.waiting ?? 0,
      stuck: stuckByKind.get(reconciler.scope) ?? 0,
      oldestReadyAt: agg?.oldestReadyAt ?? null,
    };
  });

  // Compute partition in-flight totals for Ask kinds with claimLimit.
  const partitionInFlight = new Map<string, number>();
  for (const kind of registry.asks.values()) {
    const partition = kind.claimLimit?.partition;
    if (!partition) continue;
    const claimed = askAggByFeature.get(kind.feature)?.claimed ?? 0;
    partitionInFlight.set(
      partition,
      (partitionInFlight.get(partition) ?? 0) + claimed,
    );
  }

  // Preview next 4-slot WDRR Ask allocation across currently queued runner Asks.
  const dueAskBuckets: {
    id: string;
    item: string;
    weight: number;
    maxSlots: number;
  }[] = [];
  for (const kind of registry.asks.values()) {
    const agg = askAggByFeature.get(kind.feature);
    const demand = (agg?.immediateQueued ?? 0) + (agg?.routineQueued ?? 0);
    if (demand <= 0) continue;
    const partition = kind.claimLimit?.partition;
    const maxSlots = kind.claimLimit?.slots;
    const openPartitionSlots =
      partition && maxSlots !== undefined
        ? Math.max(0, maxSlots - (partitionInFlight.get(partition) ?? 0))
        : ASK_BATCH_SIZE;
    const cappedDemand = Math.min(demand, openPartitionSlots);
    if (cappedDemand <= 0) continue;
    dueAskBuckets.push({
      id: kind.feature,
      item: kind.feature,
      weight: kind.schedulingWeight ?? 1,
      maxSlots: cappedDemand,
    });
  }
  const askPreviewQuotas = new Map(
    allocateFairSlots(
      dueAskBuckets,
      ASK_BATCH_SIZE,
      createFairShareState(),
    ).map((entry) => [entry.id, entry.slots]),
  );

  const asks: SchedulerAskQueue[] = [...registry.asks.values()]
    .map((kind): SchedulerAskQueue => {
      const agg = askAggByFeature.get(kind.feature);
      const partition = kind.claimLimit?.partition ?? null;
      return {
        feature: kind.feature,
        label: kind.label ?? kind.feature,
        lane: askGateLane(registry, kind),
        partition,
        partitionSlots: kind.claimLimit?.slots ?? null,
        partitionInFlight: partition
          ? (partitionInFlight.get(partition) ?? 0)
          : 0,
        weight: kind.schedulingWeight ?? 1,
        immediateQueued: agg?.immediateQueued ?? 0,
        routineQueued: agg?.routineQueued ?? 0,
        claimed: agg?.claimed ?? 0,
        external: agg?.external ?? 0,
        nextBatchSlots: askPreviewQuotas.get(kind.feature) ?? 0,
        oldestQueuedAt: agg?.oldestQueuedAt ?? null,
      };
    })
    .sort((a, b) => {
      const aLoad =
        a.immediateQueued + a.routineQueued + a.claimed + a.external;
      const bLoad =
        b.immediateQueued + b.routineQueued + b.claimed + b.external;
      return (
        bLoad - aLoad ||
        b.weight - a.weight ||
        a.feature.localeCompare(b.feature)
      );
    });

  // Group DO scheduled passes by name and preview next 8-slot WDRR dispatch tick.
  const passesByName = new Map<string, ScheduledPassEntry[]>();
  let totalRunningPasses = 0;
  for (const pass of machinery.passes) {
    const group = passesByName.get(pass.name) ?? [];
    group.push(pass);
    passesByName.set(pass.name, group);
    if (pass.state === "running") totalRunningPasses += 1;
  }

  const openPassSlots = Math.max(0, PASS_CAPACITY - totalRunningPasses);
  const duePassBuckets: {
    id: string;
    item: string;
    weight: number;
    maxSlots: number;
  }[] = [];
  for (const [name, entries] of passesByName) {
    const dueEntries = entries.filter((e) => e.state === "due");
    if (!dueEntries.length) continue;
    duePassBuckets.push({
      id: name,
      item: name,
      weight: passGroupWeight(dueEntries),
      maxSlots: dueEntries.length,
    });
  }
  const passPreviewQuotas = new Map(
    allocateFairSlots(
      duePassBuckets,
      openPassSlots,
      createFairShareState(),
    ).map((entry) => [entry.id, entry.slots]),
  );

  const passes: SchedulerPassQueue[] = [...passesByName.entries()]
    .map(([name, entries]): SchedulerPassQueue => {
      let running = 0;
      let dueImmediate = 0;
      let dueRoutine = 0;
      let waiting = 0;
      let failed = 0;
      let lastDoneAt: string | null = null;
      let lastDurationMs: number | null = null;
      for (const entry of entries) {
        if (entry.state === "running") running += 1;
        else if (entry.state === "due") {
          if (entry.routine) dueRoutine += 1;
          else dueImmediate += 1;
        } else if (entry.state === "waiting") waiting += 1;
        else if (entry.state === "failed") failed += 1;
        if (
          entry.lastDoneAt &&
          (!lastDoneAt || entry.lastDoneAt > lastDoneAt)
        ) {
          lastDoneAt = entry.lastDoneAt;
          lastDurationMs = entry.durationHistory.at(-1)?.ms ?? null;
        }
      }
      return {
        name,
        lane: passGateLane(registry, name),
        weight: passGroupWeight(entries),
        running,
        dueImmediate,
        dueRoutine,
        waiting,
        failed,
        nextTickSlots: passPreviewQuotas.get(name) ?? 0,
        lastDurationMs,
        lastDoneAt,
        detail: describePassDetail(name, entries),
        actionTarget: pickActionTarget(entries),
      };
    })
    .sort((a, b) => {
      const aActive =
        a.running + a.dueImmediate + a.dueRoutine + a.failed + a.waiting;
      const bActive =
        b.running + b.dueImmediate + b.dueRoutine + b.failed + b.waiting;
      return bActive - aActive || a.name.localeCompare(b.name);
    });

  // Aggregate per-lane summaries across scopes, asks, passes, and drifts.
  const laneMap = new Map<SchedulerGateLane, SchedulerLaneSummary>(
    LANES.map((lane) => [
      lane,
      {
        lane,
        scopesReadyImmediate: 0,
        scopesReadyRoutine: 0,
        scopesClaimed: 0,
        scopesWaiting: 0,
        asksReadyImmediate: 0,
        asksReadyRoutine: 0,
        asksClaimed: 0,
        passesRunning: 0,
        passesDue: 0,
        passesWaiting: 0,
        passesFailed: 0,
        driftsPending: 0,
      },
    ]),
  );

  for (const s of scopes) {
    const lane = laneMap.get(s.lane)!;
    lane.scopesReadyImmediate += s.immediateReady;
    lane.scopesReadyRoutine += s.routineReady;
    lane.scopesClaimed += s.claimed;
    lane.scopesWaiting += s.waiting;
  }
  for (const a of asks) {
    const lane = laneMap.get(a.lane)!;
    lane.asksReadyImmediate += a.immediateQueued;
    lane.asksReadyRoutine += a.routineQueued;
    lane.asksClaimed += a.claimed;
  }
  for (const p of passes) {
    const lane = laneMap.get(p.lane)!;
    lane.passesRunning += p.running;
    lane.passesDue += p.dueImmediate + p.dueRoutine;
    lane.passesWaiting += p.waiting;
    lane.passesFailed += p.failed;
  }
  for (const d of driftRows.rows) {
    const lane = laneMap.get(scopeGateLane(registry, d.kind))!;
    lane.driftsPending += d.pending;
  }

  const recentPasses: SchedulerPassHistoryItem[] = machinery.recentPasses
    .slice(0, RECENT_PASS_LIMIT)
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      lane: passGateLane(registry, entry.name),
      startedAt: entry.startedAt,
      doneAt: entry.doneAt,
      durationMs: Math.max(
        0,
        Date.parse(entry.doneAt) - Date.parse(entry.startedAt),
      ),
    }));

  const quietEnd = quietHoursEnd(now);

  return schedulerStatus.parse({
    observedAt: now.toISOString(),
    machineryAvailable: machinery.available,
    quietHoursActive: quietEnd !== null,
    quietHoursEndsAt: quietEnd ? quietEnd.toISOString() : null,
    drain: machinery.drain,
    dirty: machinery.dirty,
    slots: {
      passesRunning: totalRunningPasses,
      passesCapacity: PASS_CAPACITY,
      askBatchSize: ASK_BATCH_SIZE,
      scopeBatchSize: SCOPE_BATCH_SIZE,
      immediateToRoutineRatio: "4:1",
      activeRuns: machinery.activeRuns,
      coordinatorCapacity: COORDINATOR_CAPACITY,
    },
    lanes: LANES.map((lane) => laneMap.get(lane)!),
    scopes,
    asks,
    passes,
    recentPasses,
  });
}
