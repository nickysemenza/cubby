import type { healthStatus } from "@cubby/schemas/health";
import { HEALTH_RECENT_SYNC_DAYS } from "@cubby/schemas/values/client-constants";
import type { z } from "zod";

import { formatCount } from "~/lib/number-format";

type HealthStatus = z.infer<typeof healthStatus>;

/** A run report older than this, while not idle, means the iPhone stopped working on it. */
export const STALE_RUN_MS = 90_000;

export interface SyncNarrative {
  title: string;
  tone: "neutral" | "positive" | "warning";
  syncing: boolean;
  historyDone: number;
  historyTotal: number;
  runLine?: string;
  etaLine?: string;
  nowLine?: string;
  nextLine?: string;
  /** Shown during long imports, which stop when iOS suspends the app. */
  keepOpenLine?: string;
  lastCheckedAt?: string;
  /** For "Last progress …" when the iPhone went quiet mid-run. */
  stalledSince?: string;
  retryAt?: string;
}

const pauseText: Record<string, string> = {
  deviceLocked:
    "Unlock your iPhone to continue. Health data is locked while it’s locked.",
  consentRevoked:
    "Health sharing was turned off. Reconnect on iPhone to resume.",
  unauthorized: "Sign in again on iPhone to resume.",
  scopeSuperseded:
    "Another connection took over. Reconnect on this iPhone to resume.",
};

/** "About 3 min left", "2–6 min left" or "At least 4 min left". Mirrors Swift `etaText`. */
export function etaText(
  run: NonNullable<HealthStatus["run"]>,
): string | undefined {
  const { etaLowSeconds: low, etaHighSeconds: high } = run;
  if (low === null || high === null)
    return run.phase === "history" || run.phase === "recent"
      ? "Estimating time left…"
      : undefined;
  // The recent step's estimate leaves out the older history that follows it.
  if (run.phase === "recent")
    return `${etaText({ ...run, phase: "history" })}, then older history`;
  const minutes = (s: number) => Math.max(1, Math.round(s / 60));
  const text = (s: number) => {
    const m = minutes(s);
    if (m < 90) return `${m} min`;
    return `${Math.round((m / 60) * 2) / 2} h`;
  };
  // Past the estimate with little known work left, a floor would stay at 1 min to the end.
  if (run.etaIsLowerBound)
    return low < 60
      ? "Still importing, time left unknown"
      : `At least ${text(low)} left`;
  if (high < 45) return "Less than a minute left";
  const [a, b] = [text(low), text(high)];
  if (a === b) return `About ${a} left`;
  if (a.endsWith(" min") && b.endsWith(" min"))
    return `${minutes(low)}–${b} left`;
  return `${a} – ${b} left`;
}

/**
 * History coverage is durable (a type's backfill finished) and never drops while a
 * refresh re-checks types. The run says what the iPhone is doing right now.
 */
export function syncNarrative(
  status: HealthStatus,
  title: (type: string) => string,
  now = Date.now(),
): SyncNarrative {
  const { connected, coverage, checks, types, run, reportedAt } = status;
  const known = new Map(coverage.map((row) => [row.type, row]));
  const stateOf = new Map(checks.map((check) => [check.type, check.state]));
  const automatic = types.filter((type) => stateOf.get(type) !== "unavailable");
  const historyDone = automatic.filter(
    (type) => known.get(type)?.complete,
  ).length;
  const lastCheckedAt =
    run?.lastSuccessAt ??
    coverage
      .map((row) => row.checkedAt)
      .sort()
      .at(-1);
  const base = {
    historyDone,
    historyTotal: automatic.length,
    lastCheckedAt,
  };
  if (!connected)
    return {
      ...base,
      title: "No iPhone connected",
      tone: "neutral",
      syncing: false,
    };

  const working = run && ["recent", "history", "catchUp"].includes(run.phase);
  const age = reportedAt ? now - Date.parse(reportedAt) : Infinity;
  if (working && age > STALE_RUN_MS)
    return {
      ...base,
      title: "Waiting for iPhone",
      tone: "warning",
      syncing: false,
      stalledSince: reportedAt ?? undefined,
      runLine: `Stopped at ${run.typesDone} of ${run.typesPlanned} types. Open Cubby on your iPhone to continue.`,
    };

  const locked = checks.some((check) => check.state === "waitingForUnlock");
  if (!run || !working) {
    const paused = run?.phase === "paused" || locked;
    const complete =
      historyDone === automatic.length &&
      !checks.some((check) =>
        ["failed", "needsAuthorization"].includes(check.state),
      );
    const retryAt =
      run?.nextRetryAt && Date.parse(run.nextRetryAt) > now
        ? run.nextRetryAt
        : undefined;
    return {
      ...base,
      title: paused
        ? "Paused"
        : complete
          ? "Up to date"
          : historyDone < automatic.length
            ? "Partly imported"
            : "Needs attention",
      tone: paused || !complete ? "warning" : "positive",
      syncing: false,
      runLine: paused
        ? (pauseText[run?.pausedReason ?? "deviceLocked"] ?? "Sync is paused.")
        : undefined,
      retryAt,
      nextLine:
        retryAt || paused
          ? undefined
          : "Next check: when Apple Health has new data, or when you open Cubby on iPhone",
    };
  }

  const parts = [`This check: ${run.typesDone} of ${run.typesPlanned} types`];
  if (run.samples > 0) parts.push(`${formatCount(run.samples)} samples`);
  if (run.samplesPerSecond && run.samplesPerSecond >= 1)
    parts.push(`${formatCount(Math.round(run.samplesPerSecond))}/s`);
  const active = run.active.map(title);
  return {
    ...base,
    title:
      run.phase === "recent"
        ? `Getting the last ${HEALTH_RECENT_SYNC_DAYS} days first`
        : run.phase === "history"
          ? "Importing older history"
          : "Checking for new readings",
    tone: "neutral",
    syncing: true,
    runLine: parts.join(" · "),
    etaLine: etaText(run),
    nowLine: active.length
      ? `Now: ${active.slice(0, 3).join(", ")}${active.length > 3 ? ` +${active.length - 3}` : ""}`
      : undefined,
    nextLine: run.next ? `Next: ${title(run.next)}` : undefined,
    keepOpenLine:
      run.phase === "catchUp"
        ? undefined
        : "Importing continues in the background while your iPhone charges. If it pauses, open Cubby there.",
  };
}
