import type {
  HealthMeasurementPresentation,
  HealthProvenancePresentation,
  HealthRun,
  HealthStatusPresentation,
  healthStatus,
} from "@cubby/schemas/health";
import {
  HEALTH_RECENT_SYNC_DAYS,
  STALE_RUN_MS,
} from "@cubby/schemas/values/client-constants";
import type { z } from "zod";

import { formatInstant, formatRelative } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";

type HealthStatus = z.infer<typeof healthStatus>;
type Tone = "neutral" | "positive" | "warning";

const ACTIVITY_SUMMARY_IDENTIFIER = "HKActivitySummaryTypeIdentifier";
const STALE_MEASUREMENT_MS = 86_400_000;

const MEASUREMENT_TITLES: Record<string, string> = {
  HKQuantityTypeIdentifierBodyMass: "Weight",
  HKQuantityTypeIdentifierBodyMassIndex: "Body Mass Index",
  HKQuantityTypeIdentifierVO2Max: "VO2 Max",
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: "Heart Rate Variability",
  HKQuantityTypeIdentifierOxygenSaturation: "Blood Oxygen",
  HKQuantityTypeIdentifierUVExposure: "UV Exposure",
  HKQuantityTypeIdentifierStepCount: "Steps",
  HKQuantityTypeIdentifierActiveEnergyBurned: "Active energy",
  HKQuantityTypeIdentifierDistanceWalkingRunning: "Walking & running distance",
  [ACTIVITY_SUMMARY_IDENTIFIER]: "Activity Summary",
  HKWorkoutTypeIdentifier: "Workouts",
  CubbyHealthTypeWorkoutEffortRelationship: "Workout Effort Relationships",
};

const MEASUREMENT_ICONS: Record<string, string> = {
  HKQuantityTypeIdentifierBodyMass: "weight",
  HKQuantityTypeIdentifierBodyFatPercentage: "bodyComposition",
  HKQuantityTypeIdentifierBodyMassIndex: "bodyComposition",
  HKQuantityTypeIdentifierLeanBodyMass: "bodyComposition",
  HKCategoryTypeIdentifierSleepAnalysis: "sleep",
  HKQuantityTypeIdentifierStepCount: "steps",
  HKQuantityTypeIdentifierActiveEnergyBurned: "activeEnergy",
  HKQuantityTypeIdentifierBasalEnergyBurned: "energyExpenditure",
  HKQuantityTypeIdentifierRestingHeartRate: "heartRate",
  HKQuantityTypeIdentifierHeartRate: "heartRate",
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: "heartRateVariability",
  HKQuantityTypeIdentifierAppleExerciseTime: "exercise",
  HKQuantityTypeIdentifierDietaryEnergyConsumed: "calories",
  HKQuantityTypeIdentifierDietaryProtein: "protein",
  HKQuantityTypeIdentifierDietaryCarbohydrates: "carbs",
  HKQuantityTypeIdentifierDietaryFatTotal: "fat",
  HKQuantityTypeIdentifierDietaryFiber: "fiber",
};

const PAUSE_TEXT: Record<string, string> = {
  deviceLocked:
    "Unlock your iPhone to continue. Health data is locked while it’s locked.",
  consentRevoked:
    "Health sharing was turned off. Reconnect on iPhone to resume.",
  unauthorized: "Sign in again on iPhone to resume.",
  scopeSuperseded:
    "Another connection took over. Reconnect on this iPhone to resume.",
};

