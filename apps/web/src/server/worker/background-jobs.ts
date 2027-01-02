import { auditChannelSchema } from "@cubby/schemas/context";
import {
  ledgerPartyId,
  runEntityId,
  userId,
} from "@cubby/schemas/identifier-fields";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { z } from "zod";

import { LIVE_SCHEDULED_JOB_KEYS } from "~/lib/schedule-descriptors";
import { getBackgroundQueue } from "~/server/cf-env";
import { createLogger } from "~/server/observability/log";

export const BACKGROUND_JOB_MESSAGE_VERSION = 4 as const;

export const MAX_QUEUE_DELAY_SECONDS = 43_200;

export const hostedRunStepPurposeSchema = z.enum([
  "shop_sync",
  "photo_inventory",
  "purchase_repair",
  "mail_discovery",
  "mail_import",
  "maintenance",
  "sweep",
  "mail_reclassify",
]);
export type HostedRunStepPurpose = z.infer<typeof hostedRunStepPurposeSchema>;

const scheduledJobKeySchema = z.enum(LIVE_SCHEDULED_JOB_KEYS);

/** A step sent past the queue, which holds its twin. Only the twin retries. */
export const DIRECT_RUN_STEP_REASON = "member_direct";

const runStepJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("run_step"),
  runId: z.string().min(1),
  purpose: hostedRunStepPurposeSchema,
  reason: z.string().min(1).optional(),
  routine: z.boolean().optional(),
});

const calendarInvalidateJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("calendar_invalidate"),
  origin: z.string().min(1),
  reason: z.string().min(1),
});

const derivedSnapshotJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("derived_snapshot"),
  reason: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
  leaseToken: z.string().min(1).optional(),
});

/**
 * Refresh what pending captured writes reach (`DerivedDirtyTarget`). Carries no
 * payload: the writer's transaction already recorded the work.
 */
const derivedDrainJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("derived_drain"),
});

/** One declaration's keyset sweep, for a write too broad to resolve by ID. */
const derivedTargetSweepJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("derived_target_sweep"),
  target: z.string().min(1),
  cursor: z.json().nullable().optional(),
  leaseToken: z.string().min(1).optional(),
});

const derivedCatchUpJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("derived_catch_up"),
  entity: z.string().min(1).optional(),
  recordId: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
  leaseToken: z.string().min(1).optional(),
});

const embeddingSyncJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("embedding_sync"),
  entity: z.string().min(1).optional(),
  recordId: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
  leaseToken: z.string().min(1).optional(),
});

const photoEmbeddingSyncJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("photo_embedding_sync"),
  imageId: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
  leaseToken: z.string().min(1).optional(),
});

const imageMetadataJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("image_metadata"),
  imageId: z.string().min(1),
});

/** Run due cloud image jobs now. Carries no payload: the job rows are the work. */
const cloudImageJobsSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("cloud_image_jobs"),
});

const productCoverLookupJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("product_cover_lookup"),
  productId: z.string().min(1).optional(),
  wakeToken: z.string().optional(),
  overdueRecheck: z.boolean().optional(),
});

/** A recipe saved from a web page still needs one of the page's photos. */
const recipeCoverJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("recipe_cover"),
  recipeShortcode: z.string().min(1),
  coverUrls: z.array(z.url()).min(1),
  grantId: z.string().min(1),
  userId,
  ledgerPartyId,
});

/** Place one new or changed Product into its group of sizes and colors. */
const productGroupJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("product_group"),
  productId: z.uuid(),
});

const locationInventoryJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("location_inventory"),
  locationId: z.string().min(1).optional(),
});

const scheduledJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("scheduled_job"),
  jobKey: scheduledJobKeySchema,
  cursor: z.json().nullable().optional(),
  leaseToken: z.string().min(1).optional(),
  /** A member's Run now: runs even during quiet hours. */
  manual: z.boolean().optional(),
});

const fieldFillJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("field_fill"),
  entity: z.string().min(1),
  recordId: z.string().min(1),
  fields: z.array(z.string().min(1)).optional(),
  runId: z.string().min(1).optional(),
});

const recordAnalysisJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("record_analysis"),
  entity: z.enum(["location", "run"]),
  recordId: z.string().min(1),
});

const deviceRingJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("device_ring"),
});

const pushDeliverJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("push_deliver"),
});

