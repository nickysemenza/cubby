import type { TelemetryMessageV1 } from "@cubby/schemas/telemetry";

export interface TelemetryQueueProducer {
  send(body: TelemetryMessageV1): Promise<void>;
}

interface TelemetryQueueDeliveredMessage {
  readonly body: unknown;
  /** Deliveries so far, starting at 1. */
  readonly attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds: number }): void;
}

export interface TelemetryQueueBatch {
  readonly queue: "cubby-telemetry";
  readonly messages: readonly TelemetryQueueDeliveredMessage[];
}
