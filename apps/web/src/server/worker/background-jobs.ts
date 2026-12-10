import { getErrorMessage } from "@cubby/shared";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import { getBackgroundQueue } from "~/server/cf-env";
import type { CronGateJobKey } from "~/server/machinery/cron-gate/rpc";

export const BACKGROUND_JOB_MESSAGE_VERSION = 4 as const;

const MAX_QUEUE_DELAY_SECONDS = 43_200;

export const hostedRunStepPurposeSchema = z.enum([
  "shop_sync",
  "photo_inventory",
  "mail_discovery",
  "mail_import",
  "maintenance",
  "sweep",
  "mail_reclassify",
]);
export type HostedRunStepPurpose = z.infer<typeof hostedRunStepPurposeSchema>;

const scheduledJobKeySchema = z.enum([
  "mailbox-discovery",
  "parcel-sync",
  "shop-sync",
  "oauth-client-prune",
  "product-cover-lookup",
  "daily-maintenance",
  "retention",
  "purchase-discovery",
  "embedding-sync",
  "photo-embedding-sync",
  "derived-rebuild",
] as const satisfies readonly CronGateJobKey[]);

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
});

/** At most this many written IDs ride one targeted derived refresh. */
export const DERIVED_REFRESH_MAX_IDS = 100;

/** A write's targeted refresh of the derived values that read it. */
const derivedRefreshJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("derived_refresh"),
  table: z.string().min(1),
  ids: z.array(z.string().min(1)).min(1).max(DERIVED_REFRESH_MAX_IDS),
  columns: z.array(z.string().min(1)).max(500),
  created: z.boolean().optional(),
  /** Pre-write match column values, so a moved row's old target refreshes. */
  previous: z
    .record(z.string(), z.array(z.string()).max(DERIVED_REFRESH_MAX_IDS))
    .optional(),
});

/** One declaration's keyset sweep, for a write too broad to resolve by ID. */
const derivedTargetSweepJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("derived_target_sweep"),
  target: z.string().min(1),
  cursor: z.json().nullable().optional(),
});

const derivedCatchUpJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("derived_catch_up"),
  entity: z.string().min(1).optional(),
  recordId: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
});

const embeddingSyncJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("embedding_sync"),
  entity: z.string().min(1).optional(),
  recordId: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
});

const photoEmbeddingSyncJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("photo_embedding_sync"),
  imageId: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
});

const imageMetadataJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("image_metadata"),
  imageId: z.string().min(1),
});

const productCoverLookupJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("product_cover_lookup"),
  productId: z.string().min(1).optional(),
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

const backgroundJobMessageSchema = z.discriminatedUnion("kind", [
  runStepJobSchema,
  calendarInvalidateJobSchema,
  derivedSnapshotJobSchema,
  derivedRefreshJobSchema,
  derivedTargetSweepJobSchema,
  derivedCatchUpJobSchema,
  embeddingSyncJobSchema,
  photoEmbeddingSyncJobSchema,
  imageMetadataJobSchema,
  productCoverLookupJobSchema,
  locationInventoryJobSchema,
  scheduledJobSchema,
  fieldFillJobSchema,
  recordAnalysisJobSchema,
  deviceRingJobSchema,
  pushDeliverJobSchema,
  drainStatementHistoryJobSchema,
  parcelBurstSyncJobSchema,
  parcelRegisterShipmentJobSchema,
  messageIntakeProcessJobSchema,
]);

export type BackgroundJobMessage = z.infer<typeof backgroundJobMessageSchema>;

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
  const parsed = backgroundJobMessageSchema.parse(message);
  const queue = getBackgroundQueue();
  if (!queue) return false;
  const delaySeconds = normalizeDelaySeconds(options?.delaySeconds);
  // SAFETY: BACKGROUND_QUEUE is a Cloudflare Queue binding that accepts any
  // JSON-serializable body (v3 kernel permits during transition and v4 direct jobs).
  const directQueue = queue as unknown as DirectBackgroundQueueBinding;
  if (typeof directQueue.sendBatch === "function") {
    await directQueue.sendBatch([
      {
        body: parsed,
        ...(delaySeconds > 0 ? { delaySeconds } : {}),
      },
    ]);
    return true;
  }
  if (typeof directQueue.send === "function") {
    await directQueue.send(
      parsed,
      delaySeconds > 0 ? { delaySeconds } : undefined,
    );
    return true;
  }
  return false;
}

const log = createLogger("background-jobs");

/**
 * Best-effort wake of the singleton `purchase-discovery` sweep after a handoff
 * leaves Email ready for Mail import, so it need not wait for the next cron
 * tick. A chain already running absorbs the wake (`CronGateDO` slot check).
 */
export async function wakePurchaseDiscovery(reason: string): Promise<void> {
  try {
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "scheduled_job",
      jobKey: "purchase-discovery",
    });
  } catch (error) {
    log.warn("purchase_discovery_wake_failed", {
      reason,
      error: getErrorMessage(error),
    });
  }
}
