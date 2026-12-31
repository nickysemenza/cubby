import { RUN_COORDINATOR_RETENTION_DAYS } from "@cubby/schemas/compiler/activity-fields";
import {
  imageId,
  parseEntityId,
  type ImageId,
} from "@cubby/schemas/identifiers";
import { CULL_PENDING_IMAGES_DEFAULT_HOURS } from "@cubby/schemas/image";
import type { RunStepError, RunStepMeta } from "@cubby/schemas/run-step";
import { searchableEntitySchema } from "@cubby/schemas/search";
import { z } from "zod";

import { calendarFeedStateFor } from "~/domains/calendar/server/repo/client";
import { refreshHistoryCategorySuggestionsPage } from "~/domains/expense/server/repo/history-category-suggestions";
import { repairImageProcessingWork } from "~/domains/image-processing/server/service/image-processing-maintenance";
import {
  clearImageMetadataOutcomes,
  countCullablePendingImages,
  countImagesStaleMetadata,
  cullPendingImageStorage,
  markImageMetadataOutcome,
  pendingCullCutoff,
  selectImagesForMetadataExtraction,
} from "~/domains/image/server/repo/image";
import {
  extractAndStoreImageMetadata,
  type ExtractImageMetadataPorts,
} from "~/domains/image/server/service/image-metadata-extraction.service";
import {
  machineryRetentionCursor,
  nextMachineryRetentionPhase,
  runMachineryRetentionPage,
  type MachineryRetentionPhase,
} from "~/domains/maintenance/server/repo/machinery-retention";
import { advanceWaitingPhotoRuns } from "~/domains/photo-import/server/repo/run/lifecycle";
import { placeAwaitingProductsPage } from "~/domains/product/server/service/product-groups";
import { productionOrderMailAttachmentStorage } from "~/domains/purchase-import/server/repo/gmail/attachment-storage";
import {
  disposeUnrelatedOriginalsPage,
  disposeExpiredSearchOriginalsPage,
} from "~/domains/purchase-import/server/repo/gmail/persistence";
import { refreshStaleMailKeysPage } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import type { StepDriversFor } from "~/domains/run/server/service/run-step-registry";
import {
  type StepContext,
  type StepDriver,
} from "~/domains/run/server/service/step-driver";
import { registerDiscoveredTrackingLinks } from "~/domains/shipment/server/service/tracking-links";
import { getAppOrigin } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { isHouseholdGateRefusal } from "~/server/errors/db-errors";
import { retireStillOrphanedSearchArtifacts } from "~/server/generic/embedding/repo/entity-embedding-cleanup";
import {
  getSearchDocumentOrphanPage,
  type SearchDocumentCursor,
} from "~/server/generic/search/repo/search-document";
import {
  expireStaleRunsPageForMaintenance,
  reconcileOrphanedHostedRuns,
  retireCoordinators,
} from "~/server/workflows/catch-up";
import { runFailureText } from "~/server/workflows/runs/lifecycle";

/** Pause briefly and yield the next page when another writer holds the household gate. */
const GATE_BUSY_WAIT_SECONDS = 15;
const MAX_GATE_BUSY_RETRIES = 12;
/** Retire settled terminal coordinator Durable Objects older than this. */
export const RETIRE_COORDINATORS_AFTER_MS =
  RUN_COORDINATOR_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const COORDINATOR_RETIREMENT_PAGE_LIMIT = 200;
const COORDINATOR_RETIREMENT_PAGE_BUDGET_MS = 15_000;
const COORDINATOR_RETIREMENT_CONCURRENCY = 5;

/** External seams a test replaces; everything else runs for real. */
export type MaintenancePorts = {
  metadata?: ExtractImageMetadataPorts;
  pageSize?: { exif?: number; coordinators?: number };
  coordinatorBudgetMs?: number;
  searchCleanup?: {
    pageSize?: number;
    budgetMs?: number;
    maxBatches?: number;
  };
};

const failureText = (error: unknown) =>
  runFailureText(error instanceof Error ? error : String(error));

const failure = (message: string, ref?: string): RunStepError => ({
  at: new Date().toISOString(),
  message,
  ...(ref && { ref }),
});

/** Every cause of a (possibly aggregate) failure, each as its own error. */
const failuresOf = (error: unknown): RunStepError[] =>
  error instanceof AggregateError
    ? error.errors.flatMap(failuresOf)
    : [failure(failureText(error))];

