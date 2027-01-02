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
import {
  asRecord,
  cleanText,
  UUID_RE,
} from "~/server/generic/presentation-format";

type HealthStatus = z.infer<typeof healthStatus>;
type Tone = "neutral" | "positive" | "warning";
type Narrative = HealthStatusPresentation["narrative"];

const QUANTITY_PREFIX = "HKQuantityTypeIdentifier";
const ACTIVITY_SUMMARY_IDENTIFIER = "HKActivitySummaryTypeIdentifier";
const STALE_MEASUREMENT_MS = 86_400_000;

const MEASUREMENT_TITLES: Record<string, string> = {
  BodyMass: "Weight",
  BodyMassIndex: "Body Mass Index",
  VO2Max: "VO2 Max",
  HeartRateVariabilitySDNN: "Heart Rate Variability",
  OxygenSaturation: "Blood Oxygen",
  UVExposure: "UV Exposure",
  StepCount: "Steps",
  ActiveEnergyBurned: "Active energy",
  DistanceWalkingRunning: "Walking & running distance",
  [ACTIVITY_SUMMARY_IDENTIFIER]: "Activity Summary",
  HKWorkoutTypeIdentifier: "Workouts",
  CubbyHealthTypeWorkoutEffortRelationship: "Workout Effort Relationships",
};

const MEASUREMENT_ICONS: Record<string, string> = {
  BodyMass: "weight",
  BodyFatPercentage: "bodyComposition",
  BodyMassIndex: "bodyComposition",
  LeanBodyMass: "bodyComposition",
  HKCategoryTypeIdentifierSleepAnalysis: "sleep",
  StepCount: "steps",
  ActiveEnergyBurned: "activeEnergy",
  BasalEnergyBurned: "energyExpenditure",
  RestingHeartRate: "heartRate",
  HeartRate: "heartRate",
  HeartRateVariabilitySDNN: "heartRateVariability",
  AppleExerciseTime: "exercise",
  DietaryEnergyConsumed: "calories",
  DietaryProtein: "protein",
  DietaryCarbohydrates: "carbs",
  DietaryFatTotal: "fat",
  DietaryFiber: "fiber",
};

const CHECK_STATE_PRESENTATION: Record<
  string,
  { stateLabel: string; tone: Tone; isSyncing?: boolean }
