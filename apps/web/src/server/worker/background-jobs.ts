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

export const runStepJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("run_step"),
  runId: z.string().min(1),
  purpose: hostedRunStepPurposeSchema,
  reason: z.string().min(1).optional(),
  routine: z.boolean().optional(),
});

export const calendarInvalidateJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("calendar_invalidate"),
  origin: z.string().min(1),
  reason: z.string().min(1),
});

export const derivedSnapshotJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("derived_snapshot"),
  reason: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
});

export const derivedCatchUpJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("derived_catch_up"),
  entity: z.string().min(1).optional(),
  recordId: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
});

export const embeddingSyncJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("embedding_sync"),
  entity: z.string().min(1).optional(),
  recordId: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
});

export const photoEmbeddingSyncJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("photo_embedding_sync"),
  imageId: z.string().min(1).optional(),
  cursor: z.json().nullable().optional(),
});

export const imageMetadataJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("image_metadata"),
  imageId: z.string().min(1),
});

export const productCoverLookupJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("product_cover_lookup"),
  productId: z.string().min(1).optional(),
});

export const locationInventoryJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("location_inventory"),
  locationId: z.string().min(1).optional(),
});

export const scheduledJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("scheduled_job"),
  jobKey: scheduledJobKeySchema,
  cursor: z.json().nullable().optional(),
});

export const fieldFillJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("field_fill"),
  entity: z.string().min(1),
  recordId: z.string().min(1),
  fields: z.array(z.string().min(1)).optional(),
  runId: z.string().min(1).optional(),
});

export const recordAnalysisJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("record_analysis"),
  entity: z.enum(["location", "run"]),
  recordId: z.string().min(1),
});

export const deviceRingJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("device_ring"),
});

export const pushDeliverJobSchema = z.strictObject({
  version: z.literal(BACKGROUND_JOB_MESSAGE_VERSION),
  kind: z.literal("push_deliver"),
});

export const backgroundJobMessageSchema = z.discriminatedUnion("kind", [
  runStepJobSchema,
  calendarInvalidateJobSchema,
  derivedSnapshotJobSchema,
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
]);

export type BackgroundJobMessage = z.infer<typeof backgroundJobMessageSchema>;
export type RunStepJobMessage = z.infer<typeof runStepJobSchema>;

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
