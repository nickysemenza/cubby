import { sweepMarker } from "~/server/db/derived-compute-names";
import {
  entityStoredDerivedDeclarations,
  type EntityStoredDerivedDeclaration,
} from "~/server/db/derived-declarations";

/** How long derived recompute work may wait before it reads as slow or stuck. */
const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
/** Healthy pending search recompute work discloses freshness lag starting at 30 seconds. */
export const SEARCH_FRESHNESS_WARNING_MS = 30 * SECOND_MS;
/** Healthy pending analytics/aggregate recompute work discloses freshness lag starting at 5 minutes. */
export const ANALYTICS_FRESHNESS_WARNING_MS = 5 * MINUTE_MS;
/** Default captured-write lag warning threshold (analytics/aggregate lane). */
export const DRAIN_LAG_WARNING_MS = 5 * MINUTE_MS;
/** A captured write waiting this long means the drain has stopped. */
export const DRAIN_LAG_ERROR_MS = 15 * MINUTE_MS;
/** A sweep request waiting or running this long discloses analytics freshness lag (5m). */
export const SWEEP_WARNING_MS = 5 * MINUTE_MS;
/** A sweep request waiting this long is stuck. */
export const SWEEP_ERROR_MS = 120 * MINUTE_MS;
/**
 * A sweep request this old with no chain running for its target was dropped
 * (the chain failed past its retries), so the drain requests it again.
 */
export const SWEEP_RECOVERY_MS = 10 * MINUTE_MS;

type FreshnessLane = "search" | "analytics";
type FreshnessHealth = "ok" | "warning" | "error";

export function freshnessWarningMs(lane: FreshnessLane): number {
  return lane === "search"
    ? SEARCH_FRESHNESS_WARNING_MS
    : ANALYTICS_FRESHNESS_WARNING_MS;
}

/**
 * Evaluate freshness health from the oldest unserved dirty row age:
 * - Known failures disclose immediately regardless of age.
 * - Healthy pending search work discloses at 30s (`SEARCH_FRESHNESS_WARNING_MS`).
 * - Healthy pending analytics work discloses at 5m (`ANALYTICS_FRESHNESS_WARNING_MS`).
 */
export function evaluateFreshnessHealth(params: {
  oldestAgeMs: number;
  lane: FreshnessLane;
  hasKnownFailure?: boolean;
  errorMs?: number;
}): FreshnessHealth {
  const ageMs = Math.max(0, params.oldestAgeMs);
  const errorMs = params.errorMs ?? DRAIN_LAG_ERROR_MS;
  if (ageMs >= errorMs) return "error";
  if (params.hasKnownFailure) return "warning";
  if (ageMs >= freshnessWarningMs(params.lane)) return "warning";
  return "ok";
}

let cachedSearchMetadata: {
  tables: ReadonlySet<string>;
  targets: ReadonlySet<string>;
} | null = null;

/**
 * Every captured source table `declaration` reads directly or transitively
 * through `dependsOn` (excluding `capture: false` inputs and views).
 * When `includeSweepMarkers` is set, also includes each visited declaration's
 * sweep marker key.
 */
export function collectContributingCaptureTables(
  declaration: EntityStoredDerivedDeclaration,
  options?: { includeSweepMarkers?: boolean },
): string[] {
  if (declaration.snapshotSource?.view) return [];
  const byTarget = new Map(
    entityStoredDerivedDeclarations().map((entry) => [entry.target, entry]),
  );
  const tables = new Set<string>();
  const seen = new Set<string>();
  const includeSweepMarkers = options?.includeSweepMarkers === true;
  const visit = (entry: EntityStoredDerivedDeclaration | undefined) => {
    if (!entry || seen.has(entry.target)) return;
    seen.add(entry.target);
    if (includeSweepMarkers) tables.add(sweepMarker(entry.target));
    for (const input of entry.inputs) {
      if (input.capture !== false) tables.add(input.table);
    }
    for (const dependency of entry.dependsOn) {
      visit(byTarget.get(`${dependency.entity}.${dependency.key}`));
    }
  };
  visit(declaration);
  return [...tables].sort();
}

function searchFreshnessMetadata() {
  if (cachedSearchMetadata) return cachedSearchMetadata;
  const tables = new Set<string>();
  const targets = new Set<string>();
  for (const declaration of entityStoredDerivedDeclarations()) {
    if (declaration.rebuildPhase === "search") {
      targets.add(declaration.target);
      for (const table of collectContributingCaptureTables(declaration)) {
        tables.add(table);
      }
    }
  }
  cachedSearchMetadata = { tables, targets };
  return cachedSearchMetadata;
}

/** Whether a captured input table feeds a `search` derived declaration. */
export function pendingTableFreshnessLane(table: string): FreshnessLane {
  return searchFreshnessMetadata().tables.has(table) ? "search" : "analytics";
}

/** Whether a sweep target belongs to the search freshness lane. */
export function isSearchSweepTarget(target: string): boolean {
  return (
    searchFreshnessMetadata().targets.has(target) ||
    target.endsWith(".searchDocument") ||
    target.startsWith("search.")
  );
}

/**
 * Evaluate sweep freshness health for both running and waiting sweeps:
 * - Search sweeps disclose staleness at 30s (`SEARCH_FRESHNESS_WARNING_MS`).
 * - Analytics sweeps disclose staleness at 5m (`ANALYTICS_FRESHNESS_WARNING_MS`).
 * - Idle/untracked sweeps escalate to `"error"` at `SWEEP_ERROR_MS`, while
 *   actively progressing sweeps remain `"warning"`.
 */
export function evaluateSweepFreshnessHealth(params: {
  target: string;
  oldestAgeMs: number;
  running: boolean;
  hasKnownFailure?: boolean;
}): FreshnessHealth {
  const ageMs = Math.max(0, params.oldestAgeMs);
  const lane: FreshnessLane = isSearchSweepTarget(params.target)
    ? "search"
    : "analytics";
  if (!params.running && ageMs >= SWEEP_ERROR_MS) return "error";
  if (params.hasKnownFailure) return "warning";
  if (ageMs >= freshnessWarningMs(lane)) return "warning";
  return "ok";
}

const DERIVED_CRON_JOB_KEYS = new Set([
  "derived-rebuild",
  "embedding-sync",
  "photo-embedding-sync",
]);

/** Count derived background jobs whose most recent CronGate outcome was `error`. */
export function countFailedDerivedJobs(
  jobs: readonly { jobKey: string; lastStatus: string | null }[] | undefined,
): number {
  if (!jobs?.length) return 0;
  return jobs.filter(
    (job) =>
      (DERIVED_CRON_JOB_KEYS.has(job.jobKey) ||
        job.jobKey.startsWith("derived-")) &&
      job.lastStatus === "error",
  ).length;
}

/** `42s`, `7m`, `2h 5m`: how long something has waited. */
export function formatWait(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
