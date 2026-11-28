import type { BackgroundTaskMessageInput } from "@cubby/schemas/queue-messages";

export interface BackgroundQueueProducer {
  sendBatch(
    messages: Iterable<{
      body: BackgroundTaskMessageInput;
      delaySeconds?: number;
    }>,
  ): Promise<void>;
}

interface BackgroundQueueDeliveredMessage {
  /**
   * `unknown`, not the message type: what Cloudflare hands back is whatever
   * JSON was on the wire, including messages minted by an older deploy. Typing
   * it forces the consumer through `safeParse`.
   */
  readonly body: unknown;
  /** Deliveries so far, starting at 1; a placed forward does not carry it. */
  readonly attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds: number }): void;
}

export interface BackgroundQueueBatch {
  readonly queue: "cubby-background" | "cubby-image-cloud";
  readonly messages: readonly BackgroundQueueDeliveredMessage[];
}
