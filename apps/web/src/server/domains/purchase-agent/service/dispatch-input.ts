import {
  purchaseAgentEventKeys,
  type PurchaseAgentEvent,
} from "@cubby/schemas/purchase-import";

import type { DispatchInput } from "./environment";

/**
 * One durable event as the coordinator reads it. The Durable Object needs the
 * private run UUID, but the signal is part of the authenticated, member-
 * visible transcript, so its body carries only the public handle.
 */
export function dispatchInputForEvent(
  event: PurchaseAgentEvent,
  purpose: DispatchInput["identity"]["purpose"],
  model?: DispatchInput["identity"]["model"],
): DispatchInput {
  const { runId: _privateRunId, ...observableEvent } = event;
  return {
    identity: { runId: event.runId, purpose, ...(model ? { model } : {}) },
    generation: event.generation,
    operationId: purchaseAgentEventKeys(event).operation,
    signal: {
      type: `${purpose === "agent_work" ? "agent-work" : "purchase-import"}.${event.type}`,
      attributes: { eventId: event.eventId },
      body: JSON.stringify(observableEvent),
    },
  };
}