/** One 100-head page of a statement history drain; its state lives on the Run. */
const drainStatementHistoryJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("drain_statement_history"),
  runId: z.string().min(1),
  /** Pages the Run had completed when this message was sent; a stale copy is dropped. */
  page: z.number().int().nonnegative(),
});

/**
 * One daytime burst poll of a member's Parcel account, enqueued every 15
 * minutes by its `ExternalAccountDurableObject` alarm while a delivery is out
 * or due today.
 */
const parcelBurstSyncJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("parcel_burst_sync"),
  ledgerPartyId: z.string().min(1),
});

/** Registers one Shipment with the household's Parcel account now. */
const parcelRegisterShipmentJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("parcel_register_shipment"),
  shipmentId: z.uuid(),
});

/** One forwarded text's domain handler; the body waits on the receipt, never on the queue. */
const messageIntakeProcessJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("message_intake_process"),
  receiptId: z.uuid(),
});

/**
 * Durable retry for the post-commit `vendor_sender` Needs You sync. The
 * synchronous hook in `scheduleVendorSenderNeedsYouSyncForEmail` enqueues one
 * of these on a transient failure so the question converges on a later
 * delivery without rejecting the already-committed outer write.
 */
const vendorSenderQuestionSyncJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("vendor_sender_question_sync"),
  emailId: z.uuid(),
  sender: z.string().nullable(),
});

/** Record today's household goal progress snapshot outside `daily-maintenance`. */
const dailyGoalProgressJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("daily_goal_progress"),
});

export const backgroundJobMessageSchema = z.discriminatedUnion("kind", [
  runStepJobSchema,
  calendarInvalidateJobSchema,
  derivedSnapshotJobSchema,
  derivedDrainJobSchema,
  derivedTargetSweepJobSchema,
  derivedCatchUpJobSchema,
  z.strictObject({
    version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
    kind: z.enum(["derived_quality", "derived_conversions"]),
    cursor: z.json().nullable().optional(),
    leaseToken: z.string().min(1).optional(),
  }),
  embeddingSyncJobSchema,
  photoEmbeddingSyncJobSchema,
  imageMetadataJobSchema,
  cloudImageJobsSchema,
  productCoverLookupJobSchema,
  recipeCoverJobSchema,
  productGroupJobSchema,
  locationInventoryJobSchema,
  scheduledJobSchema,
  z
    .strictObject({
      version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
      kind: z.literal("taxonomy_refresh"),
      catalogs: z
        .array(
          z.enum(["productCategory", "spendingCategory", "linkedSpending"]),
        )
        .max(3),
      vendorIds: z.array(z.uuid()).min(1).optional(),
      userId,
      channel: auditChannelSchema,
      parentRunId: runEntityId.nullable(),
    })
    .refine(
      (job) => job.catalogs.length > 0 || job.vendorIds !== undefined,
      "Expected a changed taxonomy or vendor",
    ),
  fieldFillJobSchema,
  recordAnalysisJobSchema,
  deviceRingJobSchema,
  pushDeliverJobSchema,
  drainStatementHistoryJobSchema,
  parcelBurstSyncJobSchema,
  parcelRegisterShipmentJobSchema,
  messageIntakeProcessJobSchema,
  vendorSenderQuestionSyncJobSchema,
  dailyGoalProgressJobSchema,
]);

export type BackgroundJobMessage = z.infer<typeof backgroundJobMessageSchema>;

/** The job's telemetry name: its kind, plus what tells two of that kind apart. */
export function backgroundJobLabel(job: BackgroundJobMessage): string {
  switch (job.kind) {
    case "scheduled_job":
      return `${job.kind}:${job.jobKey}`;
    case "run_step":
      return `${job.kind}:${job.purpose}`;
    case "derived_target_sweep":
      return `${job.kind}:${job.target}`;
    default:
      return job.kind;
  }
}

