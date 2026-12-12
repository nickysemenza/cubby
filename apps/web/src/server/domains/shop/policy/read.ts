export type {
  ShopOrders,
  ShopOrderSearch,
  ShopPendingFetchInput,
  ShopPrefetchState,
  ShopRead,
  ShopRecord,
  ShopSyncMode,
} from "~/server/entity-kernel/ports";

/** A local admission-pacing wait: the gate is open, only the pace interval applies. */
export const SHOP_PACING_DETAIL = "Shop admission pacing";