const detail = (values: Record<string, number | string | boolean>) => ({
  detail: values,
});

/**
 * A step whose work is one bounded call (a `tally` step: it has no stored
 * population to count); failures stay on the step.
 */
function onceStep(
  work: (context: StepContext) => Promise<{
    done: number;
    errors?: RunStepError[];
    meta?: Pick<RunStepMeta, "detail">;
    more?: boolean;
  }>,
): StepDriver {
  return {
    page: async (context) => {
      let outcome;
      try {
        outcome = await work(context);
      } catch (error) {
        const errors = failuresOf(error);
        return {
          kind: "progress",
          delta: { failed: errors.length },
          errors,
          done: true,
        };
      }
      return {
        kind: "progress",
        delta: { done: outcome.done, failed: outcome.errors?.length ?? 0 },
        ...(outcome.errors?.length && { errors: outcome.errors }),
        ...(outcome.meta && { meta: outcome.meta }),
        done: !outcome.more,
      };
    },
  };
}

const SEARCH_CLEANUP_PAGE = 500;
const SEARCH_CLEANUP_PAGE_BUDGET_MS = 5_000;
const SEARCH_CLEANUP_MAX_BATCHES_PER_PAGE = 10;
const searchCleanupCursor = z
  .object({
    entityKind: searchableEntitySchema.optional(),
    entityId: z.uuid().optional(),
  })
  .nullable();

/** Retire orphaned search documents; the cleanup drain then deletes their vectors. */
function searchArtifactCleanupStep(ports: MaintenancePorts): StepDriver {
  const budgetMs =
    ports.searchCleanup?.budgetMs ?? SEARCH_CLEANUP_PAGE_BUDGET_MS;
  const maxBatches = Math.max(
    1,
    Math.trunc(
      ports.searchCleanup?.maxBatches ?? SEARCH_CLEANUP_MAX_BATCHES_PER_PAGE,
    ),
  );
  // A productive scan ends the step, so its size also bounds retirements.
  const pageSize = Math.max(
    1,
    Math.trunc(ports.searchCleanup?.pageSize ?? SEARCH_CLEANUP_PAGE),
  );
  return {
    page: async ({ db, step, work }) => {
      const parsed = searchCleanupCursor.parse(step.cursor ?? null);
      let nextCursor: SearchDocumentCursor | null =
        parsed?.entityKind && parsed.entityId
          ? { entityKind: parsed.entityKind, entityId: parsed.entityId }
          : null;
      const deadline = performance.now() + budgetMs;
      let retired = 0;
      let batches = 0;
      do {
        const page = await work.time("scan", () =>
          getSearchDocumentOrphanPage(db, {
            cursor: nextCursor ?? undefined,
            pageSize,
          }),
        );
        if (page.refs.length > 0) {
          retired = await work.time("retire", () =>
            retireStillOrphanedSearchArtifacts(db, page.refs),
          );
        }
        nextCursor = page.nextCursor;
        batches += 1;
        // Checkpoint committed retirements before a later scan can fail.
        if (retired > 0) break;
      } while (
        nextCursor !== null &&
        batches < maxBatches &&
        performance.now() < deadline
      );
      return {
        kind: "progress",
        delta: { done: retired },
        cursor: nextCursor,
        done: nextCursor === null,
      };
    },
  };
}

const imageRef = (id: string) => `image:${id}`;
const EXIF_DEFAULT_PAGE_SIZE = 8;
const EXIF_PAGE_TIME_BUDGET_MS = 8_000;

