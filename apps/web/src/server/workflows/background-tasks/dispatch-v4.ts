import { systemActor } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { shortcodeEntitySchema } from "@cubby/schemas/needs-you";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import * as Sentry from "@sentry/cloudflare";

import { findErrorCause } from "~/lib/error-diagnostics";
import { householdLocalDate, quietHoursEnd } from "~/lib/household-date";
import { nextMailCheck } from "~/lib/household-schedule";
import { aiRunOwner } from "~/server/ai/policy/call-owner";
import type { Database } from "~/server/db/database";
import {
  hasActiveJobTelemetry,
  recordDatabaseJobOutcomes,
} from "~/server/db/db-observability";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  WorkDeferredError,
  withWorkContext,
} from "~/server/errors/work-errors";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";
import {
  acquireCronGateSlot,
  claimCronGateSweep,
  getCronGateStub,
  recordCronJobOutcome,
  readCronGateSetting,
  releaseCronGateSlot,
  writeCronGateSetting,
  pauseCronGateSweep,
  renewCronGateSweep,
  settleCronGateSweep,
} from "~/server/machinery/cron-gate/client";
import { deferredWorkDelaySeconds } from "~/server/machinery/cron-gate/policy";
import type {
  CronGateJobKey,
  SweepClaimInput,
  SweepClaimResult,
} from "~/server/machinery/cron-gate/rpc";
import {
  recordDerivedDrainMetric,
  recordPassPageMetric,
} from "~/server/observability/analytics-engine";
import { createLogger } from "~/server/observability/log";
import {
  discoveryChainCursor,
  enqueueBackgroundJob,
  MAX_QUEUE_DELAY_SECONDS,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";
import { observeDatabasePhase } from "~/server/worker/db-operation-metric";
import type {
  DirectPageClaim,
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

const log = createLogger("background-v4");

/** The message's work is running elsewhere; deliver it again after a wait. */
type BackgroundJobDeferral = { retryInSeconds: number };

/**
 * Each job family loads when a message of its kind arrives. A queue isolate
 * serves a few kinds at a time, and importing every family up front held
 * every domain's schemas and services in each one (#5075). Batches still run
 * their messages serially in order; a loaded family stays cached.
 */
function lazyJob<
  Module extends Record<Name, (...args: never[]) => Promise<unknown>>,
  Name extends keyof Module,
>(load: () => Promise<Module>, name: Name): Module[Name] {
  const job = async (...args: never[]) => (await load())[name](...args);
  // SAFETY: `job` forwards its arguments to the loaded export and returns
  // its promise, so it has the export's own async signature.
  return job as Module[Name];
}

const refreshTaxonomyPredictions = lazyJob(
  () => import("~/domains/run/server/service/sweep"),
  "refreshTaxonomyPredictions",
);
const runFieldFillJob = lazyJob(
  () => import("~/server/ai/fields/fill-job"),
  "runFieldFillJob",
);
const discoverNutritionRepairs = lazyJob(
  () => import("~/domains/work/server/repo/nutrition-repair-discovery"),
  "discoverNutritionRepairs",
);
const reconcileOverdueSourceReminders = lazyJob(
  () => import("~/domains/observability/server/repo/source-freshness"),
  "reconcileOverdueSourceReminders",
);
const runRecordAnalysisJob = lazyJob(
  () => import("~/server/ai/fields/fill-job"),
  "runRecordAnalysisJob",
);
const calendarFeedStateFor = lazyJob(
  () => import("~/domains/calendar/server/repo/client"),
  "calendarFeedStateFor",
);
const reconcileEmailStates = lazyJob(
  () => import("~/domains/email/server/repo/email-purchase-decision"),
  "reconcileEmailStates",
);
const admitReceipts = lazyJob(
  () =>
    import("~/domains/retailer-capture/server/operations/admit-purchase-gap"),
  "admitReceipts",
);
const snapUnsettledForeignPurchasesFxPage = lazyJob(
  () => import("~/domains/fx/server/repo/fx-snap"),
  "snapUnsettledForeignPurchasesFxPage",
);
const pruneImageProcessingEvents = lazyJob(
  () =>
    import("~/domains/image-processing/server/repo/image-processing-history"),
  "pruneImageProcessingEvents",
);
const readImageEventPrunePage = lazyJob(
  () =>
    import("~/domains/image-processing/server/repo/image-processing-history"),
  "readImageEventPrunePage",
);
const ringDueDeviceWork = lazyJob(
  () => import("~/domains/image-processing/server/repo/image-processing-ring"),
  "ringDueDeviceWork",
);
const dispatchDueCloudImageJobs = lazyJob(
  () => import("~/domains/image-processing/server/service/dispatch"),
  "dispatchDueCloudImageJobs",
);
const extractAndStoreImageMetadata = lazyJob(
  () =>
    import("~/domains/image/server/service/image-metadata-extraction.service"),
  "extractAndStoreImageMetadata",
);
const launchMaintenanceRun = lazyJob(
  () => import("~/domains/maintenance/server/service/maintenance.service"),
  "launchMaintenanceRun",
);
const recordDailyGoalProgress = lazyJob(
  () => import("~/domains/observability/server/repo/goal-progress-day"),
  "recordDailyGoalProgress",
);
const markMealRecipeDecisionTotalsStaleForWrite = lazyJob(
  () => import("~/domains/meal/server/repo/decision-totals"),
  "markMealRecipeDecisionTotalsStaleForWrite",
);
const enumerateStaleMealRecipeDecisionTotals = lazyJob(
  () => import("~/domains/meal/server/repo/decision-totals"),
  "enumerateStaleMealRecipeDecisionTotals",
);
const processMessageIntakeJob = lazyJob(
  () =>
    import("~/domains/message-intake/server/operations/process-message-job"),
  "processMessageIntakeJob",
);
const pruneReceiptsBefore = lazyJob(
  () => import("~/domains/message-intake/server/repo/receipt-queries"),
  "pruneReceiptsBefore",
);
const runDirectProductCoverLookup = lazyJob(
  () => import("~/domains/product/server/service/cover-lookup"),
  "runDirectProductCoverLookup",
);
const wakeReadyCatalogQualityWaits = lazyJob(
  () => import("~/domains/product/server/repo/catalog-requests"),
  "wakeReadyCatalogQualityWaits",
);

const PRODUCT_CATALOG_WAKE = "productCatalogWake";
const PRODUCT_CATALOG_WAKE_GRACE_MS = 15 * 60_000;
const PRODUCT_CATALOG_OVERDUE_RECHECK_SECONDS = 60;

async function dispatchProductCoverLookup(
  db: Database,
  options: {
    wakeToken?: string;
    overdueRecheck?: boolean;
  } = {},
) {
  const { wakeToken, overdueRecheck } = options;
  const gate = getCronGateStub();
  if (gate && wakeToken) {
    const taken = await writeCronGateSetting(gate, PRODUCT_CATALOG_WAKE, null, {
      ifCurrent: wakeToken,
    });
    // The clear may already have committed before an RPC retry or redelivery.
    // An empty reservation still permits a bounded page.
    if (!taken.applied && taken.value !== null) return;
  }
  const { claimed, nextAt } = await runDirectProductCoverLookup(db, {
    skipOverdueWhenIdle: overdueRecheck === true,
  });
  const now = Date.now();
  if (
    !nextAt ||
    quietHoursEnd() ||
    (nextAt.getTime() > now && quietHoursEnd(nextAt))
  )
    return;
  const idleOverdue =
    !overdueRecheck && claimed === 0 && nextAt.getTime() <= now;
  const delaySeconds = Math.min(
    MAX_QUEUE_DELAY_SECONDS,
    Math.max(
      idleOverdue ? PRODUCT_CATALOG_OVERDUE_RECHECK_SECONDS : 0,
      Math.ceil((nextAt.getTime() - now) / 1_000),
    ),
  );
  const job = {
    version: 4,
    kind: "product_cover_lookup",
    ...(idleOverdue ? { overdueRecheck: true } : {}),
  } as const;
  if (!gate) {
    await enqueueBackgroundJob(job, { delaySeconds });
    return;
  }

  const deadline = now + delaySeconds * 1_000;
  const reservation = `${deadline}:${crypto.randomUUID()}`;
  let current = await readCronGateSetting(gate, PRODUCT_CATALOG_WAKE);
  for (;;) {
    const currentDeadline = Number(current?.split(":")[0]);
    if (
      currentDeadline >= now - PRODUCT_CATALOG_WAKE_GRACE_MS &&
      !quietHoursEnd(new Date(currentDeadline)) &&
      currentDeadline <= deadline
    )
      return;
    const result = await writeCronGateSetting(
      gate,
      PRODUCT_CATALOG_WAKE,
      reservation,
      { ifCurrent: current },
    );
    if (result.applied || result.value === reservation) break;
    current = result.value;
  }
  try {
    if (
      !(await enqueueBackgroundJob(
        { ...job, wakeToken: reservation },
        { delaySeconds },
      ))
    )
      throw new Error("Could not queue the Product lookup continuation.");
  } catch (error) {
    await writeCronGateSetting(gate, PRODUCT_CATALOG_WAKE, null, {
      ifCurrent: reservation,
    });
    throw error;
  }
}
const runProductGroupJob = lazyJob(
  () => import("~/domains/product/server/service/product-groups"),
  "runProductGroupJob",
);
const reconcileHistoricalMailDiscovery = lazyJob(
  () => import("~/domains/purchase-import/server/operations/gmail/discovery"),
  "reconcileHistoricalMailDiscovery",
);
const startMailDiscovery = lazyJob(
  () => import("~/domains/purchase-import/server/operations/gmail/discovery"),
  "startMailDiscovery",
);
const readMailImportSettings = lazyJob(
  () => import("~/domains/purchase-import/server/repo/mail-import-settings"),
  "readMailImportSettings",
);
const admitRetainedMailClassification = lazyJob(
  () =>
    import("~/domains/purchase-import/server/service/gmail/retained-classification-admission"),
  "admitRetainedMailClassification",
);
const syncVendorSenderNeedsYouForEmailPostCommit = lazyJob(
  () => import("~/domains/purchase-import/server/repo/vendor-sender-question"),
  "syncVendorSenderNeedsYouForEmailPostCommit",
);
const registerShipmentWithParcel = lazyJob(
  () => import("~/domains/shipment/server/operations/parcel-sync"),
  "registerShipmentWithParcel",
);
const syncGoogleCalendars = lazyJob(
  () => import("~/domains/calendar/server/repo/google-calendar-sync"),
  "syncGoogleCalendars",
);
const runParcelSync = lazyJob(
  () => import("~/domains/shipment/server/operations/parcel-sync"),
  "runParcelSync",
);
const pollDueTrackingLinks = lazyJob(
  () => import("~/domains/shipment/server/service/tracking-links"),
  "pollDueTrackingLinks",
);
const flagExpensiveQueries = lazyJob(
  () => import("~/server/observability/expensive-queries"),
  "flagExpensiveQueries",
);
const runDirectShopDiscovery = lazyJob(
  () => import("~/domains/shop/server/operations/sync"),
  "runDirectShopDiscovery",
);
const executeDrainStatementHistoryPage = lazyJob(
  () =>
    import("~/domains/transaction-import/server/service/drain-statement-history"),
  "executeDrainStatementHistoryPage",
);
const requestDerivedCatchUp = lazyJob(
  () => import("~/server/generic/derived/repo/rebuild"),
  "requestDerivedCatchUp",
);
const publishSnapshotPage = lazyJob(
  () => import("~/server/generic/derived/repo/rebuild"),
  "publishSnapshotPage",
);
const latestSweepMarker = lazyJob(
  () => import("~/server/generic/derived/repo/write-capture"),
  "latestSweepMarker",
);
const catchUpQualityPage = lazyJob(
  () => import("~/server/generic/derived/service/catch-up"),
  "catchUpQualityPage",
);
const catchUpDerivedPage = lazyJob(
  () => import("~/server/generic/derived/service/catch-up"),
  "catchUpDerivedPage",
);
const drainDerivedWrites = lazyJob(
  () => import("~/server/generic/derived/service/drain"),
  "drainDerivedWrites",
);
const rebuildSnapshotPage = lazyJob(
  () => import("~/server/generic/derived/service/rebuild"),
  "rebuildSnapshotPage",
);
const recoverStrandedSweeps = lazyJob(
  () => import("~/server/generic/derived/service/recompute-status"),
  "recoverStrandedSweeps",
);
const sweepDerivedTargetPage = lazyJob(
  () => import("~/server/generic/derived/service/refresh"),
  "sweepDerivedTargetPage",
);
const syncEmbeddings = lazyJob(
  () => import("~/server/generic/embedding/service/embedding-sync"),
  "syncEmbeddings",
);
const syncPhotoEmbeddings = lazyJob(
  () => import("~/server/generic/embedding/service/photo-embedding-sync"),
  "syncPhotoEmbeddings",
);
const admitDailyQuestions = lazyJob(
  () => import("~/server/generic/push/repo/admission"),
  "admitDailyQuestions",
);
const dispatchBackgroundAlerts = lazyJob(
  () => import("~/server/generic/push/repo/delivery"),
  "dispatchBackgroundAlerts",
);
const syncDeliveryLiveActivities = lazyJob(
  () => import("~/domains/observability/server/repo/delivery-live-activity"),
  "syncDeliveryLiveActivities",
);
const pruneOrphanedOAuthClients = lazyJob(
  () => import("~/server/http/oauth/oauth-consent"),
  "pruneOrphanedOAuthClients",
);
const discoverPurchases = lazyJob(
  () => import("~/server/workflows/catch-up"),
  "discoverPurchases",
);
const reconcileOrphanedHostedRuns = lazyJob(
  () => import("~/server/workflows/catch-up"),
  "reconcileOrphanedHostedRuns",
);
const executeRunStepJob = lazyJob(
  () => import("~/server/workflows/runs/run-step-executor"),
  "executeRunStepJob",
);

const loadDerivedComputes = async () =>
  (await import("~/server/workflows/derived-computes")).derivedComputes;

/** Message intake receipts are an operational ledger, kept 30 days. */
const MESSAGE_INTAKE_RETENTION_DAYS = 30;

const ORPHANED_OAUTH_CLIENT_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const IMAGE_EVENT_PRUNE_PAGE_SIZE = 500;
const SWEEP_SLOT_HOLDER_ID = "singleton";
/** A sweep page stops publishing well before its slot lapses: `SWEEP_PAGE_MAX_MS`. */
export const SWEEP_SLOT_LEASE_MS = 60_000;
const DISCOVERY_POOL = "purchase_discovery";
/** How often a running discovery step renews its `SWEEP_SLOT_LEASE_MS` lease. */
const DISCOVERY_HEARTBEAT_MS = 20_000;
/** A step still running after this stops renewing, so a hung one frees the chain. */
const DISCOVERY_MAX_RENEWAL_MS = 10 * 60_000;
/** How long a sent continuation, or a failed step's retry, keeps its claim. */
const DISCOVERY_HANDOFF_LEASE_MS = 5 * 60_000;
/**
 * Wall-time budget for looping pages inside one queue message. Kept strictly
 * <= 20% of `SWEEP_SLOT_LEASE_MS` (60s) so one message never risks outliving
 * its `CronGateDO` lease or Cloudflare Worker limits while cutting queue
 * messages, WAN forwards, DB pool setups, and `CronGateDO` RPCs by ~10-50x.
 */
export const SWEEP_MULTI_PAGE_BUDGET_MS = 10_000;
/** Hard per-message page cap even when individual pages finish very quickly. */
const SWEEP_MULTI_PAGE_MAX_PAGES = 50;
/** Recipe and ingredient writes whose totals or planned meal decision totals drain in catch-up. */
const RECIPE_TOTAL_TABLES = new Set([
  "Ingredient",
  "Recipe",
  "RecipeSection",
  "RecipeSectionIngredient",
  "RecipeSectionIngredientOption",
]);

const RECIPE_TOTALS_IMPACT_TABLES = new Set([
  ...RECIPE_TOTAL_TABLES,
  "EntityExternalId",
  "EntityLink",
  "Expense",
  "Product",
  "ProductCategory",
  "ProductUnitMapping",
  "Purchase",
]);

const FENCED_DRAIN_RETRY_DELAY_SECONDS = 2;

type DerivedDrainObligationHooks = {
  markMealStale?: typeof markMealRecipeDecisionTotalsStaleForWrite;
  markCoachingDirty?: (
    db: Database,
    writes: readonly DerivedWrite[],
    broadTables: readonly string[],
  ) => Promise<boolean>;
  requestCatchUp?: (db: Database) => Promise<boolean>;
};

/**
 * Execute each idempotent post-refresh obligation (meal decision totals
 * staleness, coaching replay dirty mark, and `derived_catch_up` wake) without
 * letting one consumer's failure erase or skip another's durable state. Any
 * failure rejects so `drainDerivedWrites` retains `DerivedDirtyTarget` rows
 * for restart / next-drain recovery.
 */
export async function runDerivedDrainObligations(
  db: Database,
  writes: readonly DerivedWrite[],
  broadTables: readonly string[],
  hooks: DerivedDrainObligationHooks = {},
): Promise<{
  staleMealRecipes: number;
  coachingDirty: boolean;
  catchUpRequested: boolean;
}> {
  const markMealStale =
    hooks.markMealStale ?? markMealRecipeDecisionTotalsStaleForWrite;
  const markCoachingDirty =
    hooks.markCoachingDirty ??
    (async (database, batch, broad) => {
      const { markCoachingReplayDirtyForTables } =
        await import("~/domains/coaching/server/repo/coaching");
      return markCoachingReplayDirtyForTables(database, batch, broad);
    });
  const requestCatchUp =
    hooks.requestCatchUp ?? ((database) => requestDerivedCatchUp(database));

  const errors: unknown[] = [];
  let staleMealRecipes = 0;
  let coachingDirty = false;
  let catchUpRequested = false;

  // A substitute ingredient sits outside its recipe's inputs, so its change
  // reaches planned decision totals only through this match; recipe totals
  // and decision totals drain in catch-up. Skip opening empty transactions for
  // tables that cannot affect MealRecipe.decisionTotals, while keeping module
  // loading and filtering isolated inside the error accumulator so independent
  // obligations still run if loading fails.
  let mealStaleWrites: readonly DerivedWrite[] = [];
  if (writes.length) {
    if (hooks.markMealStale) {
      mealStaleWrites = writes;
    } else {
      try {
        const { mealRecipeDecisionTotalsAffectsWrite } =
          await import("~/domains/meal/server/repo/decision-totals");
        mealStaleWrites = writes.filter((write) =>
          mealRecipeDecisionTotalsAffectsWrite(
            write,
            broadTables.includes(write.table),
          ),
        );
      } catch (error) {
        errors.push(error);
      }
    }
  }
  for (const write of mealStaleWrites) {
    try {
      staleMealRecipes += await publishSnapshotPage(db, (tx) =>
        markMealStale(tx, write, broadTables.includes(write.table)),
      );
    } catch (error) {
      errors.push(error);
    }
  }

  try {
    coachingDirty = await markCoachingDirty(db, writes, broadTables);
  } catch (error) {
    errors.push(error);
  }

  const decisionIds = writes.flatMap((write) =>
    write.table === "Decision" ? write.ids : [],
  );
  if (decisionIds.length) {
    try {
      const { enqueueDirectFieldFillReleases } =
        await import("~/server/ai/fields/repo/direct-field-actions");
      await enqueueDirectFieldFillReleases(db, decisionIds);
    } catch (error) {
      errors.push(error);
    }
  }

  let hasStaleMealDecisionTotals = false;
  if (
    staleMealRecipes === 0 &&
    !coachingDirty &&
    !writes.some((write) => RECIPE_TOTAL_TABLES.has(write.table)) &&
    writes.some((write) => RECIPE_TOTALS_IMPACT_TABLES.has(write.table))
  ) {
    try {
      hasStaleMealDecisionTotals =
        (await enumerateStaleMealRecipeDecisionTotals(db, null, 1)).length > 0;
    } catch (error) {
      errors.push(error);
    }
  }

  const needsCatchUp =
    staleMealRecipes > 0 ||
    coachingDirty ||
    hasStaleMealDecisionTotals ||
    writes.some((write) => RECIPE_TOTAL_TABLES.has(write.table));
  if (needsCatchUp) {
    try {
      const scheduled = await requestCatchUp(db);
      if (!scheduled) {
        throw new Error(
          "Derived catch-up wake was not enqueued (background queue unavailable)",
        );
      }
      catchUpRequested = true;
    } catch (error) {
      errors.push(error);
    }
  }

  if (errors.length > 0) {
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(
          errors,
          "One or more derived drain follow-up obligations failed",
        );
  }

  return { staleMealRecipes, coachingDirty, catchUpRequested };
}

type SingletonSweepPool =
  | "derived_conversions"
  | "derived_quality"
  | "derived_snapshot"
  | "derived_catch_up"
  | "embedding_sync"
  | "photo_embedding_sync";

type ActiveSweepPool =
  | SingletonSweepPool
  | "retention"
  | `derived_target:${string}`;

/** `PassTimings` names, matching the retired kernel Pass names. */
const SWEEP_PASS_NAMES: Record<SingletonSweepPool, string> = {
  derived_conversions: "derived.conversions",
  derived_quality: "derived.quality",
  derived_snapshot: "derived.snapshot",
  derived_catch_up: "derived.catch-up",
  embedding_sync: "embedding.sync",
  photo_embedding_sync: "photo-embedding.sync",
};

/** A sweep chain's position for `/system/pipelines`, read off its cursor. */
function cursorProgress(cursor: PageJson | null): {
  phase: string | null;
  processed: number | null;
} {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor))
    return { phase: null, processed: null };
  const named =
    typeof cursor.phase === "string"
      ? cursor.phase
      : typeof cursor.target === "string"
        ? cursor.target
        : null;
  // `purchase_discovery` counts the waves it waited for Mail import slots.
  const phase =
    named !== null &&
    typeof cursor.capacityWaits === "number" &&
    cursor.capacityWaits > 0
      ? `${named} (waiting on capacity)`
      : named;
  const processed =
    typeof cursor.processedRecords === "number"
      ? cursor.processedRecords
      : typeof cursor.processed === "number"
        ? cursor.processed
        : null;
  return { phase, processed };
}

