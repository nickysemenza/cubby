import type { ShopStatus } from "~/contracts/shop.contract";

import type {
  ShopRead,
  ShopOrders,
  ShopOrderSearch,
  ShopPendingFetchInput,
  ShopPrefetchState,
} from "../policy/read";

/**
 * Shop's RPC on its `ExternalAccountDurableObject` (`shop:<ledgerPartyId>`).
 * The gate, `clearRateLimit` and `disconnect` are the account object's own.
 */
export interface ShopAccountRpc {
  status(): Promise<ShopStatus>;
  startDevice(): Promise<ShopStatus>;
  pollDevice(): Promise<ShopStatus>;
  searchOrders(
    input: ShopOrderSearch,
    options?: { paced?: boolean },
  ): Promise<ShopRead<ShopOrders>>;
  schedulePendingFetch(input: ShopPendingFetchInput): Promise<void>;
  consumePrefetchedOrders(
    runId: string,
    request: ShopOrderSearch,
    generation?: number,
  ): Promise<ShopPrefetchState>;
  cancelPendingFetch(runId: string, generation?: number): Promise<void>;
  getOrder(id: string): Promise<ShopRead<ShopOrders>>;
}