function exifStep(
  ports: MaintenancePorts,
): StepDriversFor<"maintenance">["exif"] {
  const pageSize = ports.pageSize?.exif ?? EXIF_DEFAULT_PAGE_SIZE;
  return {
    count: async ({ db }) => {
      // The keyset cursor walks the backlog once under this cutoff; rows
      // that leave it end `removed`, later uploads wait for the next pass.
      const boundary = new Date().toISOString();
      return {
        total: await countImagesStaleMetadata(db, boundary),
        boundary,
      };
    },
    page: async (context) => {
      const { db, step } = context;
      const retryRefs = step.meta?.retryRefs ?? [];
      if (context.retrying || retryRefs.length > 0) {
        const refs = retryRefs.slice(0, pageSize);
        const ids = refs.flatMap((ref) =>
          ref.startsWith("image:")
            ? [imageId.parse(ref.slice("image:".length))]
            : [],
        );
        const counts = await extractImages(db, ids, ports, { readmit: true });
        counts.delta.skipped += refs.length - ids.length;
        const remaining = [
          ...ids.slice(counts.processed).map(imageRef),
          ...retryRefs.slice(refs.length),
        ];
        const previousRetries = step.meta?.detail?.exifGateRetries;
        const retries = counts.gateBusy
          ? (counts.processed > 0 || typeof previousRetries !== "number"
              ? 0
              : previousRetries) + 1
          : 0;
        if (retries > MAX_GATE_BUSY_RETRIES) {
          const ref = remaining.shift();
          counts.delta.failed += 1;
          counts.errors.push(
            failure(
              "EXIF/GPS extraction deferred after repeated write-gate contention",
              ref,
            ),
          );
        }
        return {
          kind: "progress",
          delta: counts.delta,
          errors: counts.errors,
          meta: {
            retryRefs: remaining,
            detail: {
              exifGateRetries: retries > MAX_GATE_BUSY_RETRIES ? 0 : retries,
            },
          },
          ...(counts.gateBusy && { waitSeconds: GATE_BUSY_WAIT_SECONDS }),
          done: remaining.length === 0,
        };
      }
      const parsedCursor = z
        .object({
          createdAt: z.string(),
          id: z.string(),
          gateRetries: z.number().int().nonnegative().default(0),
        })
        .or(z.object({ gateRetries: z.number().int().nonnegative() }))
        .nullable()
        .parse(step.cursor ?? null);
      const keyset =
        parsedCursor && "createdAt" in parsedCursor
          ? { createdAt: parsedCursor.createdAt, id: parsedCursor.id }
          : null;
      const priorRetries = parsedCursor?.gateRetries ?? 0;
      const rows = await selectImagesForMetadataExtraction(
        db,
        pageSize,
        keyset,
        z.iso.datetime().nullable().parse(context.boundary),
      );
      const counts = await extractImages(
        db,
        rows.map((row) => row.id),
        ports,
        { deadline: performance.now() + EXIF_PAGE_TIME_BUDGET_MS },
      );
      const stoppedEarly = counts.processed < rows.length;
      const nextKeyset =
        counts.processed > 0
          ? (rows[counts.processed - 1]?.cursor ?? keyset)
          : keyset;
      if (counts.gateBusy) {
        const nextRetries = counts.processed > 0 ? 1 : priorRetries + 1;
        if (nextRetries <= MAX_GATE_BUSY_RETRIES) {
          return {
            kind: "progress",
            delta: counts.delta,
            errors: counts.errors,
            cursor: nextKeyset
              ? { ...nextKeyset, gateRetries: nextRetries }
              : { gateRetries: nextRetries },
            waitSeconds: GATE_BUSY_WAIT_SECONDS,
            done: false,
          };
        }
        // Retry budget exhausted on a still-busy gate: record a failure without
        // poisoning the image row's metadataOutcome so the next run can retry it.
        const busyId = rows[counts.processed]?.id;
        return {
          kind: "progress",
          delta: { ...counts.delta, failed: counts.delta.failed + 1 },
          errors: [
            ...counts.errors,
            failure(
              "EXIF/GPS extraction deferred after repeated write-gate contention",
              busyId ? imageRef(busyId) : undefined,
            ),
          ],
          cursor: nextKeyset,
          done: true,
        };
      }
      return {
        kind: "progress",
        delta: counts.delta,
        errors: counts.errors,
        cursor: nextKeyset,
        done: !stoppedEarly && rows.length < pageSize,
      };
    },
  };
}

/**
 * Extracts each image directly; storage retries are bounded. A 404 is terminal at once
 * (`original_missing`); any other failure becomes `extraction_failed` after
 * the last attempt. Either way the row leaves the backlog with its raw error.
 */
