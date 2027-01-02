import { z } from "zod";
import { ledgerPartyRefOut } from "./ledger-party-fields";
import { ledgerPartyShortcode } from "./identifiers";

const type = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_.-]+$/);
const instant = z.iso.datetime({ offset: true });
const identity = z.object({ type, uuid: z.uuid() });
const connection = z.object({ generation: z.uuid() });
export const healthConsent = z.object({
  types: z.array(type).min(1).max(512),
  shareWithHousehold: z.literal(true),
  generation: z.uuid(),
});
export const healthDisconnect = z.object({ erase: z.boolean() });
export const healthAck = z.object({ accepted: z.boolean() });
export const healthScope = z.object({
  member: ledgerPartyShortcode.optional(),
});
const healthSample = identity.omit({ type: true }).extend({
  start: instant,
  end: instant,
  source: z.string().max(512),
  unit: z.string().max(120).nullable(),
  value: z.number().nullable(),
  detail: z.string().max(128000).nullable(),
  parts: z.number().int().min(0).max(8192),
  label: z.string().max(400).nullable().optional(),
});
export const healthPart = identity.extend({
  ...connection.shape,
  index: z.number().int().min(0).max(8191),
  data: z.string().min(1).max(128000),
});
// Large pages keep a multi-year backfill to a few hundred requests. The client also
// caps inline detail bytes per page, so the request body stays well under a few MB.
const healthBatchSampleLimit = 2000;
export const healthBatch = connection.extend({
  type,
  samples: z.array(healthSample).max(healthBatchSampleLimit),
  deleted: z.array(z.uuid()).max(healthBatchSampleLimit),
  complete: z.boolean(),
});
const healthCheck = z.object({
  type,
  checkedAt: instant.nullable(),
  earliestAuthorized: instant.nullable(),
  state: z.enum([
    "idle",
    "syncing",
    "upToDate",
    "possiblyStale",
    "waitingForUnlock",
    "needsAuthorization",
    "pausedForConsent",
    "unavailable",
    "failed",
  ]),
});
const count = z.number().int().min(0);
const seconds = z.number().min(0).nullable();
/**
 * Non-PHI summary of the iPhone's current sync run. `historyComplete` is durable
 * backfill coverage and never drops while a refresh re-checks types; `typesDone`
 * counts only this run's work.
 */
const healthRun = z
  .object({
    phase: z.enum(["recent", "history", "catchUp", "idle", "paused"]),
    startedAt: instant.nullable(),
    typesPlanned: count,
    typesDone: count,
    historyComplete: count,
    historyTotal: count,
    samples: count,
    deletions: count,
    samplesPerSecond: seconds,
    etaLowSeconds: seconds,
    etaHighSeconds: seconds,
    etaIsLowerBound: z.boolean(),
    active: z.array(type).max(16),
    next: type.nullable(),
    pausedReason: z.string().max(64).nullable(),
    nextRetryAt: instant.nullable(),
    lastSuccessAt: instant.nullable(),
  })
  .meta({ id: "HealthRun" });
export type HealthRun = z.infer<typeof healthRun>;
export const healthProgress = connection.extend({
  checks: z.array(healthCheck).max(512),
  run: healthRun.nullable().optional(),
});
export type HealthProgress = z.infer<typeof healthProgress>;
const healthPresentationTone = z.enum(["neutral", "positive", "warning"]);

const healthMeasurementPresentation = z
  .object({
    type,
    title: z.string(),
    icon: z.string(),
    supportsSeriesChart: z.boolean(),
    stateLabel: z.string(),
    tone: healthPresentationTone,
    isSyncing: z.boolean(),
    dateSpan: z.string().nullable(),
    checkedAt: instant.nullable(),
    earliestAuthorized: instant.nullable(),
    count: z.number().nonnegative(),
    complete: z.boolean(),
  })
  .meta({ id: "HealthMeasurementPresentation" });
export type HealthMeasurementPresentation = z.infer<
  typeof healthMeasurementPresentation
>;

