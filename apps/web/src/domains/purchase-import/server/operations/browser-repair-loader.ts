// Mail dispatch and review share the coordinator, but never need the repair
// executor or the entity repositories it initializes.
export const loadBrowserRepair = () =>
  import("~/domains/retailer-capture/server/operations/browser-repair");
