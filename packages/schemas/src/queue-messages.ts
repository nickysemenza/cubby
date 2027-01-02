import { z } from "zod";

/** Telemetry keeps its version-1 transport; background messages only wake kernel work. */
export const queueMessageEnvelope = {
  version: z.literal(1),
};

export const BACKGROUND_TASK_MESSAGE_VERSION = 3;

const WAKE_RECOVERY_BATCH_SIZE = 50;
const DISPATCH_PASS_BATCH_SIZE = 8;
const recoveryToken = z.string().min(1).max(128);

/** A pass key can embed an object storage key (up to 1,024 bytes in R2) after its record id (36-char UUID + separator). */
const PASS_KEY_MAX_LENGTH = 1152;

const dispatchPassTargetSchema = z.strictObject({
  name: z.string().min(1).max(120),
  key: z.string().min(1).max(PASS_KEY_MAX_LENGTH),
  token: z.string().min(1).max(128),
});

export const backgroundTaskMessageSchema = z.strictObject({
  version: z.literal(BACKGROUND_TASK_MESSAGE_VERSION),
  queueType: z.literal("background"),
  ring: z.literal(true).optional(),
  /** The pending future wake a delayed permit was sent for; absent on immediate and ring permits. */
  at: z.iso.datetime().optional(),
  /** A new automatic start can end at the edge during quiet hours. */
  routine: z.literal(true).optional(),
  /** Admitted work can continue even if the recovery owner was unavailable. */
  admitted: z.literal(true).optional(),
  emptyTurns: z.number().int().min(1).max(4).optional(),
  /** An opaque urgent lost-wake recovery token; only immediate permits carry one. */
  recovery: recoveryToken.optional(),
  /** True when HouseholdMachineryDO dispatched this permit to drain Neon ScopeDirty/Ask/Drift. */
  drainScopes: z.literal(true).optional(),
  /** Monotonic dirty_signal sequence observed by HouseholdMachineryDO when dispatching this drain. */
  dirtySeq: z.number().int().nonnegative().optional(),
  /** Passes reserved by HouseholdMachineryDO.alarm() for execution in this consumer slice. */
  dispatchPasses: z
    .array(dispatchPassTargetSchema)
    .min(1)
    .max(DISPATCH_PASS_BATCH_SIZE)
    .optional(),
  /** Grouped urgent replay; marker and ring intent also survive an admission RPC outage. */
  recoveryBatch: z
    .strictObject({
      id: z.uuid(),
      wakes: z
        .array(
          z.strictObject({
            token: recoveryToken,
            at: z.iso.datetime().optional(),
            ring: z.literal(true).optional(),
          }),
        )
        .min(1)
        .max(WAKE_RECOVERY_BATCH_SIZE),
    })
    .optional(),
});
export type BackgroundTaskMessage = z.infer<typeof backgroundTaskMessageSchema>;
export type BackgroundTaskMessageInput = z.input<
  typeof backgroundTaskMessageSchema
>;

/** Cloudflare R2 Event Notification message delivered to a bound Queue. */
export const r2EventNotificationSchema = z.object({
  account: z.string().min(1),
  action: z.enum([
    "PutObject",
    "CopyObject",
    "CompleteMultipartUpload",
    "DeleteObject",
    "LifecycleDeletion",
  ]),
  bucket: z.string().min(1),
  object: z.object({
    key: z.string().min(1),
    size: z.number().int().nonnegative().optional(),
    eTag: z.string().optional(),
  }),
  eventTime: z.string().min(1),
});
export type R2EventNotification = z.infer<typeof r2EventNotificationSchema>;

export const isR2ObjectCreateAction = (
  action: R2EventNotification["action"],
): boolean =>
  action === "PutObject" ||
  action === "CopyObject" ||
  action === "CompleteMultipartUpload";

export const isR2ObjectDeleteAction = (
  action: R2EventNotification["action"],
): boolean => action === "DeleteObject" || action === "LifecycleDeletion";