async function extractImages(
  db: Database,
  ids: readonly ImageId[],
  ports: MaintenancePorts,
  options?: { deadline?: number; readmit?: boolean },
) {
  const delta = { done: 0, failed: 0, skipped: 0 };
  const errors: RunStepError[] = [];
  let processed = 0;
  let gateBusy = false;
  for (const id of ids) {
    if (
      processed > 0 &&
      options?.deadline !== undefined &&
      performance.now() >= options.deadline
    )
      break;
    try {
      // Reopen one image at a time. A still-stale row can also be resumed
      // after an admission succeeded but the extraction page did not finish.
      if (options?.readmit) await clearImageMetadataOutcomes(db, [id]);
      const outcome = await extractAndStoreImageMetadata(
        db,
        id,
        ports.metadata,
      );
      if (outcome === "succeeded") delta.done += 1;
      else if (outcome === "skipped") delta.skipped += 1;
      else {
        delta.failed += 1;
        errors.push(failure(outcome.missing, imageRef(id)));
      }
    } catch (error) {
      if (isHouseholdGateRefusal(error)) {
        gateBusy = true;
        break;
      }
      const message = `EXIF/GPS extraction failed: ${failureText(error)}`;
      await markImageMetadataOutcome(db, id, "extraction_failed", message);
      delta.failed += 1;
      errors.push(failure(message, imageRef(id)));
    }
    processed += 1;
  }
  return { delta, errors, processed, gateBusy };
}

const expireRunsCursor = z.object({
  updatedAt: z.string(),
  id: z.uuid(),
});

/** Labels each retention phase; its keys are every phase the repo drains. */
const RETENTION_ACTIONS = {
  answers: "Pruning retired Answers",
  answerRaw: "Clearing unread Answer payloads",
  aiUsage: "Rolling up old AI usage",
  runInputs: "Stripping old Run inputs",
  runProgress: "Compacting finished mail discovery progress",
  runLiveProgress: "Clearing old Run live progress",
  runOperations: "Compacting ended Run operations",
  mailHandlingReceipts: "Pruning old mail handling receipts",
  emailClassificationObservations: "Pruning old classification observations",
  unrelatedEmails: "Compacting old unrelated Emails into MailboxMessage",
  imageProcessingEvents: "Pruning old image processing events",
  imageProcessingReceiptDiagnostics:
    "Compacting old image processing receipt diagnostics",
  shipmentSourceCaptures: "Offloading legacy shipment capture HTML to R2",
  auditLogBlobs: "Offloading old AuditLog blobs to R2",
} as const satisfies Record<MachineryRetentionPhase, string>;

const runsStepCursor = z.object({
  phase: z.enum(["expire", "reconcile", "retention"]),
  expireAfter: expireRunsCursor.nullable().default(null),
  /** Where retention resumes; a retired Ask phase restarts at the first. */
  retention: machineryRetentionCursor.nullable().catch(null).default(null),
  expired: z.number().int().nonnegative().default(0),
  reconciled: z.number().int().nonnegative().default(0),
  answersPruned: z.number().int().nonnegative().default(0),
  aiUsageRolledUp: z.number().int().nonnegative().default(0),
  runInputsStripped: z.number().int().nonnegative().default(0),
  runProgressCompacted: z.number().int().nonnegative().default(0),
  runLiveProgressCleared: z.number().int().nonnegative().default(0),
  answerRawCleared: z.number().int().nonnegative().default(0),
  runOperationsCompacted: z.number().int().nonnegative().default(0),
  mailHandlingReceiptsPruned: z.number().int().nonnegative().default(0),
  classificationObservationsPruned: z.number().int().nonnegative().default(0),
  unrelatedEmailsCompacted: z.number().int().nonnegative().default(0),
  imageProcessingEventsPruned: z.number().int().nonnegative().default(0),
  imageProcessingReceiptDiagnosticsCompacted: z
    .number()
    .int()
    .nonnegative()
    .default(0),
  shipmentCapturesOffloaded: z.number().int().nonnegative().default(0),
  auditLogBlobsOffloaded: z.number().int().nonnegative().default(0),
  gateRetries: z.number().int().nonnegative().default(0),
});

type RunsStepState = z.infer<typeof runsStepCursor>;

const RETENTION_COUNT_KEYS = [
  "answersPruned",
  "answerRawCleared",
  "aiUsageRolledUp",
  "runInputsStripped",
  "runProgressCompacted",
  "runLiveProgressCleared",
  "runOperationsCompacted",
  "mailHandlingReceiptsPruned",
  "classificationObservationsPruned",
  "unrelatedEmailsCompacted",
  "imageProcessingEventsPruned",
  "imageProcessingReceiptDiagnosticsCompacted",
  "shipmentCapturesOffloaded",
  "auditLogBlobsOffloaded",
] as const satisfies readonly (keyof RunsStepState)[];

