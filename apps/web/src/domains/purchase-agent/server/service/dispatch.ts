import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import type { PurchaseAgentEvent } from "@cubby/schemas/purchase-import";

import { dispatchInputForEvent } from "./dispatch-input";
import type {
  PurchaseDispatchEnvironment,
  RunServiceCall,
} from "./environment";

export async function deliverPurchaseDispatch(
  event: PurchaseAgentEvent,
  env: PurchaseDispatchEnvironment,
  callService?: RunServiceCall,
): Promise<"dispatched" | "fenced" | "acknowledged_by_peer"> {
  const services = env.run(event.runId);
  if (await services.coordinatorRetired()) return "fenced";
  // Only run-start deliveries participate in the dispatch generation fence.
  if (
    event.type === "start_or_resume" &&
    !(await services.canDispatchCoordinator(event.eventId))
  ) {
    return "fenced";
  }
  const scope = await services.loadScope();
  if (scope.generation !== event.generation) return "fenced";
  if (scope.agentId !== importRunAgentIdentity(event.runId, scope.purpose)) {
    throw new Error("Import run agent identity does not match its purpose");
  }
  const input = dispatchInputForEvent(
    event,
    scope.purpose,
    scope.coordinatorModel ?? undefined,
  );
  const { accepted } = await env
    .coordinator(scope.agentId)
    .dispatch(input, env.claim, callService);
  if (accepted && event.type === "start_or_resume")
    await services.updateAgentProgress({
      eventId: `coordinator-started:${event.eventId}`,
      generation: event.generation,
      sequence: 0,
      phase: "preparing",
      detail: "Coordinator started",
    });
  if (
    event.type === "start_or_resume" &&
    !(await services.acknowledgeCoordinator(event.eventId))
  ) {
    // A crash or competing redelivery won the DB acknowledgement. The
    // operation id still makes this submission safe; complete this Pass
    // so it cannot re-open a terminal generation.
    return "acknowledged_by_peer";
  }
  return "dispatched";
}
