import { systemActor } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { shortcodeEntitySchema } from "@cubby/schemas/needs-you";
import { getErrorMessage } from "@cubby/shared";
import { createLogger } from "@cubby/worker-tracing";
import * as Sentry from "@sentry/cloudflare";

import { householdLocalDate } from "~/lib/household-date";
import * as vision from "~/server/ai/enrichment/location-vision";
import {
  runFieldFillJob,
  runRecordAnalysisJob,
} from "~/server/ai/fields/fill-job";
import { aiRunOwner } from "~/server/ai/policy/call-owner";
import type { Database } from "~/server/db/database";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { calendarFeedStateFor } from "~/server/domains/calendar/repo/client";
import { snapUnsettledForeignPurchasesFx } from "~/server/domains/fx/repo/fx-snap";
import {
  pruneImageProcessingEvents,
  readImageEventPrunePage,
} from "~/server/domains/image-processing/repo/image-processing-history";
import { ringDueDeviceWork } from "~/server/domains/image-processing/repo/image-processing-ring";
import { dispatchDueCloudImageJobs } from "~/server/domains/image-processing/service/dispatch";
import { extractAndStoreImageMetadata } from "~/server/domains/image/service/image-metadata-extraction.service";
import { launchMaintenanceRun } from "~/server/domains/maintenance/service/maintenance.service";
import { runDirectProductCoverLookup } from "~/server/domains/product/service/cover-lookup";
import {
  reconcileHistoricalMailDiscovery,
  startMailDiscovery,
} from "~/server/domains/purchase-import/operations/gmail/discovery";
import { gmailOAuthConfigured } from "~/server/domains/purchase-import/repo/gmail/provider";
import { readMailImportSettings } from "~/server/domains/purchase-import/repo/mail-import-settings";
import { admitRetainedMailClassification } from "~/server/domains/purchase-import/service/gmail/retained-classification-admission";
import { runDirectShopDiscovery } from "~/server/domains/shop/operations/sync";
import { withWorkContext } from "~/server/errors/work-errors";
import { catchUpDerivedPage } from "~/server/generic/derived/service/catch-up";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import { syncEmbeddings } from "~/server/generic/embedding/service/embedding-sync";
import { syncPhotoEmbeddings } from "~/server/generic/embedding/service/photo-embedding-sync";
import { dispatchBackgroundAlerts } from "~/server/generic/push/repo/delivery";
import { pruneOrphanedOAuthClients } from "~/server/http/oauth/oauth-consent";
import {
  getCronGateStub,
  recordCronJobOutcome,
} from "~/server/machinery/cron-gate/client";
import type { CronGateJobKey } from "~/server/machinery/cron-gate/rpc";
import {
  enqueueBackgroundJob,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";
import { discoverPurchases } from "~/server/workflows/catch-up";
import { derivedComputes } from "~/server/workflows/derived-computes";
import { executeRunStepJob } from "~/server/workflows/runs/run-step-executor";

const log = createLogger("background-v4");

const ORPHANED_OAUTH_CLIENT_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const IMAGE_EVENT_PRUNE_PAGE_SIZE = 500;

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
 * Handles v4 background jobs that require NO Postgres connection (e.g.,
 * `calendar_invalidate`), preventing unnecessary Neon wakeups (ADR 0036).
 * Returns `true` if the message was handled without opening Postgres.
 */
export async function handleZeroDbBackgroundJob(
  message: BackgroundJobMessage,
): Promise<boolean> {
  if (message.kind !== "calendar_invalidate") return false;
  const state = await calendarFeedStateFor(message.origin);
  await state.markDirty(message.reason);
  return true;
}

async function runScheduledJob(
  db: Database,
  jobKey: CronGateJobKey,
  cursor: unknown = null,
): Promise<void> {
  const startedAtMs = Date.now();
  const stub = getCronGateStub();
  try {
    switch (jobKey) {
      case "mailbox-discovery": {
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
        await dispatchDueCloudImageJobs(db, 8);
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
        const page = await runDirectProductCoverLookup(db);
        if (page.more) {
          await enqueueBackgroundJob({
            version: 4,
            kind: "product_cover_lookup",
          });
        }
        break;
      }
      case "daily-maintenance": {
        const householdDate = householdLocalDate(new Date());
        await Sentry.withMonitor(
          "daily-maintenance",
          () => launchMaintenanceRun(db, systemActor(), { householdDate }),
          {
            schedule: { type: "interval", value: 1, unit: "day" },
            checkinMargin: 25 * 60,
            maxRuntime: 30,
            failureIssueThreshold: 1,
            recoveryThreshold: 1,
          },
        );
        break;
      }
      case "retention": {
        const parsedCursor =
          cursor &&
          typeof cursor === "object" &&
          "id" in cursor &&
          "occurredAt" in cursor &&
          typeof cursor.id === "string" &&
          typeof cursor.occurredAt === "string"
            ? { id: cursor.id, occurredAt: cursor.occurredAt }
            : null;
        const page = await readImageEventPrunePage(
          db,
          parsedCursor,
          IMAGE_EVENT_PRUNE_PAGE_SIZE,
        );
        if (page.ids.length > 0) {
          await pruneImageProcessingEvents(db, page.ids);
        }
        if (
          page.next &&
          (page.next.id !== parsedCursor?.id ||
            page.next.occurredAt !== parsedCursor?.occurredAt)
        ) {
          await enqueueBackgroundJob({
            version: 4,
            kind: "scheduled_job",
            jobKey: "retention",
            cursor: page.next,
          });
        }
        break;
      }
      case "purchase-discovery": {
        const claim = makeDirectClaim(db);
        await snapUnsettledForeignPurchasesFx(db);
        await admitRetainedMailClassification(db, claim.fenced);
        await discoverPurchases(db, null, claim);
        break;
      }
      case "embedding-sync": {
        const claim = makeDirectClaim(db);
        const res = await syncEmbeddings(db, null, claim);
        if (res.publish) await claim.fenced(res.publish);
        if (!res.done) {
          await enqueueBackgroundJob({
            version: 4,
            kind: "embedding_sync",
            cursor: res.cursor ?? null,
          });
        }
        break;
      }
      case "photo-embedding-sync": {
        const claim = makeDirectClaim(db);
        const res = await syncPhotoEmbeddings(db, null, claim);
        if (res.publish) await claim.fenced(res.publish);
        if (!res.done) {
          await enqueueBackgroundJob({
            version: 4,
            kind: "photo_embedding_sync",
            cursor: res.cursor ?? null,
          });
        }
        break;
      }
      case "derived-rebuild": {
        const claim = makeDirectClaim(db);
        const res = await rebuildSnapshotPage(db, derivedComputes, null, claim);
        if (res.publish) await claim.fenced(res.publish);
        if (!res.done) {
          await enqueueBackgroundJob({
            version: 4,
            kind: "derived_snapshot",
            cursor: res.cursor ?? null,
          });
        }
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
  } catch (error) {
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
): Promise<void> {
  return withWorkContext(() => runBackgroundJobV4(db, message));
}

async function runBackgroundJobV4(
  db: Database,
  message: BackgroundJobMessage,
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
    case "field_fill":
      await runFieldFillJob(db, {
        entity: shortcodeEntitySchema.parse(message.entity),
        recordId: message.recordId,
        fields: message.fields,
        runId: message.runId,
      });
      return;
    case "record_analysis":
      await runRecordAnalysisJob(db, {
        entity: message.entity,
        recordId: message.recordId,
      });
      return;
    case "derived_snapshot": {
      const claim = makeDirectClaim(db);
      const res = await rebuildSnapshotPage(
        db,
        derivedComputes,
        message.cursor ?? null,
        claim,
      );
      if (res.publish) await claim.fenced(res.publish);
      if (!res.done) {
        await enqueueBackgroundJob({
          version: 4,
          kind: "derived_snapshot",
          cursor: res.cursor ?? null,
        });
      }
      return;
    }
    case "derived_catch_up": {
      const claim = makeDirectClaim(db);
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
      const res = await catchUpDerivedPage(
        db,
        derivedComputes,
        initialCursor,
        claim,
      );
      if (res.publish) await claim.fenced(res.publish);
      if (!res.done) {
        await enqueueBackgroundJob({
          version: 4,
          kind: "derived_catch_up",
          cursor: res.cursor ?? null,
        });
      }
      return;
    }
    case "embedding_sync": {
      const claim = makeDirectClaim(db);
      const res = await syncEmbeddings(db, message.cursor ?? null, claim);
      if (res.publish) await claim.fenced(res.publish);
      if (!res.done) {
        await enqueueBackgroundJob({
          version: 4,
          kind: "embedding_sync",
          cursor: res.cursor ?? null,
        });
      }
      return;
    }
    case "photo_embedding_sync": {
      const claim = makeDirectClaim(db);
      const res = await syncPhotoEmbeddings(db, message.cursor ?? null, claim);
      if (res.publish) await claim.fenced(res.publish);
      if (!res.done) {
        await enqueueBackgroundJob({
          version: 4,
          kind: "photo_embedding_sync",
          cursor: res.cursor ?? null,
        });
      }
      return;
    }
    case "image_metadata":
      await extractAndStoreImageMetadata(
        db,
        parseEntityId("image", message.imageId),
      );
      await dispatchDueCloudImageJobs(db, 4);
      return;
    case "product_cover_lookup": {
      const page = await runDirectProductCoverLookup(db);
      if (page.more) {
        await enqueueBackgroundJob({
          version: 4,
          kind: "product_cover_lookup",
        });
      }
      return;
    }
    case "location_inventory": {
      if (!message.locationId) return;
      try {
        await vision.detectInventoryItems(
          db,
          parseEntityId("location", message.locationId),
          aiRunOwner(null),
        );
      } catch (error) {
        if (!(error instanceof vision.LocationHasNoImagesToAnalyzeError)) {
          log.warn("location_inventory failed", {
            locationId: message.locationId,
            error: getErrorMessage(error),
          });
          throw error;
        }
      }
      return;
    }
    case "scheduled_job":
      await runScheduledJob(db, message.jobKey, message.cursor ?? null);
      return;
    case "device_ring":
      await ringDueDeviceWork(db);
      return;
    case "push_deliver":
      await dispatchBackgroundAlerts(db);
      return;
    default: {
      const unreachable: never = message;
      throw new Error(`Unhandled v4 background job: ${String(unreachable)}`);
    }
  }
}
