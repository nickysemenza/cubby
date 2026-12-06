import type { ProviderGateState } from "@cubby/schemas/provider-gate";

import type { ShopStatus } from "~/contracts/shop.contract";

import type {
  ShopRead,
  ShopOrders,
  ShopOrderSearch,
  ShopPendingFetchInput,
  ShopRecord,
} from "../policy/read";

export interface ShopAccountRpc {
  gateState(): Promise<{
    connected: boolean;
    retryAt: string | null;
    upstream429Count: number;
    localDeferralCount: number;
  }>;
  providerGateState(gateKey: string, label: string): Promise<ProviderGateState>;
  status(): Promise<ShopStatus>;
  clearRateLimit(): Promise<ShopStatus>;
  startDevice(): Promise<ShopStatus>;
  pollDevice(): Promise<ShopStatus>;
  disconnect(): Promise<ShopStatus>;
  searchOrders(input: ShopOrderSearch): Promise<ShopRead<ShopOrders>>;
  schedulePendingFetch(input: ShopPendingFetchInput): Promise<void>;
  consumePrefetchedOrders(
    runId: string,
    request: ShopOrderSearch,
  ): Promise<ShopRead<ShopOrders> | null>;
  cancelPendingFetch(runId: string): Promise<void>;
  getOrder(id: string): Promise<ShopRead<ShopOrders>>;
  getAccount(): Promise<ShopRead<ShopRecord>>;
  lookupCatalog(ids: string[]): Promise<ShopRead<ShopRecord>>;
  getProduct(id: string): Promise<ShopRead<ShopRecord>>;
}