function runsStepMeta(state: RunsStepState) {
  return detail({
    ...(state.retention && { retentionPhase: state.retention.phase }),
    expired: state.expired,
    reconciled: state.reconciled,
    answersPruned: state.answersPruned,
    aiUsageRolledUp: state.aiUsageRolledUp,
    runInputsStripped: state.runInputsStripped,
    runProgressCompacted: state.runProgressCompacted,
    runLiveProgressCleared: state.runLiveProgressCleared,
    answerRawCleared: state.answerRawCleared,
    runOperationsCompacted: state.runOperationsCompacted,
    mailHandlingReceiptsPruned: state.mailHandlingReceiptsPruned,
    classificationObservationsPruned: state.classificationObservationsPruned,
    unrelatedEmailsCompacted: state.unrelatedEmailsCompacted,
    imageProcessingEventsPruned: state.imageProcessingEventsPruned,
    imageProcessingReceiptDiagnosticsCompacted:
      state.imageProcessingReceiptDiagnosticsCompacted,
    shipmentCapturesOffloaded: state.shipmentCapturesOffloaded,
    auditLogBlobsOffloaded: state.auditLogBlobsOffloaded,
  });
}

/**
 * Maintain live/stale Run lifecycle history (expiring stale Runs and
 * reconciling orphaned hosted Runs) independently of retention paging so a
 * history failure never blocks retention compaction.
 */
async function maintainRunHistory(
  db: Database,
  state: RunsStepState,
): Promise<{
  done: number;
  skipped?: number;
  errors: RunStepError[];
  nextState: RunsStepState;
  waitSeconds?: number;
}> {
  if (state.phase === "reconcile") {
    try {
      const count = await reconcileOrphanedHostedRuns(db);
      return {
        done: count,
        errors: [],
        nextState: {
          ...state,
          phase: "expire",
          expireAfter: null,
          reconciled: state.reconciled + count,
        },
      };
    } catch (error) {
      return {
        done: 0,
        errors: failuresOf(error),
        nextState: {
          ...state,
          phase: "expire",
          expireAfter: null,
        },
      };
    }
  }
  try {
    const expirePage = await expireStaleRunsPageForMaintenance(db, new Date(), {
      after: state.expireAfter,
    });
    const errors = expirePage.failures.map((entry) =>
      failure(
        `Stale Run could not be moved to review: ${entry.error}`,
        `run:${entry.runId}`,
      ),
    );
    return {
      done: expirePage.expired,
      errors,
      nextState: {
        ...state,
        phase: expirePage.more ? "expire" : "retention",
        expireAfter: expirePage.more ? expirePage.nextAfter : null,
        expired: state.expired + expirePage.expired,
        gateRetries: 0,
      },
    };
  } catch (error) {
    if (isHouseholdGateRefusal(error)) {
      if (state.gateRetries < MAX_GATE_BUSY_RETRIES) {
        return {
          done: 0,
          errors: [],
          waitSeconds: GATE_BUSY_WAIT_SECONDS,
          nextState: { ...state, gateRetries: state.gateRetries + 1 },
        };
      }
      return {
        done: 0,
        skipped: 1,
        errors: [],
        nextState: {
          ...state,
          phase: "retention",
          expireAfter: null,
          gateRetries: 0,
        },
      };
    }
    return {
      done: 0,
      errors: failuresOf(error),
      nextState: {
        ...state,
        phase: "retention",
        expireAfter: null,
        gateRetries: 0,
      },
    };
  }
}

