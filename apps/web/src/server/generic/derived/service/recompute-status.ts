import type {
  DerivedDrainStats,
  DerivedRecomputeStatus,
} from "@cubby/schemas/ai";

import type { Database } from "~/server/db/database";
import {
  countFailedDerivedJobs,
  DRAIN_LAG_ERROR_MS,
  evaluateFreshnessHealth,
  evaluateSweepFreshnessHealth,
  formatWait,
  pendingTableFreshnessLane,
  SWEEP_RECOVERY_MS,
} from "~/server/generic/derived/repo/recompute-thresholds";
import {
  overdueSweepTargets,
  readDerivedQueue,
} from "~/server/generic/derived/repo/write-capture";
import { getCronGateStub } from "~/server/machinery/cron-gate/client";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const log = createLogger("derived-recompute");

type Health = DerivedRecomputeStatus["health"];
const SEVERITY: Record<Health, number> = { ok: 0, warning: 1, error: 2 };
const worse = (a: Health, b: Health): Health =>
  SEVERITY[b] > SEVERITY[a] ? b : a;

/**
 * Derived recompute now: what waits on the drain and on sweeps, whether a
 * drain is running, and the health those ages imply. `drains` is the last
 * day's batches from telemetry, null where telemetry is unbound.
 */
export async function readDerivedRecomputeStatus(
  db: Database,
  drains: DerivedDrainStats | null,
): Promise<DerivedRecomputeStatus> {
  const [queue, gate] = await Promise.all([
    readDerivedQueue(db),
    getCronGateStub()
      ?.status()
      .catch(() => null) ?? null,
  ]);
  const chains = new Map(
    (gate?.sweeps ?? []).map((sweep) => [sweep.pool, sweep]),
  );
  const sweeps = queue.sweeps.map((sweep) => {
    const chain = chains.get(`derived_target:${sweep.target}`);
    return {
      ...sweep,
      chain: chain
        ? {
            pages: chain.pages,
            processed: chain.processed,
            runningMs: Math.max(
              0,
              (gate?.nowMs ?? Date.now()) - chain.startedAtMs,
            ),
          }
        : null,
    };
  });
  const oldestWrite = Math.max(
    0,
    ...queue.pending.map((row) => row.oldestAgeMs),
  );
  // A target whose chain is paging through its records is progressing, however
  // long a full sweep takes; only a request nothing is sweeping can be stuck.
  const idle = sweeps.filter((sweep) => !sweep.chain);
  const oldestSweep = Math.max(0, ...idle.map((row) => row.oldestAgeMs));
  const writes = queue.pending.reduce((sum, row) => sum + row.rows, 0);
  let health: Health = "ok";
  const lines: string[] = [];
  if (writes) {
    for (const row of queue.pending) {
      health = worse(
        health,
        evaluateFreshnessHealth({
          oldestAgeMs: row.oldestAgeMs,
          lane: pendingTableFreshnessLane(row.table),
          errorMs: DRAIN_LAG_ERROR_MS,
        }),
      );
    }
    lines.push(
      `${writes} captured ${writes === 1 ? "write" : "writes"} waiting, oldest ${formatWait(oldestWrite)}`,
    );
  }
  const running = sweeps.length - idle.length;
  for (const sweep of sweeps) {
    health = worse(
      health,
      evaluateSweepFreshnessHealth({
        target: sweep.target,
        oldestAgeMs: sweep.oldestAgeMs,
        running: sweep.chain !== null,
      }),
    );
  }
  if (running)
    lines.push(`${running} ${running === 1 ? "sweep" : "sweeps"} running`);
  if (idle.length) {
    lines.push(
      `${idle.length} ${idle.length === 1 ? "sweep" : "sweeps"} waiting to start, oldest ${formatWait(oldestSweep)}`,
    );
  }
  const failedDerivedJobs = countFailedDerivedJobs(gate?.jobs);
  if (failedDerivedJobs > 0) {
    health = worse(health, "warning");
    lines.push(
      `${failedDerivedJobs} derived ${failedDerivedJobs === 1 ? "job" : "jobs"} failed`,
    );
  }
  if (drains?.failures) {
    health = worse(health, "warning");
    lines.push(
      `${drains.failures} drain ${drains.failures === 1 ? "failure" : "failures"} in the last day`,
    );
  }
  if (!lines.length) lines.push("Caught up");
  if (drains?.batches) lines.push(`typical lag ${formatWait(drains.lagMsP50)}`);
  return {
    health,
    summary: lines.join(" · "),
    draining: queue.draining,
    pending: queue.pending,
    sweeps,
    drains,
  };
}

/**
 * Request again every sweep whose oldest request is overdue and that no chain
 * is running for: a chain that failed past its retries leaves its requests
 * behind, and nothing else would pick them up. `running` asks the sweep gate.
 */
export async function recoverStrandedSweeps(
  db: Database,
  running: (target: string) => Promise<boolean>,
): Promise<string[]> {
  const recovered: string[] = [];
  for (const target of await overdueSweepTargets(db, SWEEP_RECOVERY_MS)) {
    if (await running(target)) continue;
    const enqueued = await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "derived_target_sweep",
      target,
    });
    if (enqueued) recovered.push(target);
    else log.warn("could not re-request stranded derived sweep", { target });
  }
  if (recovered.length)
    log.warn("re-requested stranded derived sweeps", { targets: recovered });
  return recovered;
}
