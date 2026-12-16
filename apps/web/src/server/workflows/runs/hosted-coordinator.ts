/**
 * The coordinator page's runtime, loaded on the first `run_step` that hosts
 * a page. Every other background job shares `run-step-executor.ts`, so a
 * static import here would initialize the agent host's services (and their
 * MCP and lifecycle graph) in isolates that never dispatch a Run (#5075).
 */
export async function loadCoordinatorRuntime() {
  const [{ deliverPurchaseDispatch }, { coordinatorEnvironment }] =
    await Promise.all([
      import("~/domains/purchase-agent/server/service/dispatch"),
      import("~/domains/purchase-import/server/operations/agent-services"),
    ]);
  return { deliverPurchaseDispatch, coordinatorEnvironment };
}