export function parseBackgroundJobMessage(
  body: unknown,
): BackgroundJobMessage | null {
  const parsed = backgroundJobMessageSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

type DirectBackgroundQueueBinding = {
  send?: (
    body: BackgroundJobMessage,
    options?: { delaySeconds?: number },
  ) => Promise<void>;
  sendBatch?: (
    messages: Iterable<{
      body: BackgroundJobMessage;
      delaySeconds?: number;
    }>,
  ) => Promise<void>;
};

function normalizeDelaySeconds(delaySeconds: number | undefined): number {
  if (delaySeconds === undefined || !Number.isFinite(delaySeconds)) return 0;
  return Math.min(
    MAX_QUEUE_DELAY_SECONDS,
    Math.max(0, Math.ceil(delaySeconds)),
  );
}

/**
 * Enqueue one direct v4 background job message onto `BACKGROUND_QUEUE`.
 * Safe no-op (returns `false`) when the queue binding is absent in unit tests.
 */
export async function enqueueBackgroundJob(
  message: BackgroundJobMessage,
  options?: { delaySeconds?: number },
): Promise<boolean> {
  return enqueueBackgroundJobs([message], options);
}

/** Send bounded groups of small field jobs using the same queue contract. */
export async function enqueueBackgroundJobs(
  messages: readonly BackgroundJobMessage[],
  options?: { delaySeconds?: number },
): Promise<boolean> {
  const parsed = messages.map((message) =>
    backgroundJobMessageSchema.parse(message),
  );
  const queue = getBackgroundQueue();
  if (!queue) return false;
  const delaySeconds = normalizeDelaySeconds(options?.delaySeconds);
  // SAFETY: BACKGROUND_QUEUE is a Cloudflare Queue binding that accepts any
  // JSON-serializable v4 direct job body.
  const directQueue = queue as unknown as DirectBackgroundQueueBinding;
  if (typeof directQueue.sendBatch === "function") {
    for (let offset = 0; offset < parsed.length; offset += 100)
      await directQueue.sendBatch(
        parsed.slice(offset, offset + 100).map((body) => ({
          body,
          ...(delaySeconds > 0 ? { delaySeconds } : {}),
        })),
      );
    return true;
  }
  if (typeof directQueue.send === "function") {
    for (const body of parsed)
      await directQueue.send(
        body,
        delaySeconds > 0 ? { delaySeconds } : undefined,
      );
    return true;
  }
  return false;
}

const log = createLogger("background-jobs");

/**
 * What a `purchase-discovery` message's cursor says about its sweep chain,
 * beside the walk's own position. An older Worker ignores these fields, and
 * its own messages carry neither `chain` nor `wake`.
 */
export const discoveryChainCursor = z.object({
  /** Token of the delivery that sent this continuation. */
  chain: z.string().min(1).optional(),
  /** Admit fresh mail alone, run targeted checks, repair every phase, or start the daily walk. */
  wake: z.enum(["mail", "targeted", "repair", "sweep"]).optional(),
  at: z.number().optional(),
  /** When the walk began. An older Worker's cursor may lack it. */
  sweepStartedAt: z.iso.datetime().optional().catch(undefined),
});

type DiscoveryWake = NonNullable<z.infer<typeof discoveryChainCursor>["wake"]>;
type DiscoveryWakeOptions = {
  delaySeconds?: number;
  /** When a repair's evidence becomes ready. A walk begun earlier cannot answer it. */
  at?: number;
};

/**
 * New evidence waits this long for its neighbors, so a burst of imports
 * shares one pass. Mail never waits for it.
 */
export const DISCOVERY_REPAIR_DELAY_SECONDS = 5 * 60;

/**
 * Wake `purchase-discovery`: `mail` admits Emails ready for Mail import now,
 * `targeted` checks only records related to what changed, `repair` walks every
 * phase again as a full fallback, and `sweep` is the daily morning walk.
 * `CronGateDO` keeps a wake that finds the sweep running.
 */
export async function enqueuePurchaseDiscovery(
  wake: DiscoveryWake,
  {
    delaySeconds = wake === "repair" || wake === "targeted"
      ? DISCOVERY_REPAIR_DELAY_SECONDS
      : 0,
    at = Date.now(),
  }: DiscoveryWakeOptions = {},
): Promise<boolean> {
  return enqueueBackgroundJob(
    {
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "scheduled_job",
      jobKey: "purchase-discovery",
      cursor: {
        wake,
        ...(wake === "repair" || wake === "targeted" ? { at } : {}),
      },
    },
    { delaySeconds },
  );
}

/** Best-effort {@link enqueuePurchaseDiscovery}, so mail need not wait for the next cron tick. */
export async function wakePurchaseDiscovery(
  reason: string,
  wake: DiscoveryWake = "mail",
  options?: DiscoveryWakeOptions,
) {
  try {
    await enqueuePurchaseDiscovery(wake, options);
  } catch (error) {
    log.warn("purchase_discovery_wake_failed", {
      reason,
      error: getErrorMessage(error),
    });
  }
}