const healthArchiveSummaryPresentation = z
  .object({
    connected: z.boolean(),
    isSyncing: z.boolean(),
    isStale: z.boolean(),
    hasIssues: z.boolean(),
    hasUncheckedTypes: z.boolean(),
    isAllChecked: z.boolean(),
    totalTypes: count,
    checkedTypes: count,
    incompleteTypes: count,
    failedTypes: count,
    failedTitle: z.string().nullable(),
    waitingForUnlockTypes: count,
    needsAuthorizationTypes: count,
    unavailableTypes: count,
    limitedHistoryTypes: count,
    totalSamples: count,
    measurementsWithSamples: count,
    oldestSample: instant.nullable(),
    lastCheckedAt: instant.nullable(),
    statusBadge: z.object({
      text: z.string(),
      tone: healthPresentationTone,
      icon: z.string(),
    }),
    progressFraction: z.number().min(0).max(1).nullable(),
    progressHeadline: z.string().nullable(),
    attentionSummary: z.string().nullable(),
  })
  .meta({ id: "HealthArchiveSummaryPresentation" });

const healthSyncNarrativePresentation = z
  .object({
    title: z.string(),
    tone: healthPresentationTone,
    syncing: z.boolean(),
    historyDone: count,
    historyTotal: count,
    runLine: z.string().nullable(),
    etaLine: z.string().nullable(),
    nowLine: z.string().nullable(),
    nextLine: z.string().nullable(),
    keepOpenLine: z.string().nullable(),
    freshnessLine: z.string().nullable(),
    lastCheckedAt: instant.nullable(),
    stalledSince: instant.nullable(),
    retryAt: instant.nullable(),
  })
  .meta({ id: "HealthSyncNarrativePresentation" });

const healthStatusPresentation = z
  .object({
    summary: healthArchiveSummaryPresentation,
    narrative: healthSyncNarrativePresentation,
    measurements: z.array(healthMeasurementPresentation),
  })
  .meta({ id: "HealthStatusPresentation" });
export type HealthStatusPresentation = z.infer<typeof healthStatusPresentation>;

export const healthStatus = z.object({
  member: ledgerPartyShortcode,
  owner: z.boolean(),
  members: z.array(ledgerPartyRefOut),
  connected: z.boolean(),
  generation: z.uuid().nullable(),
  types: z.array(type),
  checks: z.array(healthCheck),
  run: healthRun.nullable(),
  reportedAt: instant.nullable(),
  coverage: z.array(
    z.object({
      type,
      count: z.number(),
      earliest: instant.nullable(),
      latest: instant.nullable(),
      checkedAt: instant,
      complete: z.boolean(),
    }),
  ),
  /** Server-composed archive metadata presentation (summary, sync narrative, measurement labels). */
  presentation: healthStatusPresentation.optional(),
});
export const healthBrowse = healthScope.extend({
  overlapLabels: z.array(z.string().min(1).max(64)).min(1).max(8).optional(),
  type,
  from: instant.optional(),
  before: instant.optional(),
  cursor: z
    .string()
    .max(96)
    .refine((value) => {
      const parts = value.split("/");
      const [date, id] = parts;
      return (
        parts.length === 2 &&
        instant.safeParse(date).success &&
        z.uuid().safeParse(id).success
      );
    })
    .optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const healthPage = z.object({
  samples: z.array(healthSample.omit({ detail: true })),
  nextCursor: z.string().nullable(),
});
export const healthDetail = healthScope.extend({
  ...identity.shape,
  index: z.number().int().min(0).max(8191),
});
const healthProvenancePresentation = z
  .object({
    sourceName: z.string().nullable(),
    readableSource: z.string(),
    bundleIdentifier: z.string().nullable(),
    appVersion: z.string().nullable(),
    productType: z.string().nullable(),
    operatingSystemVersion: z.string().nullable(),
    deviceSummary: z.string().nullable(),
    timeZone: z.string().nullable(),
    extraFacts: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        value: z.string(),
      }),
    ),
  })
  .meta({ id: "HealthProvenancePresentation" });
export type HealthProvenancePresentation = z.infer<
  typeof healthProvenancePresentation
>;

export const healthDetailOut = z.object({
  data: z.string(),
  parts: z.number().int(),
  /** Server-parsed provenance metadata for the sample detail payload. */
  presentation: healthProvenancePresentation.optional(),
});
export type HealthBatch = z.infer<typeof healthBatch>;
export type HealthPart = z.infer<typeof healthPart>;

export const healthSeriesInput = healthScope.extend({
  type,
  days: z.number().int().min(1).max(90),
});
const healthSeriesPoint = z
  .object({ day: z.iso.date(), value: z.number() })
  .meta({ id: "HealthSeriesPoint" });
export const healthSeriesOut = z.object({
  points: z.array(healthSeriesPoint),
  unit: z.string().nullable(),
  label: z.string(),
});
