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
  /** Cloudflare Queue message ID when delivered by the runtime; optional in unit tests. */
  readonly id?: string;
  /**
   * `unknown`, not the message type: what Cloudflare hands back is whatever
   * JSON was on the wire, including messages minted by an older deploy. Typing
   * it forces the consumer through `safeParse`.
   */
  readonly body: unknown;
  /** Deliveries so far, starting at 1; preserved across placed forwarding. */
  readonly attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds: number }): void;
}

export interface BackgroundQueueBatch {
  readonly queue: "cubby-background" | "cubby-image-cloud";
  readonly messages: readonly BackgroundQueueDeliveredMessage[];
}
