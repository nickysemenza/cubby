import { z } from "zod";

/** Telemetry keeps its version-1 transport; background messages only wake kernel work. */
export const queueMessageEnvelope = {
  version: z.literal(1),
};

export const BACKGROUND_TASK_MESSAGE_VERSION = 3;

export const backgroundTaskMessageSchema = z.strictObject({
  version: z.literal(BACKGROUND_TASK_MESSAGE_VERSION),
  queueType: z.literal("background"),
  ring: z.literal(true).optional(),
  /** The pending `KernelWake.at` a delayed permit was sent for; absent on immediate and ring permits. */
  at: z.iso.datetime().optional(),
  /**
   * A routine permit (ADR 0030): its `at` is `KernelWake.routineAt`, never
   * the immediate slot. A batch of only routine permits delivered while no
   * work window admits routine claims ends without opening Postgres.
   */
  routine: z.literal(true).optional(),
  /** Retry the atomic starts for this Pacific window occurrence. */
  opening: z.string().optional(),
  /** An opaque urgent lost-wake recovery token; only immediate permits carry one. */
  recovery: z.string().min(1).max(128).optional(),
});
export type BackgroundTaskMessage = z.infer<typeof backgroundTaskMessageSchema>;
export type BackgroundTaskMessageInput = z.input<
  typeof backgroundTaskMessageSchema
>;
