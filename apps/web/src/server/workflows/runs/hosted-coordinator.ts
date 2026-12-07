import { deliverPurchaseDispatch } from "~/server/domains/purchase-agent/service/dispatch";
import { coordinatorEnvironment } from "~/server/domains/purchase-import/operations/agent-services";

export function loadCoordinatorRuntime() {
  return { deliverPurchaseDispatch, coordinatorEnvironment };
}
