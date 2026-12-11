import type {
  DerivedDrainStats,
  DerivedRecomputeStatus,
} from "@cubby/schemas/ai";
import { createLogger } from "@cubby/worker-tracing";

import type { Database } from "~/server/db/database";
import {
  DRAIN_LAG_ERROR_MS,
  DRAIN_LAG_WARNING_MS,
  formatWait,
  SWEEP_ERROR_MS,
  SWEEP_RECOVERY_MS,
  SWEEP_WARNING_MS,
} from "~/server/generic/derived/repo/recompute-thresholds";
import {
  overdueSweepTargets,
  readDerivedQueue,
} from "~/server/generic/derived/repo/write-capture";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const log = createLogger("derived-recompute");

type Health = DerivedRecomputeStatus["health"];
const ageHealth = (ms: number, warning: number, error: number): Health =>
  ms >= error ? "error" : ms >= warning ? "warning" : "ok";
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
  const queue = await readDerivedQueue(db);
  const oldestWrite = Math.max(
    0,
    ...queue.pending.map((row) => row.oldestAgeMs),
  );
  const oldestSweep = Math.max(
    0,
    ...queue.sweeps.map((row) => row.oldestAgeMs),
  );
  const writes = queue.pending.reduce((sum, row) => sum + row.rows, 0);
  let health: Health = "ok";
  const lines: string[] = [];
  if (writes) {
    const writeHealth = ageHealth(
      oldestWrite,
      DRAIN_LAG_WARNING_MS,
      DRAIN_LAG_ERROR_MS,
    );
    health = worse(health, writeHealth);
    lines.push(
      `${writes} captured ${writes === 1 ? "write" : "writes"} waiting, oldest ${formatWait(oldestWrite)}`,
    );
  }
  if (queue.sweeps.length) {
    const sweepHealth = ageHealth(
      oldestSweep,
      SWEEP_WARNING_MS,
      SWEEP_ERROR_MS,
    );
    health = worse(health, sweepHealth);
    lines.push(
      `${queue.sweeps.length} ${queue.sweeps.length === 1 ? "sweep" : "sweeps"} pending, oldest ${formatWait(oldestSweep)}`,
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
    sweeps: queue.sweeps,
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
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "derived_target_sweep",
      target,
    });
    recovered.push(target);
  }
  if (recovered.length)
    log.warn("re-requested stranded derived sweeps", { targets: recovered });
  return recovered;
}