function runsStep(): StepDriver {
  return {
    page: async ({ db, step }) => {
      const state: RunsStepState = runsStepCursor.parse(
        step.cursor ?? { phase: "reconcile" },
      );
      if (state.phase === "expire" || state.phase === "reconcile") {
        const history = await maintainRunHistory(db, state);
        return {
          kind: "progress",
          delta: {
            done: history.done,
            ...(history.skipped ? { skipped: history.skipped } : {}),
            failed: history.errors.length,
          },
          ...(history.errors.length && { errors: history.errors }),
          ...(history.waitSeconds !== undefined && {
            waitSeconds: history.waitSeconds,
          }),
          cursor: history.nextState,
          meta: runsStepMeta(history.nextState),
          done: false,
        };
      }
      try {
        const retention = await runMachineryRetentionPage(db, {
          cursor: state.retention,
          continueOnError: true,
        });
        const nextState: RunsStepState = {
          ...state,
          phase: "retention",
          retention: retention.cursor,
          gateRetries: 0,
        };
        let done = 0;
        for (const key of RETENTION_COUNT_KEYS) {
          nextState[key] = state[key] + retention[key];
          done += retention[key];
        }
        const errors = retention.failures.map((entry) =>
          failure(`Retention ${entry.phase} failed: ${entry.error}`),
        );
        return {
          kind: "progress",
          delta: { done, failed: errors.length },
          ...(errors.length && { errors }),
          cursor: retention.more ? nextState : null,
          meta: runsStepMeta(nextState),
          ...(retention.cursor && {
            action: RETENTION_ACTIONS[retention.cursor.phase],
          }),
          done: !retention.more,
        };
      } catch (error) {
        if (isHouseholdGateRefusal(error)) {
          if (state.gateRetries < MAX_GATE_BUSY_RETRIES) {
            const nextState: RunsStepState = {
              ...state,
              gateRetries: state.gateRetries + 1,
            };
            return {
              kind: "progress",
              delta: { done: 0 },
              waitSeconds: GATE_BUSY_WAIT_SECONDS,
              cursor: nextState,
              meta: runsStepMeta(nextState),
              done: false,
            };
          }
          const nextPhase = nextMachineryRetentionPhase(state.retention?.phase);
          const nextState: RunsStepState = {
            ...state,
            retention: nextPhase ? { phase: nextPhase } : null,
            gateRetries: 0,
          };
          return {
            kind: "progress",
            delta: { done: 0, skipped: 1 },
            cursor: nextPhase ? nextState : null,
            meta: runsStepMeta(nextState),
            ...(nextPhase && { action: RETENTION_ACTIONS[nextPhase] }),
            done: nextPhase === null,
          };
        }
        const errors = failuresOf(error);
        const nextPhase = nextMachineryRetentionPhase(state.retention?.phase);
        const nextState: RunsStepState = {
          ...state,
          retention: nextPhase ? { phase: nextPhase } : null,
          gateRetries: 0,
        };
        return {
          kind: "progress",
          delta: { failed: errors.length },
          errors,
          cursor: nextPhase ? nextState : null,
          meta: runsStepMeta(nextState),
          ...(nextPhase && { action: RETENTION_ACTIONS[nextPhase] }),
          done: nextPhase === null,
        };
      }
    },
  };
}

const retiredAttachmentCursor = z.object({
  createdAt: z.string(),
  id: z.uuid(),
});

const originalDisposalCursor = z.object({
  unrelatedAfter: z.uuid().nullable().default(null),
  retiredAfter: retiredAttachmentCursor.nullable().default(null),
  unrelatedDone: z.boolean().default(false),
  expiredAfter: z.uuid().nullable().default(null),
  expiredDone: z.boolean().default(false),
  gateRetries: z.number().int().nonnegative().default(0),
});