> = {
  syncing: { stateLabel: "Syncing", tone: "neutral", isSyncing: true },
  waitingForUnlock: {
    stateLabel: "Waiting for iPhone unlock",
    tone: "warning",
  },
  needsAuthorization: {
    stateLabel: "Needs permission on iPhone",
    tone: "warning",
  },
  failed: { stateLabel: "Sync unavailable", tone: "warning" },
  unavailable: { stateLabel: "Sync unavailable", tone: "warning" },
  pausedForConsent: { stateLabel: "Sync paused", tone: "warning" },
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

const APPLE_SOURCE_PREFIXES: Record<string, string> = {
  "com.apple.health": "Apple Health",
  "com.apple.fitness": "Apple Fitness",
  "com.apple.nanosleep": "Apple Sleep & Clock",
  "com.apple.clock": "Apple Sleep & Clock",
  "com.apple.watch": "Apple Watch",
  "com.apple.nano": "Apple Watch",
  "com.apple.mobilesafari": "Safari",
  "com.apple.shortcuts": "Shortcuts",
};

const KNOWN_SOURCE_NAMES: Record<string, string> = {
  inbody: "InBody",
  withings: "Withings",
  ouraring: "Oura",
  garmin: "Garmin Connect",
  strava: "Strava",
  whoop: "WHOOP",
  peloton: "Peloton",
  fitbit: "Fitbit",
  myfitnesspal: "MyFitnessPal",
  cronometer: "Cronometer",
  macrofactor: "MacroFactor",
  loseit: "Lose It!",
  dexcom: "Dexcom",
  abbott: "FreeStyle Libre",
  omron: "OMRON",
  renpho: "Renpho",
  eufylife: "Eufy",
  polar: "Polar",
  wahoofitness: "Wahoo",
  zwift: "Zwift",
  autosleep: "AutoSleep",
  sleepcycle: "Sleep Cycle",
  hevy: "Hevy",
  strongapp: "Strong",
  nikeplus: "Nike Run Club",
  headspace: "Headspace",
  calm: "Calm",
  cubby: "Cubby",
};

const PRODUCT_TYPE_PREFIXES: Record<string, string> = {
  Watch: "Apple Watch",
  iPhone: "iPhone",
  iPad: "iPad",
};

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

const NARRATIVE_DEFAULTS = {
  title: "No iPhone connected",
  tone: "neutral" as Tone,
  syncing: false,
  runLine: null,
  etaLine: null,
  nowLine: null,
  nextLine: null,
  keepOpenLine: null,
  stalledSince: null,
  retryAt: null,
};

const EMPTY_PROVENANCE: HealthProvenancePresentation = {
  sourceName: null,
  readableSource: "Unknown source",
  bundleIdentifier: null,
  appVersion: null,
  productType: null,
  operatingSystemVersion: null,
  deviceSummary: null,
  timeZone: null,
  extraFacts: [],
};

const measurementKey = (id: string) =>
  id.startsWith(QUANTITY_PREFIX) ? id.slice(QUANTITY_PREFIX.length) : id;

function healthMeasurementTitle(identifier: string): string {
  const known = MEASUREMENT_TITLES[measurementKey(identifier)];
  if (known) return known;
  const suffix = identifier.split("TypeIdentifier").at(-1) || identifier;
  return suffix
    .replace(/^HK/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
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
    return m < 90
      ? `${m} min`
      : `${formatCount(Math.round((m / 60) * 2) / 2, 1)} h`;
  };
  if (run.etaIsLowerBound) {
    return low < 60
      ? "Still importing, time left unknown"
      : `At least ${text(low)} left`;
  }
  if (high < 45) return "Less than a minute left";
  const [a, b] = [text(low), text(high)];
  if (a === b) return `About ${a} left`;
  return a.endsWith(" min") && b.endsWith(" min")
    ? `${minutes(low)}–${b} left`
    : `${a} – ${b} left`;
}

function resolveMeasurementStatus(
  connected: boolean,
  isActiveType: boolean,
  coverage: HealthStatus["coverage"][number] | undefined,
  checkState: string | undefined,
  checkedAt: string | null,
  count: number,
  nowMs: number,
): { stateLabel: string; tone: Tone; isSyncing: boolean } {
  const fromCheck = checkState
    ? CHECK_STATE_PRESENTATION[checkState]
    : undefined;
  if (fromCheck) return { isSyncing: false, ...fromCheck };
  if (!connected)
    return { stateLabel: "Saved", tone: "neutral", isSyncing: false };
  if (!isActiveType)
    return { stateLabel: "Sync off", tone: "neutral", isSyncing: false };
  if (!coverage)
    return { stateLabel: "Not checked yet", tone: "neutral", isSyncing: false };
  if (!coverage.complete)
    return {
      stateLabel: "Backfill incomplete",
      tone: "warning",
      isSyncing: false,
    };
  if (checkedAt && nowMs - Date.parse(checkedAt) > STALE_MEASUREMENT_MS) {
    return { stateLabel: "Possibly stale", tone: "warning", isSyncing: false };
  }
  if (count === 0)
    return {
      stateLabel: "No samples returned",
      tone: "neutral",
      isSyncing: false,
    };
  return { stateLabel: "Checked", tone: "positive", isSyncing: false };
}

function buildMeasurementState(
  type: string,
  connected: boolean,
  isActiveType: boolean,
  coverage: HealthStatus["coverage"][number] | undefined,
  check: HealthStatus["checks"][number] | undefined,
  nowMs: number,
): HealthMeasurementPresentation {
  const checkedAt =
    [coverage?.checkedAt, check?.checkedAt]
      .filter((v): v is string => Boolean(v))
      .toSorted()
      .at(-1) ?? null;
  const count = Math.max(0, Math.round(coverage?.count ?? 0));
  const start = coverage?.earliest
    ? formatInstant(coverage.earliest, "dateShort")
    : null;
  const end = coverage?.latest
    ? formatInstant(coverage.latest, "dateShort")
    : null;
  return {
    type,
    title: healthMeasurementTitle(type),
    icon: MEASUREMENT_ICONS[measurementKey(type)] ?? "activity",
    supportsSeriesChart:
      type.startsWith(QUANTITY_PREFIX) || type === ACTIVITY_SUMMARY_IDENTIFIER,
    dateSpan:
      start && end ? (start === end ? start : `${start} – ${end}`) : null,
    checkedAt,
    earliestAuthorized: check?.earliestAuthorized ?? null,
    count,
    complete: coverage?.complete === true,
    ...resolveMeasurementStatus(
      connected,
      isActiveType,
      coverage,
      check?.state,
      checkedAt,
      count,
      nowMs,
    ),
  };
}

function tallyActiveHealthTypes(
  connected: boolean,
  activeTypes: ReadonlySet<string>,
  coverageByType: ReadonlyMap<string, HealthStatus["coverage"][number]>,
  checksByType: ReadonlyMap<string, HealthStatus["checks"][number]>,
) {
  let totalTypes = 0;
  let checkedTypes = 0;
  let limitedHistoryTypes = 0;
  let failedIdentifier: string | null = null;
  const byState = {
    failed: 0,
    waitingForUnlock: 0,
    needsAuthorization: 0,
    unavailable: 0,
  };
  if (connected) {
    for (const type of activeTypes) {
      const check = checksByType.get(type);
      totalTypes += 1;
      if (check?.earliestAuthorized) limitedHistoryTypes += 1;
      if (check?.state && check.state in byState) {
        byState[check.state as keyof typeof byState] += 1;
        if (check.state === "failed") failedIdentifier = type;
      }
      if (
        check?.state !== "unavailable" &&
        coverageByType.get(type)?.complete
      ) {
        checkedTypes += 1;
      }
    }
  }
  return {
    totalTypes,
    checkedTypes,
    failedTypes: byState.failed,
    failedTitle:
      byState.failed === 1 && failedIdentifier
        ? healthMeasurementTitle(failedIdentifier)
        : null,
    waitingForUnlockTypes: byState.waitingForUnlock,
    needsAuthorizationTypes: byState.needsAuthorization,
    unavailableTypes: byState.unavailable,
    limitedHistoryTypes,
  };
}

function deriveHealthRunState(
  status: Omit<HealthStatus, "presentation">,
  activeTypes: ReadonlySet<string>,
  coverageByType: ReadonlyMap<string, HealthStatus["coverage"][number]>,
  checksByType: ReadonlyMap<string, HealthStatus["checks"][number]>,
  nowMs: number,
) {
  const tallies = tallyActiveHealthTypes(
    status.connected,
    activeTypes,
    coverageByType,
    checksByType,
  );
  const run = status.connected ? status.run : null;
  const reportedAt = status.connected ? status.reportedAt : null;
  const ageMs = reportedAt ? nowMs - Date.parse(reportedAt) : Infinity;
  const working =
    run !== null &&
    (run.phase === "recent" ||
      run.phase === "history" ||
      run.phase === "catchUp");
  const isStale = Boolean(working && reportedAt && ageMs > STALE_RUN_MS);
  const isSyncing = Boolean(
    status.connected && working && ageMs <= STALE_RUN_MS,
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
  const lastCheckedAt =
    status.coverage
      .map((r) => r.checkedAt)
      .toSorted()
      .at(-1) ?? null;
  return {
    flags: {
      connected: status.connected,
      isSyncing,
      isStale,
      hasIssues,
      hasUncheckedTypes,
      isAllChecked,
      ...tallies,
      incompleteTypes,
    },
    paused: tallies.waitingForUnlockTypes > 0 || run?.phase === "paused",
    run,
    reportedAt,
    lastCheckedAt,
    nowMs,
  };
}

type HealthRunState = ReturnType<typeof deriveHealthRunState>;

function resolveHealthStatusBadge(
  s: HealthRunState,
): HealthStatusPresentation["summary"]["statusBadge"] {
  const { flags, paused } = s;
  if (!flags.connected)
    return { text: "Disconnected", tone: "neutral", icon: "offline" };
  if (flags.isStale)
    return { text: "Waiting for iPhone", tone: "warning", icon: "offline" };
  if (flags.isSyncing)
    return { text: "Syncing", tone: "neutral", icon: "sync" };
  if (paused) return { text: "Paused", tone: "warning", icon: "lock" };
  if (flags.hasIssues)
    return { text: "Needs attention", tone: "warning", icon: "warning" };
  if (flags.hasUncheckedTypes)
    return { text: "Partial history", tone: "warning", icon: "inProgress" };
  if (flags.isAllChecked)
    return { text: "Up to date", tone: "positive", icon: "check" };
  return { text: "Connected", tone: "neutral", icon: "health" };
}

function buildHealthAttentionSummary(s: HealthRunState): string | null {
  const { flags, run, nowMs } = s;
  const parts: string[] = [];
  if (flags.failedTypes > 0) {
    const retryAt = run?.nextRetryAt ?? null;
    const retry =
      retryAt && Date.parse(retryAt) > nowMs
        ? `, retrying at ${formatInstant(retryAt, "clock")}`
        : flags.isSyncing
          ? ", retrying"
          : "";
    const subject =
      flags.failedTitle ?? `${formatCount(flags.failedTypes)} types`;
    parts.push(`${subject} couldn’t sync${retry}`);
  }
  if (flags.needsAuthorizationTypes > 0) {
    parts.push(`${formatCount(flags.needsAuthorizationTypes)} need permission`);
  }
  if (!flags.isSyncing && flags.incompleteTypes > 0) {
    parts.push(
      `${formatCount(flags.incompleteTypes)} still missing older history`,
    );
  }
  if (flags.limitedHistoryTypes > 0) {
    parts.push(
      `${formatCount(flags.limitedHistoryTypes)} with limited history access`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function idleNarrativeTitle(s: HealthRunState): string {
  const { flags, paused } = s;
  if (paused) return "Paused";
  if (flags.hasIssues && flags.incompleteTypes === 0) return "Needs attention";
  if (flags.isAllChecked) return "Up to date";
  if (flags.hasUncheckedTypes) return "Partly imported";
  return "Connected";
}

function buildSyncingNarrative(run: HealthRun, base: Narrative): Narrative {
  const parts = [
    `This check: ${formatCount(run.typesDone)} of ${formatCount(run.typesPlanned)} types`,
    run.samples > 0 ? `${formatCount(run.samples)} samples` : null,
    run.samplesPerSecond && run.samplesPerSecond >= 1
      ? `${formatCount(Math.round(run.samplesPerSecond))}/s`
      : null,
  ].filter(Boolean);
  const active = run.active.map(healthMeasurementTitle);
  const title =
    run.phase === "recent"
      ? `Getting the last ${HEALTH_RECENT_SYNC_DAYS} days first`
      : run.phase === "history"
        ? "Importing older history"
        : "Checking for new readings";
  return {
    ...base,
    title,
    syncing: true,
    runLine: parts.join(" · "),
    etaLine: formatHealthEtaText(run),
    nowLine: active.length
      ? `Now: ${active.slice(0, 3).join(", ")}${active.length > 3 ? ` +${active.length - 3}` : ""}`
      : null,
    nextLine: run.next ? `Next: ${healthMeasurementTitle(run.next)}` : null,
    keepOpenLine:
      run.phase === "recent" || run.phase === "history"
        ? "Importing continues in the background while your iPhone charges. If it pauses, open Cubby there."
        : null,
  };
}

function buildHealthSyncNarrative(s: HealthRunState): Narrative {
  const { flags, paused, run, reportedAt, lastCheckedAt, nowMs } = s;
  const checkedAt = run?.lastSuccessAt ?? lastCheckedAt;
  const base: Narrative = {
    ...NARRATIVE_DEFAULTS,
    historyDone: flags.checkedTypes,
    historyTotal: Math.max(0, flags.totalTypes - flags.unavailableTypes),
    freshnessLine: checkedAt
      ? `Last checked ${formatRelative(checkedAt, nowMs)}`
      : null,
    lastCheckedAt: checkedAt,
  };
  if (!flags.connected) return base;
  if (flags.isStale && run && reportedAt) {
    return {
      ...base,
      title: "Waiting for iPhone",
      tone: "warning",
      runLine: `Last progress ${formatRelative(reportedAt, nowMs)}. Open Cubby on your iPhone to continue.`,
      stalledSince: reportedAt,
    };
  }
  if (run && flags.isSyncing) return buildSyncingNarrative(run, base);
  const retryAt =
    run?.nextRetryAt && Date.parse(run.nextRetryAt) > nowMs
      ? run.nextRetryAt
      : null;
  return {
    ...base,
    title: idleNarrativeTitle(s),
    tone: paused || !flags.isAllChecked ? "warning" : "positive",
    runLine: paused
      ? (PAUSE_TEXT[run?.pausedReason ?? "deviceLocked"] ?? "Sync is paused.")
      : null,
    nextLine: retryAt
      ? `Retrying at ${formatInstant(retryAt, "clock")}`
      : paused
        ? null
        : "Next check: when Apple Health has new data, or when you open Cubby on iPhone",
    retryAt,
  };
}

/**
 * Pure server builder for Health archive metadata presentation, unifying Web's
 * archive sync header and Swift's Health archive summary/narrative/rows.
 */
export function buildHealthStatusPresentation(
  status: Omit<HealthStatus, "presentation">,
  nowMs = Date.now(),
): HealthStatusPresentation {
  const coverageByType = new Map(status.coverage.map((r) => [r.type, r]));
  const checksByType = new Map(status.checks.map((r) => [r.type, r]));
  const activeTypes = new Set(status.types);
  const state = deriveHealthRunState(
    status,
    activeTypes,
    coverageByType,
    checksByType,
    nowMs,
  );
  const { totalTypes, checkedTypes } = state.flags;
  const allKnownTypes = [
    ...new Set([
      ...status.types,
      ...status.coverage.map((r) => r.type),
      ...status.checks.map((r) => r.type),
    ]),
  ];
  return {
    summary: {
      ...state.flags,
      totalSamples: status.coverage.reduce(
        (sum, r) => sum + Math.max(0, Math.round(r.count)),
        0,
      ),
      measurementsWithSamples: status.coverage.filter((r) => r.count > 0)
        .length,
      oldestSample:
        status.coverage
          .map((r) => r.earliest)
          .filter((v): v is string => Boolean(v))
          .toSorted()[0] ?? null,
      lastCheckedAt: state.lastCheckedAt,
      statusBadge: resolveHealthStatusBadge(state),
      progressFraction:
        status.connected && totalTypes > 0
          ? Math.min(
              checkedTypes / totalTypes,
              checkedTypes === totalTypes ? 1 : 0.99,
            )
          : null,
      progressHeadline:
        status.connected && totalTypes > 0
          ? `History imported · ${formatCount(checkedTypes)} of ${formatCount(totalTypes)} types`
          : null,
      attentionSummary: buildHealthAttentionSummary(state),
    },
    narrative: buildHealthSyncNarrative(state),
    measurements: allKnownTypes.map((type) =>
      buildMeasurementState(
        type,
        status.connected,
        activeTypes.has(type),
        coverageByType.get(type),
        checksByType.get(type),
        nowMs,
      ),
    ),
  };
}

export function readableHealthSource(rawSource: string): string {
  const trimmed = rawSource.trim();
  if (!trimmed) return "Unknown source";
  const lower = trimmed.toLowerCase();
  for (const [prefix, label] of Object.entries(APPLE_SOURCE_PREFIXES)) {
    if (
      prefix === "com.apple.health"
        ? lower === prefix || lower.startsWith(`${prefix}.`)
        : lower.startsWith(prefix)
    ) {
      return label;
    }
  }
  for (const [needle, name] of Object.entries(KNOWN_SOURCE_NAMES)) {
    if (lower.includes(needle)) return name;
  }
  if (!trimmed.includes(".") || trimmed.includes(" ")) return trimmed;
  const candidate = trimmed
    .split(".")
    .filter(
      (s) =>
        !IGNORED_BUNDLE_SEGMENTS.has(s.toLowerCase()) &&
        !UUID_RE.test(s) &&
        !(s.length >= 16 && /^[0-9a-f-]+$/i.test(s)),
    )
    .at(-1);
  if (!candidate) return trimmed;
  const words = candidate
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : trimmed;
}

function formatStatNumber(value: number): string {
  const absVal = Math.abs(value);
  return absVal >= 1000 || Math.round(value) === value
    ? formatCount(value, 0)
    : formatCount(value, absVal >= 10 ? 1 : 2);
}

function parseJsonObject(jsonString: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(jsonString));
  } catch {
    // SILENT: Non-JSON or truncated detail payloads fall back to empty provenance metadata.
    return null;
  }
}

function buildDeviceSummary(
  device: Record<string, unknown> | null,
): string | null {
  const parts: string[] = [];
  for (const key of ["manufacturer", "name", "model"] as const) {
    const part = cleanText(device?.[key]);
    if (
      part &&
      !parts.some((item) => item.toLowerCase() === part.toLowerCase())
    ) {
      parts.push(part);
    }
  }
  const hardware = cleanText(device?.hardwareVersion);
  if (hardware) parts.push(hardware);
  const software = cleanText(device?.softwareVersion);
  if (software) parts.push(`v${software}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function buildProvenanceExtraFacts(
  root: Record<string, unknown>,
): HealthProvenancePresentation["extraFacts"] {
  const facts: HealthProvenancePresentation["extraFacts"] = [];
  const add = (id: string, label: string, value: string | null) => {
    if (value) facts.push({ id, label, value });
  };
  const agg = cleanText(root.aggregationStyle);
  add(
    "aggregation",
    "Aggregation",
    agg ? agg.charAt(0).toUpperCase() + agg.slice(1) : null,
  );
  if (typeof root.count === "number" && root.count > 1) {
    add("count", "Sub-samples", formatCount(root.count, 0));
  }
  const stats = asRecord(root.discreteStatistics);
  if (stats) {
    const statParts = (
      [
        ["Min", stats.min],
        ["Avg", stats.average],
        ["Max", stats.max],
      ] as const
    ).flatMap(([label, value]) =>
      typeof value === "number" ? [`${label} ${formatStatNumber(value)}`] : [],
    );
    if (statParts.length > 0)
      add("stats", "Sample range", statParts.join(" · "));
  }
  for (const [id, label, raw] of [
    ["workout", "Activity", root.workoutActivityName],
    ["category", "Category", root.categoryLabel],
    ["classification", "Classification", root.classification],
  ] as const) {
    add(id, label, cleanText(raw));
  }
  if (asRecord(root.metadata)?.HKWasUserEntered === true) {
    add("entry", "Entry", "Entered manually");
  }
  return facts;
}

/** Pure server parser replacing Swift's `HealthProvenanceDetail.parse`. */
export function buildHealthProvenancePresentation(
  jsonString: string,
  fallbackSource = "",
): HealthProvenancePresentation {
  const root = parseJsonObject(jsonString);
  const fallbackBundle = cleanText(fallbackSource);
  if (!root) {
    return {
      ...EMPTY_PROVENANCE,
      readableSource: readableHealthSource(fallbackBundle ?? ""),
      bundleIdentifier: fallbackBundle,
    };
  }
  const revision = asRecord(root.sourceRevision);
  const sourceName = cleanText(revision?.name);
  const bundleIdentifier =
    cleanText(revision?.bundleIdentifier) ?? fallbackBundle;
  const rawProductType = cleanText(revision?.productType);
  const productMatch = rawProductType
    ? Object.entries(PRODUCT_TYPE_PREFIXES).find(([p]) =>
        rawProductType.startsWith(p),
      )
    : undefined;
  return {
    sourceName,
    readableSource: readableHealthSource(sourceName ?? bundleIdentifier ?? ""),
    bundleIdentifier,
    appVersion: cleanText(revision?.version),
    productType: rawProductType
      ? productMatch
        ? `${productMatch[1]} (${rawProductType})`
        : rawProductType
      : null,
    operatingSystemVersion: cleanText(revision?.operatingSystemVersion),
    deviceSummary: buildDeviceSummary(asRecord(root.device)),
    timeZone: cleanText(root.timeZone),
    extraFacts: buildProvenanceExtraFacts(root),
  };
}