const KNOWN_SOURCE_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["inbody", "InBody"],
  ["withings", "Withings"],
  ["ouraring", "Oura"],
  ["garmin", "Garmin Connect"],
  ["strava", "Strava"],
  ["whoop", "WHOOP"],
  ["peloton", "Peloton"],
  ["fitbit", "Fitbit"],
  ["myfitnesspal", "MyFitnessPal"],
  ["cronometer", "Cronometer"],
  ["macrofactor", "MacroFactor"],
  ["loseit", "Lose It!"],
  ["dexcom", "Dexcom"],
  ["abbott", "FreeStyle Libre"],
  ["omron", "OMRON"],
  ["renpho", "Renpho"],
  ["eufylife", "Eufy"],
  ["polar", "Polar"],
  ["wahoofitness", "Wahoo"],
  ["zwift", "Zwift"],
  ["autosleep", "AutoSleep"],
  ["sleepcycle", "Sleep Cycle"],
  ["hevy", "Hevy"],
  ["strongapp", "Strong"],
  ["nikeplus", "Nike Run Club"],
  ["headspace", "Headspace"],
  ["calm", "Calm"],
  ["cubby", "Cubby"],
];

const IGNORED_BUNDLE_SEGMENTS = new Set([
  "com",
  "org",
  "net",
  "io",
  "app",
  "co",
  "ai",
  "health",
  "me",
]);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function healthMeasurementTitle(identifier: string): string {
  const known = MEASUREMENT_TITLES[identifier];
  if (known) return known;
  const suffix = identifier.split("TypeIdentifier").at(-1) || identifier;
  return suffix
    .replace(/^HK/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
}

function healthMeasurementIcon(identifier: string): string {
  return MEASUREMENT_ICONS[identifier] ?? "activity";
}

function healthSupportsSeriesChart(identifier: string): boolean {
  return (
    identifier.startsWith("HKQuantityTypeIdentifier") ||
    identifier === ACTIVITY_SUMMARY_IDENTIFIER
  );
}

function healthPauseText(reason: string | null | undefined): string {
  return (reason && PAUSE_TEXT[reason]) || "Sync is paused.";
}

export function formatHealthEtaText(run: HealthRun): string | null {
  const { etaLowSeconds: low, etaHighSeconds: high } = run;
  if (low === null || high === null) {
    return run.phase === "history" || run.phase === "recent"
      ? "Estimating time left…"
      : null;
  }
  if (run.phase === "recent") {
    const inner = formatHealthEtaText({ ...run, phase: "history" });
    return inner ? `${inner}, then older history` : null;
  }
  const minutes = (s: number) => Math.max(1, Math.round(s / 60));
  const text = (s: number) => {
    const m = minutes(s);
    if (m < 90) return `${m} min`;
    const hours = Math.round((m / 60) * 2) / 2;
    return `${formatCount(hours, 1)} h`;
  };
  if (run.etaIsLowerBound) {
    return low < 60
      ? "Still importing, time left unknown"
      : `At least ${text(low)} left`;
  }
  if (high < 45) return "Less than a minute left";
  const a = text(low);
  const b = text(high);
  if (a === b) return `About ${a} left`;
  if (a.endsWith(" min") && b.endsWith(" min")) {
    return `${minutes(low)}–${b} left`;
  }
  return `${a} – ${b} left`;
}

function formatDateSpan(
  earliest: string | null | undefined,
  latest: string | null | undefined,
): string | null {
  if (!earliest || !latest) return null;
  const startText = formatInstant(earliest, "dateShort");
  const endText = formatInstant(latest, "dateShort");
  return startText === endText ? startText : `${startText} – ${endText}`;
}

function buildMeasurementState(params: {
  type: string;
  connected: boolean;
  isActiveType: boolean;
  coverage: HealthStatus["coverage"][number] | undefined;
  check: HealthStatus["checks"][number] | undefined;
  nowMs: number;
}): HealthMeasurementPresentation {
  const { type, connected, isActiveType, coverage, check, nowMs } = params;
  const checkedAt =
    [coverage?.checkedAt, check?.checkedAt]
      .filter((v): v is string => Boolean(v))
      .toSorted()
      .at(-1) ?? null;
  const base = {
    type,
    title: healthMeasurementTitle(type),
    icon: healthMeasurementIcon(type),
    supportsSeriesChart: healthSupportsSeriesChart(type),
    dateSpan: formatDateSpan(coverage?.earliest, coverage?.latest),
    checkedAt,
    earliestAuthorized: check?.earliestAuthorized ?? null,
    count: Math.max(0, Math.round(coverage?.count ?? 0)),
    complete: coverage?.complete === true,
  };

  if (check?.state === "syncing") {
    return { ...base, stateLabel: "Syncing", tone: "neutral", isSyncing: true };
  }
  if (check?.state === "waitingForUnlock") {
    return {
      ...base,
      stateLabel: "Waiting for iPhone unlock",
      tone: "warning",
      isSyncing: false,
    };
  }
  if (check?.state === "needsAuthorization") {
    return {
      ...base,
      stateLabel: "Needs permission on iPhone",
      tone: "warning",
      isSyncing: false,
    };
  }
  if (check?.state === "failed" || check?.state === "unavailable") {
    return {
      ...base,
      stateLabel: "Sync unavailable",
      tone: "warning",
      isSyncing: false,
    };
  }
  if (check?.state === "pausedForConsent") {
    return {
      ...base,
      stateLabel: "Sync paused",
      tone: "warning",
      isSyncing: false,
    };
  }
  if (!connected) {
    return { ...base, stateLabel: "Saved", tone: "neutral", isSyncing: false };
  }
  if (!isActiveType) {
    return {
      ...base,
      stateLabel: "Sync off",
      tone: "neutral",
      isSyncing: false,
    };
  }
  if (!coverage) {
    return {
      ...base,
      stateLabel: "Not checked yet",
      tone: "neutral",
      isSyncing: false,
    };
  }
  if (!coverage.complete) {
    return {
      ...base,
      stateLabel: "Backfill incomplete",
      tone: "warning",
      isSyncing: false,
    };
  }
  if (checkedAt && nowMs - Date.parse(checkedAt) > STALE_MEASUREMENT_MS) {
    return {
      ...base,
      stateLabel: "Possibly stale",
      tone: "warning",
      isSyncing: false,
    };
  }
  if (base.count === 0) {
    return {
      ...base,
      stateLabel: "No samples returned",
      tone: "neutral",
      isSyncing: false,
    };
  }
  return { ...base, stateLabel: "Checked", tone: "positive", isSyncing: false };
}

interface ActiveTypeTallies {
  totalTypes: number;
  checkedTypes: number;
  failedTypes: number;
  failedTitle: string | null;
  waitingForUnlockTypes: number;
  needsAuthorizationTypes: number;
  unavailableTypes: number;
  limitedHistoryTypes: number;
}

function tallyActiveHealthTypes(
  connected: boolean,
  activeTypes: ReadonlySet<string>,
  coverageByType: ReadonlyMap<string, HealthStatus["coverage"][number]>,
  checksByType: ReadonlyMap<string, HealthStatus["checks"][number]>,
): ActiveTypeTallies {
  let totalTypes = 0;
  let checkedTypes = 0;
  let failedTypes = 0;
  let failedIdentifier: string | null = null;
  let waitingForUnlockTypes = 0;
  let needsAuthorizationTypes = 0;
  let unavailableTypes = 0;
  let limitedHistoryTypes = 0;

  if (connected) {
    for (const type of activeTypes) {
      const row = coverageByType.get(type);
      const check = checksByType.get(type);
      if (check?.earliestAuthorized) limitedHistoryTypes += 1;
      totalTypes += 1;
      if (check?.state === "failed") {
        failedTypes += 1;
        failedIdentifier = type;
      } else if (check?.state === "waitingForUnlock") {
        waitingForUnlockTypes += 1;
      } else if (check?.state === "needsAuthorization") {
        needsAuthorizationTypes += 1;
      } else if (check?.state === "unavailable") {
        unavailableTypes += 1;
      }
      if (check?.state !== "unavailable" && row?.complete) checkedTypes += 1;
    }
  }

  return {
    totalTypes,
    checkedTypes,
    failedTypes,
    failedTitle:
      failedTypes === 1 && failedIdentifier
        ? healthMeasurementTitle(failedIdentifier)
        : null,
    waitingForUnlockTypes,
    needsAuthorizationTypes,
    unavailableTypes,
    limitedHistoryTypes,
  };
}

function resolveHealthStatusBadge(params: {
  connected: boolean;
  isStale: boolean;
  isSyncing: boolean;
  paused: boolean;
  hasIssues: boolean;
  hasUncheckedTypes: boolean;
  isAllChecked: boolean;
}): HealthStatusPresentation["summary"]["statusBadge"] {
  if (!params.connected)
    return { text: "Disconnected", tone: "neutral", icon: "offline" };
  if (params.isStale)
    return { text: "Waiting for iPhone", tone: "warning", icon: "offline" };
  if (params.isSyncing)
    return { text: "Syncing", tone: "neutral", icon: "sync" };
  if (params.paused) return { text: "Paused", tone: "warning", icon: "lock" };
  if (params.hasIssues)
    return { text: "Needs attention", tone: "warning", icon: "warning" };
  if (params.hasUncheckedTypes)
    return { text: "Partial history", tone: "warning", icon: "inProgress" };
  if (params.isAllChecked)
    return { text: "Up to date", tone: "positive", icon: "check" };
  return { text: "Connected", tone: "neutral", icon: "health" };
}

function buildHealthAttentionSummary(params: {
  tallies: ActiveTypeTallies;
  incompleteTypes: number;
  isSyncing: boolean;
  nextRetryAt: string | null;
  nowMs: number;
}): string | null {
  const { tallies, incompleteTypes, isSyncing, nextRetryAt, nowMs } = params;
  const parts: string[] = [];
  if (tallies.failedTypes > 0) {
    const retry =
      nextRetryAt && Date.parse(nextRetryAt) > nowMs
        ? `, retrying at ${formatInstant(nextRetryAt, "clock")}`
        : isSyncing
          ? ", retrying"
          : "";
    const subject =
      tallies.failedTitle ?? `${formatCount(tallies.failedTypes)} types`;
    parts.push(`${subject} couldn’t sync${retry}`);
  }
  if (tallies.needsAuthorizationTypes > 0) {
    parts.push(
      `${formatCount(tallies.needsAuthorizationTypes)} need permission`,
    );
  }
  if (!isSyncing && incompleteTypes > 0) {
    parts.push(`${formatCount(incompleteTypes)} still missing older history`);
  }
  if (tallies.limitedHistoryTypes > 0) {
    parts.push(
      `${formatCount(tallies.limitedHistoryTypes)} with limited history access`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function buildIdleNarrative(params: {
  run: HealthRun | null;
  paused: boolean;
  hasIssues: boolean;
  incompleteTypes: number;
  isAllChecked: boolean;
  hasUncheckedTypes: boolean;
  retryAt: string | null;
  base: Pick<
    HealthStatusPresentation["narrative"],
    "historyDone" | "historyTotal" | "freshnessLine" | "lastCheckedAt"
  >;
}): HealthStatusPresentation["narrative"] {
  const {
    run,
    paused,
    hasIssues,
    incompleteTypes,
    isAllChecked,
    hasUncheckedTypes,
    retryAt,
    base,
  } = params;
  const title = paused
    ? "Paused"
    : hasIssues && incompleteTypes === 0
      ? "Needs attention"
      : isAllChecked
        ? "Up to date"
        : hasUncheckedTypes
          ? "Partly imported"
          : "Connected";
  const tone: Tone = paused || !isAllChecked ? "warning" : "positive";
  return {
    ...base,
    title,
    tone,
    syncing: false,
    runLine: paused
      ? healthPauseText(run?.pausedReason ?? "deviceLocked")
      : null,
    etaLine: null,
    nowLine: null,
    nextLine: retryAt
      ? `Retrying at ${formatInstant(retryAt, "clock")}`
      : paused
        ? null
        : "Next check: when Apple Health has new data, or when you open Cubby on iPhone",
    keepOpenLine: null,
    stalledSince: null,
    retryAt,
  };
}

function buildSyncingNarrative(
  run: HealthRun,
  base: Pick<
    HealthStatusPresentation["narrative"],
    "historyDone" | "historyTotal" | "freshnessLine" | "lastCheckedAt"
  >,
): HealthStatusPresentation["narrative"] {
  const title =
    run.phase === "recent"
      ? `Getting the last ${HEALTH_RECENT_SYNC_DAYS} days first`
      : run.phase === "history"
        ? "Importing older history"
        : "Checking for new readings";
  const parts = [
    `This check: ${formatCount(run.typesDone)} of ${formatCount(run.typesPlanned)} types`,
  ];
  if (run.samples > 0) parts.push(`${formatCount(run.samples)} samples`);
  if (run.samplesPerSecond && run.samplesPerSecond >= 1) {
    parts.push(`${formatCount(Math.round(run.samplesPerSecond))}/s`);
  }
  const active = run.active.map(healthMeasurementTitle);
  const nowLine = active.length
    ? `Now: ${active.slice(0, 3).join(", ")}${active.length > 3 ? ` +${active.length - 3}` : ""}`
    : null;
  return {
    ...base,
    title,
    tone: "neutral",
    syncing: true,
    runLine: parts.join(" · "),
    etaLine: formatHealthEtaText(run),
    nowLine,
    nextLine: run.next ? `Next: ${healthMeasurementTitle(run.next)}` : null,
    keepOpenLine:
      run.phase === "recent" || run.phase === "history"
        ? "Importing continues in the background while your iPhone charges. If it pauses, open Cubby there."
        : null,
    stalledSince: null,
    retryAt: null,
  };
}

function buildHealthSyncNarrative(params: {
  connected: boolean;
  isStale: boolean;
  isSyncing: boolean;
  run: HealthRun | null;
  reportedAt: string | null;
  tallies: ActiveTypeTallies;
  incompleteTypes: number;
  hasIssues: boolean;
  isAllChecked: boolean;
  hasUncheckedTypes: boolean;
  lastCheckedAt: string | null;
  nowMs: number;
}): HealthStatusPresentation["narrative"] {
  const { run, reportedAt, tallies, nowMs } = params;
  const narrativeCheckedAt = run?.lastSuccessAt ?? params.lastCheckedAt;
  const base = {
    historyDone: tallies.checkedTypes,
    historyTotal: Math.max(0, tallies.totalTypes - tallies.unavailableTypes),
    freshnessLine: narrativeCheckedAt
      ? `Last checked ${formatRelative(narrativeCheckedAt, nowMs)}`
      : null,
    lastCheckedAt: narrativeCheckedAt,
  };
  if (!params.connected) {
    return {
      ...base,
      title: "No iPhone connected",
      tone: "neutral",
      syncing: false,
      runLine: null,
      etaLine: null,
      nowLine: null,
      nextLine: null,
      keepOpenLine: null,
      stalledSince: null,
      retryAt: null,
    };
  }
  if (params.isStale && run && reportedAt) {
    return {
      ...base,
      title: "Waiting for iPhone",
      tone: "warning",
      syncing: false,
      runLine: `Last progress ${formatRelative(reportedAt, nowMs)}. Open Cubby on your iPhone to continue.`,
      etaLine: null,
      nowLine: null,
      nextLine: null,
      keepOpenLine: null,
      stalledSince: reportedAt,
      retryAt: null,
    };
  }
  if (!run || !params.isSyncing) {
    const retryAt =
      run?.nextRetryAt && Date.parse(run.nextRetryAt) > nowMs
        ? run.nextRetryAt
        : null;
    return buildIdleNarrative({
      run,
      paused: run?.phase === "paused" || tallies.waitingForUnlockTypes > 0,
      hasIssues: params.hasIssues,
      incompleteTypes: params.incompleteTypes,
      isAllChecked: params.isAllChecked,
      hasUncheckedTypes: params.hasUncheckedTypes,
      retryAt,
      base,
    });
  }
  return buildSyncingNarrative(run, base);
}

/**
 * Pure server builder for Health archive metadata presentation, unifying Web's
 * `syncNarrative` and Swift's `HealthArchiveSummary`/`HealthSyncNarrative`/
 * `HealthMeasurementRowState` (leaving only live on-device HealthKit state on iOS).
 */
export function buildHealthStatusPresentation(
  status: Omit<HealthStatus, "presentation">,
  nowMs = Date.now(),
): HealthStatusPresentation {
  const coverageByType = new Map(status.coverage.map((row) => [row.type, row]));
  const checksByType = new Map(status.checks.map((row) => [row.type, row]));
  const activeTypes = new Set(status.types);
  const tallies = tallyActiveHealthTypes(
    status.connected,
    activeTypes,
    coverageByType,
    checksByType,
  );

  const totalSamples = status.coverage.reduce(
    (sum, row) => sum + Math.max(0, Math.round(row.count)),
    0,
  );
  const measurementsWithSamples = status.coverage.filter(
    (row) => row.count > 0,
  ).length;
  const oldestSample =
    status.coverage
      .map((row) => row.earliest)
      .filter((v): v is string => Boolean(v))
      .toSorted()[0] ?? null;
  const lastCheckedAt =
    status.coverage
      .map((row) => row.checkedAt)
      .toSorted()
      .at(-1) ?? null;

  const run = status.connected ? status.run : null;
  const reportedAt = status.connected ? status.reportedAt : null;
  const isWorkingPhase =
    run !== null && ["recent", "history", "catchUp"].includes(run.phase);
  const reportedAgeMs = reportedAt ? nowMs - Date.parse(reportedAt) : Infinity;
  const isStale = Boolean(
    run &&
    reportedAt &&
    run.phase !== "idle" &&
    run.phase !== "paused" &&
    reportedAgeMs > STALE_RUN_MS,
  );
  const isSyncing = Boolean(
    status.connected && isWorkingPhase && reportedAgeMs <= STALE_RUN_MS,
  );

  const incompleteTypes = Math.max(
    0,
    tallies.totalTypes - tallies.checkedTypes - tallies.unavailableTypes,
  );
  const hasIssues =
    tallies.failedTypes > 0 ||
    tallies.waitingForUnlockTypes > 0 ||
    tallies.needsAuthorizationTypes > 0 ||
    (run?.pausedReason ?? null) !== null;
  const hasUncheckedTypes =
    tallies.totalTypes > 0 && tallies.checkedTypes < tallies.totalTypes;
  const isAllChecked =
    status.connected &&
    !isSyncing &&
    tallies.totalTypes > 0 &&
    tallies.checkedTypes === tallies.totalTypes &&
    !hasIssues;

  const progressFraction =
    status.connected && tallies.totalTypes > 0
      ? Math.min(
          tallies.checkedTypes / tallies.totalTypes,
          tallies.checkedTypes === tallies.totalTypes ? 1 : 0.99,
        )
      : null;

  const allKnownTypes = [
    ...new Set([
      ...status.types,
      ...status.coverage.map((row) => row.type),
      ...status.checks.map((row) => row.type),
    ]),
  ];

  return {
    summary: {
      connected: status.connected,
      isSyncing,
      isStale,
      hasIssues,
      hasUncheckedTypes,
      isAllChecked,
      ...tallies,
      incompleteTypes,
      totalSamples,
      measurementsWithSamples,
      oldestSample,
      lastCheckedAt,
      statusBadge: resolveHealthStatusBadge({
        connected: status.connected,
        isStale,
        isSyncing,
        paused: tallies.waitingForUnlockTypes > 0 || run?.phase === "paused",
        hasIssues,
        hasUncheckedTypes,
        isAllChecked,
      }),
      progressFraction,
      progressHeadline:
        status.connected && tallies.totalTypes > 0
          ? `History imported · ${formatCount(tallies.checkedTypes)} of ${formatCount(tallies.totalTypes)} types`
          : null,
      attentionSummary: buildHealthAttentionSummary({
        tallies,
        incompleteTypes,
        isSyncing,
        nextRetryAt: run?.nextRetryAt ?? null,
        nowMs,
      }),
    },
    narrative: buildHealthSyncNarrative({
      connected: status.connected,
      isStale,
      isSyncing,
      run,
      reportedAt,
      tallies,
      incompleteTypes,
      hasIssues,
      isAllChecked,
      hasUncheckedTypes,
      lastCheckedAt,
      nowMs,
    }),
    measurements: allKnownTypes.map((type) =>
      buildMeasurementState({
        type,
        connected: status.connected,
        isActiveType: activeTypes.has(type),
        coverage: coverageByType.get(type),
        check: checksByType.get(type),
        nowMs,
      }),
    ),
  };
}

export function readableHealthSource(rawSource: string): string {
  const trimmed = rawSource.trim();
  if (!trimmed) return "Unknown source";
  const lower = trimmed.toLowerCase();
  if (lower === "com.apple.health" || lower.startsWith("com.apple.health.")) {
    return "Apple Health";
  }
  if (lower.startsWith("com.apple.fitness")) return "Apple Fitness";
  if (
    lower.startsWith("com.apple.nanosleep") ||
    lower.startsWith("com.apple.clock")
  ) {
    return "Apple Sleep & Clock";
  }
  if (
    lower.startsWith("com.apple.watch") ||
    lower.startsWith("com.apple.nano")
  ) {
    return "Apple Watch";
  }
  if (lower.startsWith("com.apple.mobilesafari")) return "Safari";
  if (lower.startsWith("com.apple.shortcuts")) return "Shortcuts";

  for (const [needle, name] of KNOWN_SOURCE_NAMES) {
    if (lower.includes(needle)) return name;
  }

  if (!trimmed.includes(".") || trimmed.includes(" ")) return trimmed;
  const meaningful = trimmed.split(".").filter((segment) => {
    const segLower = segment.toLowerCase();
    if (IGNORED_BUNDLE_SEGMENTS.has(segLower)) return false;
    if (UUID_PATTERN.test(segment)) return false;
    if (segment.length >= 16 && /^[0-9a-f-]+$/i.test(segment)) return false;
    return true;
  });
  const candidate = meaningful.at(-1);
  if (!candidate) return trimmed;
  const words = candidate
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim();
  if (!words) return trimmed;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function readableHealthProductType(productType: string): string {
  if (productType.startsWith("Watch")) return `Apple Watch (${productType})`;
  if (productType.startsWith("iPhone")) return `iPhone (${productType})`;
  if (productType.startsWith("iPad")) return `iPad (${productType})`;
  return productType;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function formatStatNumber(value: number): string {
  const absVal = Math.abs(value);
  if (absVal >= 1000 || Math.round(value) === value)
    return formatCount(value, 0);
  if (absVal >= 10) return formatCount(value, 1);
  return formatCount(value, 2);
}

/**
 * Pure server parser replacing Swift's `HealthProvenanceDetail.parse` and
 * `HealthPresentation.readableSource`/`readableProductType`.
 */
function parseJsonObject(jsonString: string): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(jsonString));
  } catch {
    // SILENT: Non-JSON or truncated detail payloads fall back to empty provenance metadata.
    return null;
  }
}

export function buildHealthProvenancePresentation(
  jsonString: string,
  fallbackSource = "",
): HealthProvenancePresentation {
  const root = parseJsonObject(jsonString);
  if (!root) {
    const bundleIdentifier = nonEmptyString(fallbackSource);
    return {
      sourceName: null,
      readableSource: readableHealthSource(bundleIdentifier ?? ""),
      bundleIdentifier,
      appVersion: null,
      productType: null,
      operatingSystemVersion: null,
      deviceSummary: null,
      timeZone: null,
      extraFacts: [],
    };
  }

  const revision = asObject(root.sourceRevision);
  const sourceName = nonEmptyString(revision?.name);
  const bundleIdentifier =
    nonEmptyString(revision?.bundleIdentifier) ??
    nonEmptyString(fallbackSource);
  const appVersion = nonEmptyString(revision?.version);
  const rawProductType = nonEmptyString(revision?.productType);
  const operatingSystemVersion = nonEmptyString(
    revision?.operatingSystemVersion,
  );

  const device = asObject(root.device);
  const deviceParts: string[] = [];
  const pushUnique = (part: string | null) => {
    if (
      part &&
      !deviceParts.some((item) => item.toLowerCase() === part.toLowerCase())
    ) {
      deviceParts.push(part);
    }
  };
  pushUnique(nonEmptyString(device?.manufacturer));
  pushUnique(nonEmptyString(device?.name));
  pushUnique(nonEmptyString(device?.model));
  const hardware = nonEmptyString(device?.hardwareVersion);
  if (hardware) deviceParts.push(hardware);
  const software = nonEmptyString(device?.softwareVersion);
  if (software) deviceParts.push(`v${software}`);

  const extraFacts: HealthProvenancePresentation["extraFacts"] = [];
  const agg = nonEmptyString(root.aggregationStyle);
  if (agg) {
    extraFacts.push({
      id: "aggregation",
      label: "Aggregation",
      value: agg.charAt(0).toUpperCase() + agg.slice(1),
    });
  }
  if (typeof root.count === "number" && root.count > 1) {
    extraFacts.push({
      id: "count",
      label: "Sub-samples",
      value: formatCount(root.count, 0),
    });
  }
  const stats = asObject(root.discreteStatistics);
  if (stats) {
    const statParts: string[] = [];
    if (typeof stats.min === "number") {
      statParts.push(`Min ${formatStatNumber(stats.min)}`);
    }
    if (typeof stats.average === "number") {
      statParts.push(`Avg ${formatStatNumber(stats.average)}`);
    }
    if (typeof stats.max === "number") {
      statParts.push(`Max ${formatStatNumber(stats.max)}`);
    }
    if (statParts.length > 0) {
      extraFacts.push({
        id: "stats",
        label: "Sample range",
        value: statParts.join(" · "),
      });
    }
  }
  const workout = nonEmptyString(root.workoutActivityName);
  if (workout) {
    extraFacts.push({ id: "workout", label: "Activity", value: workout });
  }
  const category = nonEmptyString(root.categoryLabel);
  if (category) {
    extraFacts.push({ id: "category", label: "Category", value: category });
  }
  const classification = nonEmptyString(root.classification);
  if (classification) {
    extraFacts.push({
      id: "classification",
      label: "Classification",
      value: classification,
    });
  }
  const metadata = asObject(root.metadata);
  if (metadata?.HKWasUserEntered === true) {
    extraFacts.push({
      id: "entry",
      label: "Entry",
      value: "Entered manually",
    });
  }

  return {
    sourceName,
    readableSource: readableHealthSource(sourceName ?? bundleIdentifier ?? ""),
    bundleIdentifier,
    appVersion,
    productType: rawProductType
      ? readableHealthProductType(rawProductType)
      : null,
    operatingSystemVersion,
    deviceSummary: deviceParts.length > 0 ? deviceParts.join(" · ") : null,
    timeZone: nonEmptyString(root.timeZone),
    extraFacts,
  };
}