function originalDisposalStep(): StepDriver {
  return {
    page: async ({ db, step }) => {
      const state = originalDisposalCursor.parse(step.cursor ?? {});
      // Run unrelated and expired disposal sequentially so their mail-lane
      // household gate writes never contend with each other.
      const unrelatedResult = state.unrelatedDone
        ? ({
            status: "fulfilled",
            value: {
              cleared: 0,
              more: false,
              nextAfterId: null,
              nextRetiredAfter: null,
            },
          } as const)
        : await disposeUnrelatedOriginalsPage(
            db,
            productionOrderMailAttachmentStorage,
            {
              afterId: state.unrelatedAfter,
              retiredAfter: state.retiredAfter,
              continueOnError: true,
            },
          ).then(
            (value) => ({ status: "fulfilled" as const, value }),
            (reason: unknown) => ({ status: "rejected" as const, reason }),
          );
      const unrelatedBusy =
        unrelatedResult.status === "rejected" &&
        isHouseholdGateRefusal(unrelatedResult.reason);
      const expiredResult =
        state.expiredDone || unrelatedBusy
          ? ({
              status: "fulfilled",
              value: {
                cleared: 0,
                more: !state.expiredDone,
                nextAfterId: state.expiredAfter,
              },
            } as const)
          : await disposeExpiredSearchOriginalsPage(
              db,
              productionOrderMailAttachmentStorage,
              new Date(),
              { afterId: state.expiredAfter, continueOnError: true },
            ).then(
              (value) => ({ status: "fulfilled" as const, value }),
              (reason: unknown) => ({ status: "rejected" as const, reason }),
            );
      const expiredBusy =
        expiredResult.status === "rejected" &&
        isHouseholdGateRefusal(expiredResult.reason);
      const gateBusy = unrelatedBusy || expiredBusy;
      const results = [unrelatedResult, expiredResult];
      const errors = results.flatMap((result) => {
        if (result.status === "fulfilled")
          return "failures" in result.value
            ? (result.value.failures ?? []).flatMap(failuresOf)
            : [];
        return isHouseholdGateRefusal(result.reason)
          ? []
          : failuresOf(result.reason);
      });
      const doneCount = results.reduce(
        (total, result) =>
          total + (result.status === "fulfilled" ? result.value.cleared : 0),
        0,
      );
      if (gateBusy) {
        const nextRetries = doneCount > 0 ? 1 : state.gateRetries + 1;
        if (nextRetries <= MAX_GATE_BUSY_RETRIES) {
          const nextUnrelatedMore =
            unrelatedBusy ||
            (unrelatedResult.status === "fulfilled" &&
              unrelatedResult.value.more);
          const nextExpiredMore =
            expiredBusy ||
            (expiredResult.status === "fulfilled" && expiredResult.value.more);
          return {
            kind: "progress",
            delta: { done: doneCount, failed: errors.length },
            ...(errors.length && { errors }),
            waitSeconds: GATE_BUSY_WAIT_SECONDS,
            cursor: {
              unrelatedAfter:
                unrelatedResult.status === "fulfilled"
                  ? unrelatedResult.value.nextAfterId
                  : state.unrelatedAfter,
              retiredAfter:
                unrelatedResult.status === "fulfilled"
                  ? (unrelatedResult.value.nextRetiredAfter ?? null)
                  : state.retiredAfter,
              unrelatedDone: !nextUnrelatedMore,
              expiredAfter:
                expiredResult.status === "fulfilled"
                  ? expiredResult.value.nextAfterId
                  : state.expiredAfter,
              expiredDone: !nextExpiredMore,
              gateRetries: nextRetries,
            },
            done: false,
          };
        }
        return {
          kind: "progress",
          delta: { done: doneCount, skipped: 1, failed: errors.length },
          ...(errors.length && { errors }),
          cursor: null,
          done: true,
        };
      }
      const unrelatedMore =
        unrelatedResult.status === "fulfilled" && unrelatedResult.value.more;
      const expiredMore =
        expiredResult.status === "fulfilled" && expiredResult.value.more;
      const more = unrelatedMore || expiredMore;
      return {
        kind: "progress",
        delta: { done: doneCount, failed: errors.length },
        ...(errors.length && { errors }),
        cursor: more
          ? {
              unrelatedAfter: unrelatedMore
                ? unrelatedResult.value.nextAfterId
                : null,
              retiredAfter: unrelatedMore
                ? (unrelatedResult.value.nextRetiredAfter ?? null)
                : null,
              unrelatedDone: !unrelatedMore,
              expiredAfter: expiredMore
                ? expiredResult.value.nextAfterId
                : null,
              expiredDone: !expiredMore,
              gateRetries: 0,
            }
          : null,
        done: !more,
      };
    },
  };
}

const coordinatorsStepCursor = z
  .object({
    before: z.iso.datetime(),
    after: expireRunsCursor.nullable().default(null),
  })
  .nullable();

function coordinatorsStep(ports: MaintenancePorts): StepDriver {
  const limit =
    ports.pageSize?.coordinators ?? COORDINATOR_RETIREMENT_PAGE_LIMIT;
  const budgetMs =
    ports.coordinatorBudgetMs ?? COORDINATOR_RETIREMENT_PAGE_BUDGET_MS;
  return {
    page: async ({ db, step }) => {
      try {
        const state = coordinatorsStepCursor.parse(step.cursor ?? null);
        const beforeIso =
          state?.before ??
          new Date(Date.now() - RETIRE_COORDINATORS_AFTER_MS).toISOString();
        const result = await retireCoordinators(db, new Date(beforeIso), {
          limit,
          after: state?.after ?? null,
          budgetMs,
          concurrency: COORDINATOR_RETIREMENT_CONCURRENCY,
        });
        if (!result) {
          return {
            kind: "progress",
            delta: { done: 0 },
            cursor: null,
            done: true,
          };
        }
        const errors = result.failures.map((entry) =>
          failure(
            `Coordinator retirement failed: ${entry.error}`,
            `run:${entry.runId}`,
          ),
        );
        return {
          kind: "progress",
          delta: { done: result.retired, failed: errors.length },
          ...(errors.length && { errors }),
          cursor: result.more
            ? { before: beforeIso, after: result.nextAfter }
            : null,
          done: !result.more,
        };
      } catch (error) {
        const errors = failuresOf(error);
        return {
          kind: "progress",
          delta: { failed: errors.length },
          errors,
          done: true,
        };
      }
    },
  };
}

