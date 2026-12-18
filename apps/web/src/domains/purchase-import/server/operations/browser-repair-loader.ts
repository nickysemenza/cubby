// Mail dispatch and review share the coordinator, but never need the repair
// executor or the entity repositories it initializes.
export const loadBrowserRepair = () =>
  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- mail dispatch and review never need the repair executor or its repositories.
  import("~/domains/retailer-capture/server/operations/browser-repair");
