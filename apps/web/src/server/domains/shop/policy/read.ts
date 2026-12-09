import type { shopRateLimitSource } from "@cubby/schemas/shop-fields";
import type { z } from "zod";

export type ShopOrderSearch = {
  query?: string;
  filters?: {
    status?: "all" | "in_progress";
    date?: { from?: string; to?: string };
  };
  pagination?: { cursor?: string; limit?: number };
};
export type ShopSyncMode = "incremental" | "backfill" | "tracking";
/** A local admission-pacing wait: the gate is open, only the pace interval applies. */
export const SHOP_PACING_DETAIL = "Shop admission pacing";
export type ShopPendingFetchInput = {
  runId: string;
  generation: number;
  mode: ShopSyncMode;
  request: ShopOrderSearch;
  readyAt: number;
};
export type ShopRecord = Record<string, z.JSONType>;
export type ShopOrders = ShopRecord & {
  orders?: ShopRecord[];
  shipments?: ShopRecord[];
};
export type ShopRead<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: "shop_rate_limited";
      source: z.infer<typeof shopRateLimitSource>;
      retryAfterMs: number;
      detail?: string;
    }
  | {
      ok: false;
      code: "upstream_response_rejected";
      detail?: string;
    };

/** What the account DO holds for one Run's next page. */
export type ShopPrefetchState =
  | { state: "ready"; response: ShopRead<ShopOrders> }
  | { state: "pending"; readyAt: number }
  | { state: "none" };