/** One driver per declared maintenance step; the manifest owns their order. */
export function maintenanceStepDrivers(
  ports: MaintenancePorts = {},
): StepDriversFor<"maintenance"> {
  return {
    "image-repair": onceStep(async ({ db }) => {
      const repaired = await repairImageProcessingWork(db);
      return {
        done: repaired.orphans,
        more: repaired.more,
        meta: detail({
          orphans: repaired.orphans,
        }),
      };
    }),
    exif: exifStep(ports),
    "pending-uploads": {
      // The age cutoff is fixed when the step counts, so the cull removes the
      // counted uploads rather than ones that aged past it since.
      count: async ({ db }) => {
        const before = pendingCullCutoff(CULL_PENDING_IMAGES_DEFAULT_HOURS);
        return {
          total: await countCullablePendingImages(
            db,
            CULL_PENDING_IMAGES_DEFAULT_HOURS,
            before,
          ),
          boundary: before.toISOString(),
        };
      },
      page: async ({ db, step, boundary }) => {
        if (!step.found) return { kind: "progress", done: true };
        const before = z.iso.datetime().nullable().parse(boundary);
        const culled = await cullPendingImageStorage(
          db,
          CULL_PENDING_IMAGES_DEFAULT_HOURS,
          before ? new Date(before) : undefined,
        );
        return {
          kind: "progress",
          delta: { done: culled.count },
          done: culled.count === 0 || step.done + culled.count >= step.found,
        };
      },
    },
    "photo-runs": onceStep(async ({ db }) => {
      return { done: await advanceWaitingPhotoRuns(db) };
    }),
    coordinators: coordinatorsStep(ports),
    runs: runsStep(),
    "mail-keys": {
      page: async ({ db, step }) => {
        const afterId = z
          .uuid()
          .nullable()
          .parse(step.cursor ?? null);
        const page = await refreshStaleMailKeysPage(
          db,
          afterId,
          registerDiscoveredTrackingLinks,
        );
        return {
          kind: "progress",
          delta: { done: page.refreshed },
          cursor: page.nextAfterId,
          done: page.nextAfterId === null,
        };
      },
    },
    "original-disposal": originalDisposalStep(),
    // Derived values rebuild through their own hourly pass (ADR 0025);
    // this step owns the search artifacts no mark reaches: documents of
    // records removed before their triggers existed, and retired vectors.
    "derived-refresh": searchArtifactCleanupStep(ports),
    "category-history": {
      page: async ({ db, step }) => {
        const afterId = z
          .uuid()
          .nullable()
          .parse(step.cursor ?? null);
        const page = await refreshHistoryCategorySuggestionsPage(db, {
          afterId: afterId ? parseEntityId("expense", afterId) : null,
        });
        return {
          kind: "progress",
          delta: { done: page.saved },
          cursor: page.nextAfterId,
          done: page.nextAfterId === null,
        };
      },
    },
    "product-groups": {
      page: async ({ db, step }) => {
        const afterId = z
          .uuid()
          .nullable()
          .parse(step.cursor ?? null);
        const page = await placeAwaitingProductsPage(db, {
          afterId: afterId ? parseEntityId("product", afterId) : null,
        });
        const errors = page.failures.flatMap(failuresOf);
        return {
          kind: "progress",
          delta: { done: page.placed, failed: errors.length },
          ...(errors.length && { errors }),
          cursor: page.nextAfterId,
          done: page.nextAfterId === null,
        };
      },
    },
    calendar: onceStep(async () => {
      const origin = getAppOrigin();
      if (!origin) return { done: 0, meta: detail({ refreshed: false }) };
      await (await calendarFeedStateFor(origin)).refreshNow("cron.daily");
      return { done: 0, meta: detail({ refreshed: true }) };
    }),
  };
}
