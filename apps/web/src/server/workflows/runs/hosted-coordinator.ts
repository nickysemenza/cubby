import { AsyncLocalStorage } from "node:async_hooks";

import { runServiceStub } from "~/domains/purchase-import/server/operations/run-service-client";
import type { RunServiceCall } from "~/domains/purchase-import/server/operations/run-service-rpc";

const placedRunServices = new AsyncLocalStorage<RunServiceCall>();

export const getPlacedRunServiceCall = () => placedRunServices.getStore();

export function withPlacedRunServices<T>(
  ctx: { readonly exports?: object },
  run: () => Promise<T>,
): Promise<T> {
  const stub = ctx.exports && runServiceStub({ exports: ctx.exports });
  return stub
    ? placedRunServices.run((...args) => stub.call(...args), run)
    : run();
}

/**
 * The coordinator page's runtime, loaded on the first `run_step` that hosts
 * a page. Every other background job shares `run-step-executor.ts`, so a
 * static import here would initialize the agent host's services (and their
 * MCP and lifecycle graph) in isolates that never dispatch a Run (#5075).
 */
export async function loadCoordinatorRuntime() {
  const [{ deliverPurchaseDispatch }, { coordinatorEnvironment }] =
    await Promise.all([
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- isolates that never dispatch a Run skip the agent host's graph (#5075).
      import("~/domains/purchase-agent/server/service/dispatch"),
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- isolates that never dispatch a Run skip the agent host's graph (#5075).
      import("~/domains/purchase-import/server/operations/agent-services"),
    ]);
  return { deliverPurchaseDispatch, coordinatorEnvironment };
}