/** Time one page and record it under `name` for `PassTimings`. */
async function timedPage<T>(
  name: string,
  run: () => Promise<T>,
  outcome: (result: T) => "ok" | "waiting" = () => "ok",
): Promise<T> {
  const started = performance.now();
  const quietHours = quietHoursEnd() !== null;
  try {
    const result = await run();
    recordPassPageMetric({
      name,
      outcome: outcome(result),
      durationMs: performance.now() - started,
      quietHours,
    });
    return result;
  } catch (error) {
    recordPassPageMetric({
      name,
      outcome: "error",
      durationMs: performance.now() - started,
      quietHours,
    });
    throw error;
  }
}

function cursorsEqual(left: PageJson | null, right: PageJson | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function findWorkDeferred(error: unknown): WorkDeferredError | undefined {
  return findErrorCause(
    error,
    (cause): cause is WorkDeferredError => cause instanceof WorkDeferredError,
  );
}

function deferredJobDelaySeconds(deferred: WorkDeferredError): number {
  const nowMs = Date.now();
  return deferredWorkDelaySeconds(deferred, {
    nowMs,
    probeFallbackAtMs: nextMailCheck(new Date(nowMs)).getTime(),
  });
}

/** Loop pages until the walk ends, a page waits, or this message's budget is spent. */
async function runSweepPages(
  cursor: PageJson | null,
  claim: DirectPageClaim,
  runPage: (
    cursor: PageJson | null,
    claim: DirectPageClaim,
  ) => Promise<DirectPageResult>,
  options: {
    respectQuietHours?: boolean;
    budgetMs?: number;
    maxPages?: number;
    passName: string;
  },
): Promise<{
  last: DirectPageResult;
  /** Where a continuation message goes on; null once the walk is done. */
  next: { cursor: PageJson | null; delaySeconds: number } | null;
}> {
  const loopStartedAt = Date.now();
  const budgetMs = options.budgetMs ?? SWEEP_MULTI_PAGE_BUDGET_MS;
  const maxPages = options.maxPages ?? SWEEP_MULTI_PAGE_MAX_PAGES;
  let currentCursor = cursor;
  let pagesRun = 0;
  while (true) {
    const pageCursor = currentCursor;
    const res = await timedPage(
      options.passName,
      async (): Promise<DirectPageResult> => {
        try {
          return await runPage(pageCursor, claim);
        } catch (error) {
          if (error instanceof SweepOwnershipLostError) throw error;
          const deferred = findWorkDeferred(error);
          if (!deferred) throw error;
          const delaySeconds = deferredJobDelaySeconds(deferred);
          log.info("sweep page deferred", {
            pass: options.passName,
            reason: deferred.probe
              ? `deferred_${deferred.probe}`
              : deferred.reason,
            delaySeconds,
          });
          return {
            cursor: pageCursor,
            done: false,
            availableAt: new Date(Date.now() + delaySeconds * 1_000),
          };
        }
      },
      (page) => (page.availableAt ? "waiting" : "ok"),
    );
    if (res.itemError)
      log.warn("sweep page skipped items", {
        pass: options.passName,
        error: res.itemError,
      });
    if (res.publish) await claim.fenced(res.publish);
    pagesRun += 1;

    if (res.done) return { last: res, next: null };

    const nextCursor = res.cursor ?? null;
    currentCursor = nextCursor;
    if (
      res.availableAt ||
      (options.respectQuietHours === true && quietHoursEnd() !== null) ||
      Date.now() - loopStartedAt >= budgetMs ||
      pagesRun >= maxPages ||
      cursorsEqual(pageCursor, nextCursor)
    ) {
      const delaySeconds = res.availableAt
        ? Math.max(
            0,
            Math.ceil((res.availableAt.getTime() - Date.now()) / 1000),
          )
        : 0;
      return { last: res, next: { cursor: nextCursor, delaySeconds } };
    }
  }
}

/**
 * Coalesces concurrent fresh sweep kickoffs onto one active chain per pool via
 * `CronGateDO` so rapid entity writes cannot fan out parallel full-table sweeps
 * and starve live `run_step` messages on `BACKGROUND_QUEUE`. Loops pages under
 * a single slot lease until work finishes, a page waits/errors, quiet hours
 * begins (for routine sweeps), or the per-message wall-time/page budget is
 * reached, then releases the slot in `finally` unless handing off to a
 * continuation message. Only a cursor names a continuation: one still at the
 * first page looks like a fresh kickoff, so its slot is released before it is
 * sent and it claims the slot again when it arrives.
 */
async function runSingletonSweepPage(
  db: Database,
  pool: ActiveSweepPool,
  cursor: PageJson | null,
  runPage: (
    cursor: PageJson | null,
    claim: DirectPageClaim,
  ) => Promise<DirectPageResult>,
  options: {
    allowWhenActive?: boolean;
    respectQuietHours?: boolean;
    budgetMs?: number;
    maxPages?: number;
    passName: string;
    leaseToken?: string;
    next: (
      cursor: PageJson | null,
      leaseToken?: string,
    ) => BackgroundJobMessage;
  },
): Promise<DirectPageResult | null> {
  const stub = getCronGateStub();
  const deferFreshOverlap = async () => {
    // An older sweep may already have passed a kind or phase whose inputs changed.
    if (pool === "derived_quality" || pool === "derived_catch_up") {
      const delaySeconds = pool === "derived_catch_up" ? 15 : 60;
      const sent = await enqueueBackgroundJob(options.next(null), {
        delaySeconds,
      });
      if (!sent)
        throw new Error(
          `Could not defer the overlapping ${pool === "derived_catch_up" ? "catch-up" : "quality"} refresh.`,
        );
    }
  };
  if (cursor === null && !options.allowWhenActive && stub) {
    const active = await stub.activeSlotCount(pool).catch(() => 0);
    if (active > 0) {
      await deferFreshOverlap();
      return null;
    }
  }
  const token = options.leaseToken ?? crypto.randomUUID();
  const slot = await acquireCronGateSlot(
    stub,
    pool,
    SWEEP_SLOT_HOLDER_ID,
    token,
    {
      maxSlots: 1,
      leaseMs: SWEEP_SLOT_LEASE_MS,
      progress: { fresh: cursor === null, ...cursorProgress(cursor) },
    },
  );
  if (!slot.acquired) {
    if (cursor === null) {
      await deferFreshOverlap();
      return null;
    }
    // An in-flight pre-deploy continuation without `leaseToken` (or a raced
    // twin) can meet an existing live lease. Re-enqueue after that lease's
    // expiry so continuations crossing deploy are not dropped.
    const delaySeconds = Math.min(
      MAX_QUEUE_DELAY_SECONDS,
      Math.max(
        5,
        slot.earliestExpiryMs !== null
          ? Math.ceil((slot.earliestExpiryMs - Date.now()) / 1000)
          : Math.ceil(SWEEP_SLOT_LEASE_MS / 1000),
      ),
    );
    const sent = await enqueueBackgroundJob(
      options.next(cursor, options.leaseToken),
      { delaySeconds },
    );
    if (!sent)
      throw new Error(
        `Could not defer the overlapping ${options.passName} continuation.`,
      );
    return null;
  }
  let slotHeld = true;
  try {
    const { last, next } = await runSweepPages(
      cursor,
      makeDirectClaim(db),
      runPage,
      options,
    );
    if (next) {
      const { cursor: nextCursor, delaySeconds } = next;
      let handoffToken: string | undefined = token;
      if (nextCursor === null) {
        await releaseCronGateSlot(stub, pool, SWEEP_SLOT_HOLDER_ID, token);
        slotHeld = false;
        handoffToken = undefined;
      } else if (delaySeconds > 0) {
        await acquireCronGateSlot(stub, pool, SWEEP_SLOT_HOLDER_ID, token, {
          maxSlots: 1,
          leaseMs: delaySeconds * 1000 + SWEEP_SLOT_LEASE_MS,
          progress: { fresh: false, ...cursorProgress(nextCursor) },
        });
      }
      const sent = await enqueueBackgroundJob(
        options.next(nextCursor, handoffToken),
        delaySeconds > 0 ? { delaySeconds } : undefined,
      );
      // The continuation holds the slot from here.
      if (sent) slotHeld = false;
      else
        throw new Error(
          `Could not enqueue the ${options.passName} continuation.`,
        );
    }
    return last;
  } finally {
    if (slotHeld) {
      await releaseCronGateSlot(stub, pool, SWEEP_SLOT_HOLDER_ID, token);
    }
  }
}

class SweepOwnershipLostError extends Error {
  constructor() {
    super("Another delivery owns this sweep now.");
    this.name = "SweepOwnershipLostError";
  }
}

/**
 * Keep one claimed `purchase-discovery` step owned while its pages run. A
 * heartbeat covers a page slower than the lease. Once another delivery owns
 * the chain, or the lease lapses unanswered, `claim` stops the page at its
 * next check. Postgres itself holds no fence: the write in flight finishes.
 */
function holdDiscoveryStep(
  db: Database,
  gate: ReturnType<typeof getCronGateStub>,
  token: string,
  expiresAtMs: number,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const startedAt = Date.now();
  let ownedUntil = expiresAtMs;
  const extend = async (leaseMs = SWEEP_SLOT_LEASE_MS) => {
    signal.throwIfAborted();
    const hold = await renewCronGateSweep(gate, DISCOVERY_POOL, token, leaseMs);
    if (!hold.held) controller.abort(new SweepOwnershipLostError());
    else ownedUntil = hold.expiresAtMs;
    signal.throwIfAborted();
  };
  /** Run `work` under a heartbeat that has stopped by the time this returns. */
  const whileOwned = async <T>(work: () => Promise<T>): Promise<T> => {
    const { call, leased, runEffect } =
      await import("~/server/lib/effect-runtime");
    // A renewal that fails is asked again at the page's next check.
    const beat = async () => {
      if (Date.now() - startedAt < DISCOVERY_MAX_RENEWAL_MS) await extend();
    };
    return runEffect(leased(DISCOVERY_HEARTBEAT_MS, call(beat), call(work)));
  };
  const check = async () => {
    signal.throwIfAborted();
    if (ownedUntil - Date.now() < SWEEP_SLOT_LEASE_MS / 2) await extend();
  };
  const direct = makeDirectClaim(db);
  const claim: DirectPageClaim = {
    ...direct,
    signal,
    fence: check,
    renew: async () => {
      await check();
      return true;
    },
    fenced: async (work) => {
      await check();
      return direct.fenced(work);
    },
  };
  return { claim, extend, whileOwned };
}

type DiscoveryDelivery = { manual: boolean; messageId?: string };

/** What a `purchase-discovery` message asks CronGate for, and by what name. */
function discoveryRequest(
  cursor: PageJson | null,
  { manual, messageId = crypto.randomUUID() }: DiscoveryDelivery,
): Pick<SweepClaimInput, "ask" | "from" | "atMs"> {
  const { chain, wake, at, sweepStartedAt } =
    discoveryChainCursor.safeParse(cursor ?? {}).data ?? {};
  if (chain) return { ask: "continue", from: chain };
  // The scheduled tick retries the same household date under new queue IDs.
  if (wake === "sweep" && at !== undefined && !manual)
    return { ask: wake, from: `daily:${at}`, atMs: at };
  const from = messageId;
  if (wake) return { ask: wake, from, atMs: at };
  // An older Worker's bare message may be a repair, so a running walk does not
  // answer it. Only a member's request is certain to be a plain start.
  if (cursor === null) return { ask: manual ? "sweep" : "repair", from };
  return {
    ask: "adopt",
    from,
    atMs: sweepStartedAt ? Date.parse(sweepStartedAt) : undefined,
  };
}

/**
 * Run the next step of the one `purchase-discovery` chain. `CronGateDO` lets
 * exactly one message claim each step (`claimSweep`) and alone records what
 * the chain owes and for whom. The cursor holds only the walk's position.
 */
async function runPurchaseDiscovery(
  db: Database,
  messageCursor: PageJson | null,
  delivery: DiscoveryDelivery,
): Promise<BackgroundJobDeferral | undefined> {
  const gate = getCronGateStub();
  const request = discoveryRequest(messageCursor, delivery);
  const { ask } = request;
  const token = crypto.randomUUID();
  const owned = await claimCronGateSweep(gate, DISCOVERY_POOL, {
    ...request,
    token,
    leaseMs: SWEEP_SLOT_LEASE_MS,
    manual: delivery.manual,
    progress: cursorProgress(messageCursor),
  });
  if (owned.status === "busy")
    return {
      retryInSeconds: Math.max(
        1,
        Math.ceil((owned.retryAtMs - Date.now()) / 1000),
      ),
    };
  if (owned.status !== "owned") {
    log.info("purchase discovery message joined or left the running sweep", {
      ask,
      outcome: owned.status,
    });
    return undefined;
  }

  const step = holdDiscoveryStep(db, gate, token, owned.expiresAtMs);
  const sendNext = async (cursor: PageJson | null, delaySeconds = 0) => {
    const position =
      cursor && typeof cursor === "object" && !Array.isArray(cursor)
        ? cursor
        : {};
    const sent = await enqueueBackgroundJob(
      {
        version: 4,
        kind: "scheduled_job",
        jobKey: "purchase-discovery",
        cursor: { ...position, chain: token },
      },
      delaySeconds > 0 ? { delaySeconds } : undefined,
    );
    if (!sent) throw new Error("Could not queue the next discovery page.");
  };
  let mailWaits = false;
  try {
    const quietEnd = owned.manual ? null : quietHoursEnd();
    if (quietEnd) {
      // The clock or the chain's member interest can change after preflight.
      // Only this claim's token can pause its step before any page starts.
      const { paused } = await pauseCronGateSweep(gate, DISCOVERY_POOL, token);
      if (paused)
        return {
          retryInSeconds: Math.max(
            1,
            Math.ceil((quietEnd.getTime() - Date.now()) / 1000),
          ),
        };
    }
    const runPage = async (
      cursor: PageJson | null,
      claim: DirectPageClaim,
    ): Promise<DirectPageResult> => {
      let targetedFallback = false;
      if (
        cursor &&
        typeof cursor === "object" &&
        !Array.isArray(cursor) &&
        cursor.targeted === true
      ) {
        if (cursor.mailWanted === true) {
          const { targeted: _t, mailWanted: _m, ...savedMailCursor } = cursor;
          const mail = await discoverPurchases(
            db,
            { ...savedMailCursor, phase: "pending_emails", mailOnly: true },
            claim,
          );
          if (!mail.done) {
            return {
              ...mail,
              cursor: {
                ...(mail.cursor &&
                typeof mail.cursor === "object" &&
                !Array.isArray(mail.cursor)
                  ? mail.cursor
                  : {}),
                targeted: true,
                mailWanted: true,
              },
            };
          }
        }
        const { runTargetedRepair } =
          await import("~/server/workflows/targeted-repair");
        const targeted = await runTargetedRepair(db, claim);
        if (targeted.fallbackToFull) {
          // Hints overflowed, a broad write arrived, or a targeted phase hit
          // its cap/deadline: fall back to the full walk.
          targetedFallback = true;
          cursor = null;
        } else {
          return {
            cursor: targeted.more ? { targeted: true } : null,
            done: !targeted.more,
          };
        }
      }
      const fxCursor =
        cursor &&
        typeof cursor === "object" &&
        !Array.isArray(cursor) &&
        cursor.phase === "fx_snap"
          ? cursor
          : null;
      if (cursor === null || fxCursor) {
        // Stamp sweepStartedAt BEFORE fx_snap and receipts run so hints
        // arriving after those phases are never cleared at sweep end.
        const sweepStartedAt =
          typeof fxCursor?.sweepStartedAt === "string"
            ? fxCursor.sweepStartedAt
            : new Date().toISOString();
        const scheduledMorning =
          typeof fxCursor?.scheduledMorning === "boolean"
            ? fxCursor.scheduledMorning
            : owned.scheduled === true && !owned.manual && !targetedFallback;
        const after =
          typeof fxCursor?.after === "string" ? fxCursor.after : null;
        const { next } = await observeDatabasePhase(
          "purchase_discovery",
          "fx_snap",
          async (report) => {
            await claim.fence(db);
            const page = await snapUnsettledForeignPurchasesFxPage(db, after);
            report({ counts: { changed: page.changed } });
            return page;
          },
        );
        const mailWanted = fxCursor?.mailWanted === true;
        if (next !== null)
          return {
            cursor: {
              phase: "fx_snap",
              after: next,
              sweepStartedAt,
              scheduledMorning,
              ...(mailWanted && { mailWanted }),
            },
            done: false,
          };
        await claim.fence(db);
        await observeDatabasePhase(
          "purchase_discovery",
          "retained_classification",
          () => admitRetainedMailClassification(db, claim.fenced),
        );
        const receiptsAdmitted = await observeDatabasePhase(
          "purchase_discovery",
          "receipts",
          () => admitReceipts(db),
        );
        if (
          await observeDatabasePhase(
            "purchase_discovery",
            "daily_questions",
            () => admitDailyQuestions(db),
          )
        )
          await enqueueBackgroundJob({ version: 4, kind: "push_deliver" });
        cursor = {
          phase: "pending_emails",
          sweepStartedAt,
          scheduledMorning,
          ...(mailWanted && { mailWanted }),
          ...(receiptsAdmitted > 0
            ? { morningCatches: { receipts: receiptsAdmitted } }
            : {}),
        };
      }
      const page = await discoverPurchases(db, cursor, claim);
      mailWaits = page.mailWaits === true;
      return page;
    };
    const { next } = await step.whileOwned(() =>
      runSweepPages(
        discoveryStepCursor(messageCursor, owned),
        step.claim,
        runPage,
        {
          passName: "purchase.discovery",
          respectQuietHours: !owned.manual && quietEnd === null,
        },
      ),
    );
    if (next) {
      await step.extend(next.delaySeconds * 1000 + DISCOVERY_HANDOFF_LEASE_MS);
      await sendNext(next.cursor, next.delaySeconds);
      return undefined;
    }
    const settled = await settleCronGateSweep(gate, DISCOVERY_POOL, token, {
      done: true,
      leaseMs: DISCOVERY_HANDOFF_LEASE_MS,
      mailWaits,
    });
    if (settled.more) await sendNext(null);
    return undefined;
  } catch (error) {
    if (error instanceof SweepOwnershipLostError) {
      log.warn("purchase discovery step lost its sweep", { ask });
      return undefined;
    }
    // Keep routine wakes with the chain while this message retries.
    await settleCronGateSweep(gate, DISCOVERY_POOL, token, {
      done: false,
      leaseMs: DISCOVERY_HANDOFF_LEASE_MS,
    }).catch((settleError) => {
      log.warn("purchase discovery step could not free its claim", {
        error: getErrorMessage(settleError),
      });
    });
    throw error;
  }
}

/** Where a claimed step starts: `null` begins a full walk. */
function discoveryStepCursor(
  messageCursor: PageJson | null,
  owned: Extract<SweepClaimResult, { status: "owned" }>,
): PageJson | null {
  if (owned.restart) {
    if (owned.full) return null;
    if (owned.targeted)
      return { targeted: true, ...(owned.mail ? { mailWanted: true } : {}) };
    return { phase: "pending_emails", mailOnly: true };
  }
  if (
    !messageCursor ||
    typeof messageCursor !== "object" ||
    Array.isArray(messageCursor)
  )
    return messageCursor;
  const { chain: _chain, ...position } = messageCursor;
  return owned.mail && (owned.full || owned.targeted)
    ? { ...position, mailWanted: true }
    : position;
}

const QUIET_HOURS_SINGLETON_SWEEPS = new Set<SingletonSweepPool>([
  "derived_snapshot",
  "embedding_sync",
  "photo_embedding_sync",
]);

const singletonSweep = (
  pool: SingletonSweepPool,
  manual = false,
  leaseToken?: string,
) => ({
  passName: SWEEP_PASS_NAMES[pool],
  respectQuietHours:
    QUIET_HOURS_SINGLETON_SWEEPS.has(pool) &&
    !(pool === "derived_snapshot" && manual),
  leaseToken,
  next: (
    cursor: PageJson | null,
    nextLeaseToken?: string,
  ): BackgroundJobMessage => ({
    version: 4,
    kind: pool,
    cursor,
    ...(nextLeaseToken ? { leaseToken: nextLeaseToken } : {}),
    // Carry the member request through every page, including across quiet hours.
    ...(pool === "derived_snapshot" && manual ? { reason: "manual" } : {}),
  }),
});

function makeDirectClaim(db: Database): DirectPageClaim {
  const controller = new AbortController();
  return {
    deadline: new Date(Date.now() + 25_000),
    signal: controller.signal,
    fence: async () => {},
    renew: async () => true,
    fenced: async (work) =>
      withTransaction(db, async (tx) => work(databaseForTransaction(tx))),
  };
}

/**
 * Whether quiet hours hold back a `purchase-discovery` message. CronGate knows
 * if a member waits for its walk, even one who asked after it was sent.
 */
async function pausedOvernight(
  message: Extract<BackgroundJobMessage, { kind: "scheduled_job" }>,
  messageId: string | undefined,
): Promise<boolean> {
  if (quietHoursEnd() === null || message.manual) return false;
  const { from } = discoveryRequest(message.cursor ?? null, {
    manual: false,
    messageId,
  });
  try {
    const { paused } = await pauseCronGateSweep(
      getCronGateStub(),
      DISCOVERY_POOL,
      from,
    );
    return paused;
  } catch (error) {
    // The claimed step must confirm it can run before it starts any page.
    log.warn("purchase discovery could not ask for a pause", {
      error: getErrorMessage(error),
    });
    return false;
  }
}

/**
 * Handles v4 background jobs that require NO Postgres connection (e.g.,
 * `calendar_invalidate`), preventing unnecessary Neon wakeups (ADR 0036).
 * Returns `true` if the message was handled without opening Postgres.
 */
export async function handleZeroDbBackgroundJob(
  message: BackgroundJobMessage,
  messageId?: string,
): Promise<boolean> {
  if (
    message.kind === "scheduled_job" &&
    message.jobKey === "purchase-discovery"
  )
    return pausedOvernight(message, messageId);
  if (message.kind !== "calendar_invalidate") return false;
  const state = await calendarFeedStateFor(message.origin);
  await state.markDirty(message.reason);
  return true;
}

const wakeCloudImageJobs = (delaySeconds = 0) =>
  enqueueBackgroundJob(
    { version: 4, kind: "cloud_image_jobs" },
    { delaySeconds },
  );

async function runDerivedSnapshotSweep(
  db: Database,
  cursor: PageJson | null,
  manual: boolean,
  leaseToken?: string,
): Promise<void> {
  const computes = await loadDerivedComputes();
  await runSingletonSweepPage(
    db,
    "derived_snapshot",
    cursor,
    (currentCursor, claim) =>
      rebuildSnapshotPage(db, computes, currentCursor, claim),
    singletonSweep("derived_snapshot", manual, leaseToken),
  );
}

async function runScheduledJob(
  db: Database,
  jobKey: CronGateJobKey,
  cursor: PageJson | null = null,
  manual = false,
  messageId?: string,
  leaseToken?: string,
): Promise<BackgroundJobDeferral | undefined> {
  const startedAtMs = Date.now();
  const stub = getCronGateStub();
  try {
    switch (jobKey) {
      case "orphan-run-reconcile":
        await reconcileOrphanedHostedRuns(db);
        break;
      case "mailbox-discovery": {
        // The Gmail provider module reaches the email repository; load it
        // with the job that uses it.
        const { gmailOAuthConfigured } =
          await import("~/domains/purchase-import/server/repo/gmail/provider");
        if (gmailOAuthConfigured()) {
          const txRunner = <T>(work: (tx: Database) => Promise<T>) =>
            withTransaction(db, async (tx) => work(databaseForTransaction(tx)));
          const historyEnabled = Boolean(
            (await txRunner(readMailImportSettings)).historyEnabledAt,
          );
          await reconcileHistoricalMailDiscovery(db, txRunner, {
            after: undefined,
            historyEnabled,
          });
          await startMailDiscovery(db, {
            pageTransaction: txRunner,
            skipZeroWorkNewMail: true,
          });
        }
        break;
      }
      case "tracking-link-poll":
        await pollDueTrackingLinks(db, { limit: 6, budgetMs: 90_000 });
        await flagExpensiveQueries(db).catch((error) => {
          log.warn("expensive query check failed", {
            error: getErrorMessage(error),
          });
        });
        break;
      case "parcel-sync":
        await runParcelSync(db, "hourly");
        break;
      case "calendar-sync": {
        const { googleCalendarOAuthConfigured } =
          await import("~/domains/calendar/server/repo/google-calendar-client");
        if (googleCalendarOAuthConfigured()) {
          await syncGoogleCalendars(db, {
            trigger: "scheduled",
            force: manual,
          });
        }
        break;
      }
      case "shop-sync":
        await runDirectShopDiscovery(db);
        break;
      case "oauth-client-prune":
        await pruneOrphanedOAuthClients(db, {
          createdBefore: new Date(
            Date.now() - ORPHANED_OAUTH_CLIENT_MIN_AGE_MS,
          ),
        });
        break;
      case "product-cover-lookup": {
        await dispatchProductCoverLookup(db);
        break;
      }
      case "daily-maintenance": {
        // Launch maintenance and each independent projection even if one rejects.
        const householdDate = householdLocalDate(new Date());
        const [maintenance, quality, conversions, goalProgress] =
          await Promise.allSettled([
            // Run now already started its own pass (`runScheduledJobNow`).
            manual ||
              Sentry.withMonitor(
                "daily-maintenance",
                () =>
                  launchMaintenanceRun(db, systemActor(), { householdDate }),
                {
                  schedule: { type: "interval", value: 1, unit: "day" },
                  checkinMargin: 25 * 60,
                  maxRuntime: 30,
                  failureIssueThreshold: 1,
                  recoveryThreshold: 1,
                },
              ),
            enqueueBackgroundJob({ version: 4, kind: "derived_quality" }),
            enqueueBackgroundJob({ version: 4, kind: "derived_conversions" }),
            enqueueBackgroundJob({ version: 4, kind: "daily_goal_progress" }),
          ]);
        // Best effort: a missed day only leaves a gap in the trend.
        if (goalProgress.status === "rejected")
          log.warn("daily_goal_progress_enqueue_failed", {
            error: getErrorMessage(goalProgress.reason),
          });
        if (maintenance.status === "rejected") throw maintenance.reason;
        // Daily lightweight backstop for stale Recipe.totals, MealRecipe.decisionTotals,
        // unindexed SearchDocuments and lost derived wakes; the full-DB
        // `derived-rebuild` snapshot sweep runs weekly.
        await enqueueBackgroundJob({
          version: 4,
          kind: "derived_catch_up",
          cursor: { phase: "recipe_totals" },
        });
        await enqueueBackgroundJob({ version: 4, kind: "derived_drain" });
        await reconcileOverdueSourceReminders(db);
        const { USDAClient } = await import("~/server/clients/usda");
        const { requestUsdaRelease } =
          await import("~/domains/usda-release/server/service/client");
        await discoverNutritionRepairs(
          db,
          new USDAClient(requestUsdaRelease()),
        );
        if (quality.status === "rejected") throw quality.reason;
        if (conversions.status === "rejected") throw conversions.reason;
        break;
      }
      case "retention": {
        await runSingletonSweepPage(
          db,
          "retention",
          cursor,
          async (currentCursor) => {
            const parsedCursor =
              currentCursor &&
              typeof currentCursor === "object" &&
              "id" in currentCursor &&
              "occurredAt" in currentCursor &&
              typeof currentCursor.id === "string" &&
              typeof currentCursor.occurredAt === "string"
                ? { id: currentCursor.id, occurredAt: currentCursor.occurredAt }
                : null;
            if (parsedCursor === null) {
              await pruneReceiptsBefore(
                db,
                new Date(
                  Date.now() - MESSAGE_INTAKE_RETENTION_DAYS * 86_400_000,
                ),
              );
            }
            const processed =
              currentCursor &&
              typeof currentCursor === "object" &&
              "processed" in currentCursor &&
              typeof currentCursor.processed === "number"
                ? currentCursor.processed
                : 0;
            const page = await readImageEventPrunePage(
              db,
              parsedCursor,
              IMAGE_EVENT_PRUNE_PAGE_SIZE,
            );
            if (page.ids.length > 0) {
              await pruneImageProcessingEvents(db, page.ids);
            }
            const advanced =
              page.next &&
              (page.next.id !== parsedCursor?.id ||
                page.next.occurredAt !== parsedCursor?.occurredAt);
            return advanced && page.next
              ? {
                  cursor: {
                    phase: "image_events",
                    id: page.next.id,
                    occurredAt: page.next.occurredAt,
                    processed: processed + page.ids.length,
                  },
                  done: false,
                }
              : { cursor: null, done: true };
          },
          {
            passName: "retention",
            respectQuietHours: !manual,
            leaseToken,
            next: (nextCursor, nextLeaseToken) => ({
              version: 4,
              kind: "scheduled_job",
              jobKey: "retention",
              cursor: nextCursor,
              ...(nextLeaseToken ? { leaseToken: nextLeaseToken } : {}),
              ...(manual ? { manual: true } : {}),
            }),
          },
        );
        break;
      }
      case "purchase-discovery": {
        const deferral = await runPurchaseDiscovery(db, cursor, {
          manual,
          messageId,
        });
        if (deferral) return deferral;
        break;
      }
      case "embedding-sync":
        await runSingletonSweepPage(
          db,
          "embedding_sync",
          null,
          (currentCursor, claim) => syncEmbeddings(db, currentCursor, claim),
          singletonSweep("embedding_sync"),
        );
        break;
      case "photo-embedding-sync":
        await runSingletonSweepPage(
          db,
          "photo_embedding_sync",
          null,
          (currentCursor, claim) =>
            syncPhotoEmbeddings(db, currentCursor, claim),
          singletonSweep("photo_embedding_sync"),
        );
        break;
      case "derived-rebuild": {
        await runDerivedSnapshotSweep(db, null, manual);
        break;
      }
      default: {
        const unreachable: never = jobKey;
        throw new Error(`Unhandled scheduled job: ${String(unreachable)}`);
      }
    }
    await recordCronJobOutcome(stub, jobKey, {
      startedAtMs,
      finishedAtMs: Date.now(),
      status: "ok",
    });
    return undefined;
  } catch (error) {
    const deferred =
      jobKey === "purchase-discovery" ? undefined : findWorkDeferred(error);
    if (deferred) {
      const delaySeconds = deferredJobDelaySeconds(deferred);
      const sent = await enqueueBackgroundJob(
        {
          version: 4,
          kind: "scheduled_job",
          jobKey,
          ...(cursor !== null ? { cursor } : {}),
          ...(manual ? { manual: true } : {}),
        },
        { delaySeconds },
      );
      if (!sent) throw error;
      log.info("scheduled job deferred", {
        jobKey,
        reason: deferred.probe ? `deferred_${deferred.probe}` : deferred.reason,
        delaySeconds,
      });
      return undefined;
    }
    await recordCronJobOutcome(stub, jobKey, {
      startedAtMs,
      finishedAtMs: Date.now(),
      status: "error",
      error: getErrorMessage(error),
    });
    throw error;
  }
}

/**
 * Executes one typed v4 `BACKGROUND_QUEUE` job directly against Postgres
 * without kernel ScopeDirty/Ask/Pass orchestration (ADR 0036).
 */
export async function executeBackgroundJobV4(
  db: Database,
  message: BackgroundJobMessage,
  /** The queue's own message ID, the same on every redelivery. */
  messageId?: string,
  attempts = 1,
): Promise<BackgroundJobDeferral | undefined> {
  return withWorkContext(async () => {
    if (message.kind !== "scheduled_job") {
      try {
        await runBackgroundJobV4(db, message, attempts);
      } catch (error) {
        const deferred =
          message.kind === "run_step" ? undefined : findWorkDeferred(error);
        if (!deferred) throw error;
        const delaySeconds = deferredJobDelaySeconds(deferred);
        const sent = await enqueueBackgroundJob(message, { delaySeconds });
        if (!sent) throw error;
        log.info("background job deferred", {
          kind: message.kind,
          reason: deferred.probe
            ? `deferred_${deferred.probe}`
            : deferred.reason,
          delaySeconds,
        });
      }
      return undefined;
    }
    return timedPage(`scheduled.${message.jobKey}`, () =>
      runScheduledJob(
        db,
        message.jobKey,
        message.cursor ?? null,
        message.manual === true,
        messageId,
        message.leaseToken,
      ),
    );
  });
}

const renewConversionPage = lazyJob(
  () => import("~/server/workflows/derived-computes"),
  "renewConversionPage",
);

async function runQualitySweep(
  db: Database,
  raw: PageJson | undefined,
  kind: "derived_quality" | "derived_conversions" = "derived_quality",
  leaseToken?: string,
) {
  const cursor = raw ?? null;
  await runSingletonSweepPage(
    db,
    kind,
    cursor,
    (currentCursor, claim) =>
      kind === "derived_quality"
        ? catchUpQualityPage(db, currentCursor, claim.deadline.getTime())
        : renewConversionPage(db, currentCursor),
    singletonSweep(kind, false, leaseToken),
  );
}

/**
 * Queue the drain that a skipped one owes. Every wake during a burst skips, so
 * a gate slot lets one of them queue it for the rest. The slot lapses halfway
 * to that drain, so a wake that relies on it always looked at the queue first.
 */
async function recheckDrainLater(
  gate: ReturnType<typeof getCronGateStub>,
  { reason, ms }: { reason: string; ms: number },
): Promise<void> {
  const delaySeconds = Math.max(1, Math.ceil(ms / 1000));
  const pool = `derived_drain:${reason}`;
  const token = crypto.randomUUID();
  // Without an answer from the gate, an extra drain is the safe side.
  const slot = await acquireCronGateSlot(
    gate,
    pool,
    SWEEP_SLOT_HOLDER_ID,
    token,
    { maxSlots: 1, leaseMs: delaySeconds * 500 },
  ).catch(() => null);
  if (slot && !slot.acquired) return;
  try {
    if (
      !(await enqueueBackgroundJob(
        { version: 4, kind: "derived_drain" },
        { delaySeconds },
      ))
    )
      throw new Error("Could not queue the derived drain's recheck.");
  } catch (error) {
    // This message retries, and must find the slot free to queue it then.
    await releaseCronGateSlot(gate, pool, SWEEP_SLOT_HOLDER_ID, token);
    throw error;
  }
}

async function runDerivedDrainJob(
  db: Database,
  redelivery: boolean,
): Promise<void> {
  const computes = await loadDerivedComputes();
  // Rechecks coalesce through the gate. Without one (tests), each wake drains.
  const gate = getCronGateStub();
  const loopStartedAt = Date.now();
  let pagesRun = 0;
  let anyNotSkipped = false;
  let retiredInputs = false;
  let lastOutcome: Awaited<ReturnType<typeof drainDerivedWrites>> | null = null;

  while (true) {
    const outcome = await timedPage("derived.drain", () =>
      drainDerivedWrites(db, computes, {
        groupBursts: gate !== null,
        reconcilers: {
          emailState: async (database, ids) => {
            await reconcileEmailStates(database, ids);
          },
        },
        afterRefresh: async (writes, broadTables) => {
          await runDerivedDrainObligations(db, writes, broadTables);
          const [
            { loadDuplicateTypeRegistry },
            { evaluateCapturedDuplicateWrites },
            { recordTargetedHintsFromDerivedWrites },
          ] = await Promise.all([
            import("~/server/entity-kernel/plugins"),
            import("~/server/generic/duplicates/incremental"),
            import("~/server/workflows/targeted-repair"),
          ]);
          const broadTableSet = new Set(broadTables);
          await evaluateCapturedDuplicateWrites(
            db,
            await loadDuplicateTypeRegistry(),
            writes,
            broadTableSet,
          );
          await recordTargetedHintsFromDerivedWrites(db, writes, broadTableSet);
        },
      }),
    );
    if (outcome.drained > 0) retiredInputs = true;
    lastOutcome = outcome;
    pagesRun += 1;
    if (outcome.lagMs !== null)
      recordDerivedDrainMetric({
        outcome: outcome.failure ? "error" : "ok",
        lagMs: outcome.lagMs,
        rows: outcome.drained,
        refreshed: outcome.refreshed,
      });
    if (!outcome.skipped) anyNotSkipped = true;

    const shouldContinue =
      outcome.more &&
      !outcome.skipped &&
      !outcome.failure &&
      outcome.fenced.length === 0 &&
      pagesRun < SWEEP_MULTI_PAGE_MAX_PAGES &&
      Date.now() - loopStartedAt < SWEEP_MULTI_PAGE_BUDGET_MS;
    if (!shouldContinue) break;
  }

  if (retiredInputs || redelivery) await wakeReadyCatalogQualityWaits(db);
  if (anyNotSkipped) {
    const { compactEntityKindCounts } =
      await import("~/domains/dashboard/server/repo/dashboard");
    await compactEntityKindCounts(db);
  }
  if (lastOutcome?.failure)
    throw lastOutcome.failure instanceof Error
      ? lastOutcome.failure
      : new Error(String(lastOutcome.failure), { cause: lastOutcome.failure });
  if (lastOutcome?.recheck) {
    if (gate) await recheckDrainLater(gate, lastOutcome.recheck);
  } else if (lastOutcome?.more)
    await enqueueBackgroundJob(
      { version: 4, kind: "derived_drain" },
      lastOutcome.fenced.length > 0
        ? { delaySeconds: FENCED_DRAIN_RETRY_DELAY_SECONDS }
        : undefined,
    );
  else if (lastOutcome && !lastOutcome.skipped) {
    await recoverStrandedSweeps(db, async (target) =>
      gate
        ? (await gate
            .activeSlotCount(`derived_target:${target}`)
            .catch(() => 1)) > 0
        : false,
    );
  }
}

async function dispatchFieldFill(
  db: Database,
  message: Extract<BackgroundJobMessage, { kind: "field_fill" }>,
) {
  const outcomes = await runFieldFillJob(db, {
    entity: shortcodeEntitySchema.parse(message.entity),
    recordId: message.recordId,
    fields: message.fields,
    runId: message.runId,
  });
  if (hasActiveJobTelemetry()) {
    const counts = { written: 0, review: 0, kept: 0, skipped: 0 };
    for (const { result } of outcomes) counts[result]++;
    recordDatabaseJobOutcomes({
      fieldFillWritten: counts.written,
      fieldFillReview: counts.review,
      fieldFillKept: counts.kept,
      fieldFillSkipped: counts.skipped,
    });
  }
}

async function runLocationInventoryJob(
  db: Database,
  locationId: string | undefined,
): Promise<void> {
  if (!locationId) return;
  const vision = await import("~/server/ai/enrichment/location-vision");
  try {
    await vision.detectInventoryItems(
      db,
      parseEntityId("location", locationId),
      aiRunOwner(null),
    );
  } catch (error) {
    if (error instanceof vision.LocationHasNoImagesToAnalyzeError) return;
    if (!findWorkDeferred(error)) {
      log.warn("location_inventory failed", {
        locationId,
        error: getErrorMessage(error),
      });
    }
    throw error;
  }
}

export async function runDerivedCatchUpPostWork(db: Database): Promise<void> {
  const [
    { refreshDirtyCoachingMembers },
    { USDAClient },
    { requestUsdaRelease },
    { backfillPendingHealthDays, reconcilePendingHealthTombstones },
    { archivePendingHealthReadings, drainPendingHealthArchiveDeletions },
    { getArchiveBucket },
  ] = await Promise.all([
    import("~/domains/coaching/server/service/coaching.service"),
    import("~/server/clients/usda"),
    import("~/domains/usda-release/server/service/client"),
    import("~/domains/health/server/repo/archive"),
    import("~/domains/health/server/repo/health-archive-r2"),
    import("~/server/cf-env"),
  ]);
  await refreshDirtyCoachingMembers(db, new USDAClient(requestUsdaRelease()));
  const archiveBucket = getArchiveBucket();
  // Drain any orphaned, superseded, or previously failed R2 PHI erasure rows
  // BEFORE archival so archival errors can never starve PHI deletion retries.
  await drainPendingHealthArchiveDeletions(db, archiveBucket, {
    minAgeMs: 120_000,
    limit: 100,
  });
  let healthBackfill: { more: boolean } = { more: false };
  let healthReconcile: { more: boolean } = { more: false };
  let healthArchive: { more: boolean } = { more: false };
  try {
    try {
      healthBackfill = await backfillPendingHealthDays(db);
    } catch (backfillError) {
      // SILENT: isolate backfill failures so tombstone reconciliation,
      // archival, and trailing PHI deletion drain still execute.
      log.error("Health day backfill failed during derived_catch_up", {
        error: backfillError,
      });
    }
    if (archiveBucket) {
      try {
        healthReconcile = await reconcilePendingHealthTombstones(
          db,
          archiveBucket,
          { maxStreams: 6 },
        );
      } catch (reconcileError) {
        // SILENT: isolate tombstone reconciliation failures so archival and
        // trailing PHI deletion drain still execute.
        log.error(
          "Health tombstone reconciliation failed during derived_catch_up",
          { error: reconcileError },
        );
      }
      healthArchive = await archivePendingHealthReadings(db, archiveBucket, {
        maxMonths: 6,
        pruneAfterArchive: true,
      });
    }
  } finally {
    // Best-effort trailing drain for newly superseded or rolled-back keys;
    // wrapped so backfill, reconciliation, or archival errors still never skip
    // deletion drain.
    await drainPendingHealthArchiveDeletions(db, archiveBucket, {
      minAgeMs: 120_000,
      limit: 100,
    }).catch((drainError) => {
      // SILENT: durable HealthArchiveDeletion outbox rows remain for next pass.
      log.error("Trailing health archive deletion drain failed", {
        error: drainError,
      });
    });
  }
  if (healthBackfill.more || healthReconcile.more || healthArchive.more) {
    await enqueueBackgroundJob({
      version: 4,
      kind: "derived_catch_up",
    });
  }
}

async function runBackgroundJobV4(
  db: Database,
  message: Exclude<BackgroundJobMessage, { kind: "scheduled_job" }>,
  attempts: number,
): Promise<void> {
  switch (message.kind) {
    case "calendar_invalidate":
      await handleZeroDbBackgroundJob(message);
      return;
    case "run_step":
      await executeRunStepJob(db, {
        runId: message.runId,
        purpose: message.purpose,
        reason: message.reason,
      });
      return;
    case "taxonomy_refresh":
      return refreshTaxonomyPredictions(db, message);
    case "field_fill":
      return dispatchFieldFill(db, message);
    case "record_analysis":
      await runRecordAnalysisJob(db, {
        entity: message.entity,
        recordId: message.recordId,
      });
      return;
    case "derived_conversions":
    case "derived_quality":
      return runQualitySweep(
        db,
        message.cursor,
        message.kind,
        message.leaseToken,
      );
    case "derived_snapshot": {
      await runDerivedSnapshotSweep(
        db,
        message.cursor ?? null,
        message.reason === "manual",
        message.leaseToken,
      );
      return;
    }
    case "derived_drain":
      await runDerivedDrainJob(db, attempts > 1);
      return;
    case "derived_target_sweep": {
      const { target } = message;
      const computes = await loadDerivedComputes();
      const finalPage = await runSingletonSweepPage(
        db,
        `derived_target:${target}`,
        message.cursor ?? null,
        (currentCursor) =>
          sweepDerivedTargetPage(db, computes, target, currentCursor),
        {
          // Per target, so Pass pages shows which declaration a sweep's time goes to.
          passName: `derived.target-sweep:${target}`,
          leaseToken: message.leaseToken,
          next: (cursor, nextLeaseToken) => ({
            version: 4,
            kind: "derived_target_sweep",
            target,
            cursor,
            ...(nextLeaseToken ? { leaseToken: nextLeaseToken } : {}),
          }),
        },
      );
      const finished = finalPage?.done === true;
      // By-ID markers stay pending until the whole target pass settles.
      if (finished && target === "product.dataQuality")
        await enqueueBackgroundJob({
          version: 4,
          kind: "product_cover_lookup",
        });
      if (finished)
        log.info("derived target sweep finished", {
          target,
          resumedFrom: message.cursor ? "continuation" : "start",
        });
      // A request this chain absorbed while it ran still owes a sweep; the
      // chain's slot is free now, so the next one is not dropped.
      if (finished && (await latestSweepMarker(db, target)) > 0)
        await enqueueBackgroundJob({
          version: 4,
          kind: "derived_target_sweep",
          target,
        });
      return;
    }
    case "derived_catch_up": {
      // Continuations queued by a pre-split Worker retain their exact position.
      if (cursorProgress(message.cursor ?? null).phase === "quality") {
        return runQualitySweep(
          db,
          message.cursor,
          "derived_quality",
          message.leaseToken,
        );
      }
      const initialCursor =
        message.cursor ??
        (message.entity && message.recordId
          ? {
              phase: "recipe_totals",
              afterRecipeId: null,
              kindIndex: 0,
              skippedIds: [],
              dirtySearchRefs: [
                { entityKind: message.entity, entityId: message.recordId },
              ],
              processed: 0,
            }
          : null);
      const computes = await loadDerivedComputes();
      const catchUpPage = await runSingletonSweepPage(
        db,
        "derived_catch_up",
        initialCursor,
        (currentCursor, claim) =>
          catchUpDerivedPage(db, computes, currentCursor, claim),
        {
          allowWhenActive: initialCursor !== null,
          ...singletonSweep("derived_catch_up", false, message.leaseToken),
        },
      );
      if (catchUpPage?.done) {
        await runDerivedCatchUpPostWork(db);
      }
      return;
    }
    case "embedding_sync":
      await runSingletonSweepPage(
        db,
        "embedding_sync",
        message.cursor ?? null,
        (currentCursor, claim) => syncEmbeddings(db, currentCursor, claim),
        singletonSweep("embedding_sync", false, message.leaseToken),
      );
      return;
    case "photo_embedding_sync":
      await runSingletonSweepPage(
        db,
        "photo_embedding_sync",
        message.cursor ?? null,
        (currentCursor, claim) => syncPhotoEmbeddings(db, currentCursor, claim),
        singletonSweep("photo_embedding_sync", false, message.leaseToken),
      );
      return;
    case "image_metadata":
      await extractAndStoreImageMetadata(
        db,
        parseEntityId("image", message.imageId),
      );
      await wakeCloudImageJobs();
      return;
    case "cloud_image_jobs":
      await dispatchDueCloudImageJobs(db, { wake: wakeCloudImageJobs });
      return;
    case "product_cover_lookup": {
      await dispatchProductCoverLookup(db, {
        wakeToken: message.wakeToken,
        overdueRecheck: message.overdueRecheck,
      });
      return;
    }
    case "recipe_cover": {
      const { recipeShortcode, coverUrls, grantId, ...job } = message;
      const { addRecipeCover } =
        await import("~/domains/retailer-capture/server/operations/recipe-cover");
      await addRecipeCover(
        db,
        {
          grantId,
          member: { userId: job.userId, ledgerPartyId: job.ledgerPartyId },
        },
        { recipeShortcode, coverUrls },
        "job",
      );
      return;
    }
    case "product_group":
      await runProductGroupJob(db, parseEntityId("product", message.productId));
      return;
    case "location_inventory":
      await runLocationInventoryJob(db, message.locationId);
      return;
    case "device_ring":
      await ringDueDeviceWork(db);
      return;
    case "push_deliver": {
      const alertWakeAt = await dispatchBackgroundAlerts(db);
      const liveActivity = await syncDeliveryLiveActivities(db);
      const nextWakeAt = [alertWakeAt, liveActivity.nextWakeAt]
        .filter((at): at is Date => at instanceof Date)
        .reduce<Date | null>(
          (earliest, at) =>
            earliest === null || at.getTime() < earliest.getTime()
              ? at
              : earliest,
          null,
        );
      if (nextWakeAt) {
        const delaySeconds = Math.min(
          43_200,
          Math.max(5, Math.ceil((nextWakeAt.getTime() - Date.now()) / 1000)),
        );
        await enqueueBackgroundJob(
          { version: 4, kind: "push_deliver" },
          { delaySeconds },
        );
      }
      return;
    }
    case "drain_statement_history":
      await executeDrainStatementHistoryPage(db, message);
      return;
    case "parcel_burst_sync":
      // A delayed delivery can land in quiet hours; the morning poll covers it.
      if (quietHoursEnd()) return;
      await runParcelSync(db, "burst", {
        ledgerPartyId: message.ledgerPartyId,
      });
      return;
    case "parcel_register_shipment":
      await registerShipmentWithParcel(db, message.shipmentId);
      return;
    case "message_intake_process":
      await processMessageIntakeJob(db, message.receiptId);
      return;
    case "vendor_sender_question_sync":
      await syncVendorSenderNeedsYouForEmailPostCommit(db, {
        emailId: parseEntityId("email", message.emailId),
        sender: message.sender,
      });
      return;
    case "daily_goal_progress":
      if (quietHoursEnd()) return;
      await recordDailyGoalProgress(db);
      return;
    default: {
      const unreachable: never = message;
      throw new Error(`Unhandled v4 background job: ${String(unreachable)}`);
    }
  }
}
