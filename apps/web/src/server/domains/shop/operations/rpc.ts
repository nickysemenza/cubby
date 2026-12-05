import type { ShopStatus } from "~/contracts/shop.contract";

import type {
  ShopRead,
  ShopOrders,
  ShopOrderSearch,
  ShopRecord,
} from "../policy/read";

export interface ShopAccountRpc {
  status(): Promise<ShopStatus>;
  startCimd(origin: string): Promise<string>;
  finishCimd(state: string, code: string | null): Promise<ShopStatus>;
  startDevice(): Promise<ShopStatus>;
  pollDevice(): Promise<ShopStatus>;
  disconnect(): Promise<ShopStatus>;
  searchOrders(input: ShopOrderSearch): Promise<ShopRead<ShopOrders>>;
  getOrder(id: string): Promise<ShopRead<ShopOrders>>;
  getAccount(): Promise<ShopRead<ShopRecord>>;
  lookupCatalog(ids: string[]): Promise<ShopRead<ShopRecord>>;
  getProduct(id: string): Promise<ShopRead<ShopRecord>>;
}
