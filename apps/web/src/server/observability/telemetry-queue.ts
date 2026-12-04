import { telemetryMessageV1Schema } from "@cubby/schemas/telemetry";
import { createLogger } from "@cubby/worker-tracing";

import type { Database } from "~/server/db";
import { persistTelemetryMessages } from "~/server/observability/telemetry-repo";

import type { TelemetryQueueBatch } from "./telemetry-queue-types";

const log = createLogger("telemetry");

export interface TelemetryQueuePorts {
  readonly persistTelemetryMessages: typeof persistTelemetryMessages;
}

const productionTelemetryQueuePorts: TelemetryQueuePorts = {
  persistTelemetryMessages,
};

/**
 * A Run opened in the transaction that spends AI on it (a member's first
 * purchase preparation) is invisible until that transaction commits, while
 * its usage is already queued. Usage naming an unseen Run is redelivered
 * twice, ten minutes apart, before it files without one: a rolled-back Run
 * never appears. The third delivery files it, leaving one retry of the
 * consumer's three for a failed write.
 */
const RUN_WAIT_DELIVERIES = 2;
const RUN_WAIT_SECONDS = 600;

function isRetiredMcpToolCallMessage(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    "type" in body &&
    body.type === "mcp_tool_call"
  );
}

export async function processTelemetryQueueBatch(
  db: Database,
  batch: TelemetryQueueBatch,
  ports: TelemetryQueuePorts = productionTelemetryQueuePorts,
): Promise<void> {
  const valid: Array<{
    event: ReturnType<typeof telemetryMessageV1Schema.parse>;
    message: TelemetryQueueBatch["messages"][number];
  }> = [];

  for (const message of batch.messages) {
    // Ack and drop any legacy `mcp_tool_call` messages left in flight across
    // the Analytics Engine cutover so they never dead-letter or stall `ai_usage`.
    if (isRetiredMcpToolCallMessage(message.body)) {
      log.info("acked retired mcp_tool_call queue message");
      message.ack();
      continue;
    }
    const parsed = telemetryMessageV1Schema.safeParse(message.body);
    if (!parsed.success) {
      log.warn("dropped invalid queue message", {
        issues: parsed.error.issues,
      });
      message.ack();
      continue;
    }
    valid.push({ event: parsed.data, message });
  }

  if (valid.length === 0) return;
  const deliveries = new Map(
    valid.map(({ event, message }) => [event.eventId, message.attempts]),
  );
  const held = new Set<string>();
  try {
    await ports.persistTelemetryMessages(
      db,
      valid.map(({ event }) => event),
      (event) => {
        const attempts = deliveries.get(event.eventId);
        if (attempts === undefined || attempts > RUN_WAIT_DELIVERIES)
          return false;
        held.add(event.eventId);
        return true;
      },
    );
    for (const { event, message } of valid)
      if (held.has(event.eventId))
        message.retry({ delaySeconds: RUN_WAIT_SECONDS });
      else message.ack();
  } catch (error) {
    for (const { message } of valid) message.retry();
    throw error;
  }
}
